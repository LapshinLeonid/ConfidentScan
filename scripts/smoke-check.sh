#!/bin/sh
#
# Post-deploy smoke check for the production deployment.
#
# Runs on the CI worker, outside the VDS, and verifies the application through
# the public HTTPS entry point. This catches problems that a container-local
# health probe cannot see: TLS termination, the system Nginx, DNS, a stale
# server block or a wrong upstream. A non-zero exit code fails the deploy, so a
# container that merely started is never reported as a successful release.
#
# The check is shared by both products. `DEPLOY_APP` selects the expected
# application identity (`medical`, the default, or `reader`): the HTML shell
# must identify that product, so an HTTP 200 that actually serves the other
# application is not accepted as a successful smoke. The Medical Parser is
# identified by its `<title>`; the OCR Reader by the stable `app-identity` meta
# marker (its SEO `<title>` is not part of the contract). The HTTP smoke does
# not prove the JS bundle version or that OCR runs; that is verified by the
# image-level CI check.
#
# The `reader` profile additionally asserts the Reader's own HTTP contract: the
# static SEO files (`robots.txt`, `sitemap.xml`) answer with HTTP 200, and a
# route that does not exist answers with a real HTTP 404 instead of the SPA
# shell. The `medical` profile keeps the SPA fallback and is not affected.
#
# Environment:
#   APP_URL           Base URL of the application, e.g. https://ocr.example.com.
#                     Required; a trailing slash is ignored. It must be the URL
#                     of the selected environment — there is no fallback to
#                     another product's URL.
#   DEPLOY_APP        Target profile: `medical` (default) or `reader`. Selects
#                     the expected identity unless overridden.
#   IMAGE_TAG         Version being verified (release tag or sha-<short-sha>).
#                     Recorded in the log. When empty it falls back to the
#                     commit tag (sha-<short-sha>) that the deploy workflow
#                     uses, and only then to "unknown".
#   SMOKE_RETRIES     curl --retry count for transient errors (default 10).
#   SMOKE_RETRY_DELAY curl --retry-delay seconds (default 6).
#   SMOKE_TIMEOUT     curl --max-time seconds per attempt (default 10).
#   SMOKE_EXPECT_BODY Substring that must be present in the HTML shell
#                     (default `<div id="root">`).
#   SMOKE_EXPECT_TITLE Explicit `<title>...</title>` the HTML shell must carry.
#                     When set it overrides the default identity check for both
#                     profiles.
#   SMOKE_READER_ALLOW_LEGACY_TITLE
#                     When `1`, the reader profile also accepts the legacy
#                     `<title>OCR Reader</title>` shell of an image built before
#                     the stable identity marker. Used only by the rollback
#                     smoke check.
#   SMOKE_FUNCTIONAL  When `1`, the HTTP checks above are followed by the
#                     functional browser smoke test (`scripts/ocr-smoke/run.mjs`)
#                     that drives the real OCR pipeline. Enabled by the normal
#                     deploy workflows and left unset by the manual rollback
#                     workflows, which must stay HTTP-only so an old image
#                     without the new build metadata can still be restored.
set -eu

: "${APP_URL:?APP_URL is required}"

DEPLOY_APP="${DEPLOY_APP:-medical}"
MEDICAL_EXPECT_TITLE='<title>OCR Web Application</title>'
# The legacy Reader shell that predates the stable identity marker. It is only
# accepted by the rollback smoke check (see `SMOKE_READER_ALLOW_LEGACY_TITLE`).
LEGACY_READER_TITLE='<title>OCR Reader</title>'
# Stable Reader identity: a meta marker plus the React mount point. The SEO
# `<title>` deliberately stays out of this contract.
READER_APP_IDENTITY='name="app-identity" content="ocr-reader"'
case "$DEPLOY_APP" in
  medical)
    DEFAULT_EXPECT_TITLE="$MEDICAL_EXPECT_TITLE"
    ;;
  reader)
    DEFAULT_EXPECT_TITLE="$LEGACY_READER_TITLE"
    ;;
  *)
    echo "smoke-check: invalid DEPLOY_APP '$DEPLOY_APP' (expected medical or reader)" >&2
    exit 2
    ;;
esac

# Normalise the base URL so path joins do not produce a double slash.
APP_URL="${APP_URL%/}"
RETRIES="${SMOKE_RETRIES:-10}"
RETRY_DELAY="${SMOKE_RETRY_DELAY:-6}"
TIMEOUT="${SMOKE_TIMEOUT:-10}"
EXPECT_BODY="${SMOKE_EXPECT_BODY:-<div id=\"root\">}"
EXPECT_TITLE="${SMOKE_EXPECT_TITLE:-$DEFAULT_EXPECT_TITLE}"
# Resolve the version the same way the deploy does: an explicit tag wins, then
# the commit tag (sha-<short-sha>) used when IMAGE_TAG is empty, and only then
# a neutral placeholder so the log line is never empty.
if [ -n "${IMAGE_TAG:-}" ]; then
  VERSION="$IMAGE_TAG"
elif [ -n "${SOURCECRAFT_COMMIT_SHORT_SHA:-}" ]; then
  VERSION="sha-${SOURCECRAFT_COMMIT_SHORT_SHA}"
else
  VERSION="unknown"
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "smoke-check: curl is required" >&2
  exit 1
fi

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

SCRIPT_DIR="$(dirname "$0")"

log() {
  printf '[smoke-check] %s\n' "$*"
}

# fetch <url> <output-file>
# Writes the body to the output file and prints "<http_code> <time_total>".
# curl failures (connection refused, timeout, HTTP >= 400 with -f) are folded
# into the printed values instead of aborting the script, so the caller can
# report the status code it actually received.
fetch() {
  curl -fsS \
    --retry "$RETRIES" --retry-delay "$RETRY_DELAY" \
    --max-time "$TIMEOUT" \
    -o "$2" -w '%{http_code} %{time_total}' \
    "$1" 2>/dev/null || true
}

check_healthz() {
  result="$(fetch "$APP_URL/healthz" "$WORKDIR/healthz")"
  code="${result%% *}"
  time="${result##* }"
  log "healthz status=${code:-none} time=${time:-0}s version=$VERSION"
  if [ "$code" != "200" ]; then
    echo "smoke-check: /healthz returned HTTP ${code:-none}" >&2
    return 1
  fi
}

# When `/` answers 200 with the SPA shell but the expected identity is missing,
# the most common cause is that the public URL is served by the *other*
# product (a misdirected reverse-proxy vhost or a wrong APP_URL). Name the
# detected product so the operator sees the real problem instead of a bare
# "identity missing" that looks like a broken build.
#
# A third cause is a *stale* image of the expected product: an OCR Reader build
# published before the stable `app-identity` marker was introduced still serves
# the SPA shell and the React `#root` mount point, but carries the legacy
# `<title>OCR Reader</title>` instead of the marker. The Reader title is not the
# identity contract, so the shell is accepted and the marker check fails; name
# that case explicitly so the operator knows the tag under test predates the
# marker instead of suspecting a misdirected vhost.
report_foreign_identity() {
  body="$1"
  case "$DEPLOY_APP" in
    reader)
      if grep -Fq "$MEDICAL_EXPECT_TITLE" "$body"; then
        echo "smoke-check: the URL serves the 'medical' application; check APP_URL and the reverse-proxy vhost for the reader domain" >&2
      elif grep -Fq "$LEGACY_READER_TITLE" "$body"; then
        echo "smoke-check: the deployed image is an outdated Reader build that predates the 'app-identity' marker; deploy a tag published by release-ocr-reader" >&2
      fi
      ;;
    medical)
      if grep -qE "$READER_APP_IDENTITY" "$body"; then
        echo "smoke-check: the URL serves the 'reader' application; check APP_URL and the reverse-proxy vhost for the medical domain" >&2
      fi
      ;;
  esac
}

check_app() {
  result="$(fetch "$APP_URL/" "$WORKDIR/index.html")"
  code="${result%% *}"
  time="${result##* }"
  log "index status=${code:-none} time=${time:-0}s version=$VERSION"
  if [ "$code" != "200" ]; then
    echo "smoke-check: / returned HTTP ${code:-none}" >&2
    return 1
  fi
  # A plain 200 is not enough: the response must be the SPA shell, otherwise a
  # proxy error page or an empty body would look healthy.
  if ! grep -Fq "$EXPECT_BODY" "$WORKDIR/index.html"; then
    echo "smoke-check: / did not return the application HTML shell" >&2
    return 1
  fi
  # The shell must identify the expected product. An HTTP 200 that serves the
  # other application (for example a misdirected upstream) is not a pass.
  if [ -n "${SMOKE_EXPECT_TITLE:-}" ]; then
    # An explicit override wins for both profiles (kept for compatibility).
    if ! grep -Fq "$SMOKE_EXPECT_TITLE" "$WORKDIR/index.html"; then
      echo "smoke-check: / did not return the '$DEPLOY_APP' application title" >&2
      report_foreign_identity "$WORKDIR/index.html"
      return 1
    fi
  elif [ "$DEPLOY_APP" = "reader" ]; then
    # The Reader is identified by the stable meta marker. The exact legacy title
    # is accepted only for a rolled-back image that predates the marker.
    if grep -qE "$READER_APP_IDENTITY" "$WORKDIR/index.html"; then
      :
    elif [ "${SMOKE_READER_ALLOW_LEGACY_TITLE:-0}" = "1" ] \
      && grep -Fq "$LEGACY_READER_TITLE" "$WORKDIR/index.html"; then
      :
    else
      echo "smoke-check: / did not return the 'reader' application identity" >&2
      report_foreign_identity "$WORKDIR/index.html"
      return 1
    fi
  elif ! grep -Fq "$EXPECT_TITLE" "$WORKDIR/index.html"; then
    echo "smoke-check: / did not return the '$DEPLOY_APP' application title" >&2
    report_foreign_identity "$WORKDIR/index.html"
    return 1
  fi
}

# head_status <url>
# Issues a HEAD request and prints "<http_code> <time_total>". The body is
# discarded so the large ONNX/WASM assets are not downloaded on every deploy,
# while a missing file still surfaces as a non-200 status.
head_status() {
  curl -fsS --head \
    --retry "$RETRIES" --retry-delay "$RETRY_DELAY" \
    --max-time "$TIMEOUT" \
    -o /dev/null -w '%{http_code} %{time_total}' \
    "$1" 2>/dev/null || true
}

# The PaddleOCR engine loads every asset from the application origin, so a
# successful deploy must serve them over the public HTTPS endpoint. A missing
# runtime file (the original 404 regression) therefore fails the deploy instead
# of leaving the engine unable to initialize.
check_ocr_assets() {
  for asset in \
    paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs \
    paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm \
    paddleocr/ch_PP-OCRv5_det_mobile.onnx \
    paddleocr/eslav_PP-OCRv5_rec_mobile.onnx \
    paddleocr/ppocrv5_eslav_dict.txt
  do
    result="$(head_status "$APP_URL/$asset")"
    code="${result%% *}"
    log "asset $asset status=${code:-none} version=$VERSION"
    if [ "$code" != "200" ]; then
      echo "smoke-check: /$asset returned HTTP ${code:-none}" >&2
      return 1
    fi
  done
}

# The Reader serves two static crawl files with their crawler MIME types. A
# successful deploy must expose them over the public HTTPS endpoint, otherwise
# a crawler sees a redirect or an error page instead of the SEO files.
check_reader_seo() {
  for asset in robots.txt sitemap.xml; do
    result="$(head_status "$APP_URL/$asset")"
    code="${result%% *}"
    log "seo $asset status=${code:-none} version=$VERSION"
    if [ "$code" != "200" ]; then
      echo "smoke-check: /$asset returned HTTP ${code:-none}" >&2
      return 1
    fi
  done
}

# The Reader has no SPA fallback, so a route that does not exist must answer
# with a real 404 instead of an HTTP 200 shell. This is the reader-only contract
# that distinguishes it from the Medical Parser; the status is asserted, not the
# body, so the check stays cheap.
check_reader_not_found() {
  path="does-not-exist"
  result="$(head_status "$APP_URL/$path")"
  code="${result%% *}"
  log "not-found $path status=${code:-none} version=$VERSION"
  if [ "$code" != "404" ]; then
    echo "smoke-check: /$path returned HTTP ${code:-none}, expected 404" >&2
    return 1
  fi
}

# Run the functional browser smoke test.
#
# It drives the real deployed application in headless Chromium: uploads the
# synthetic fixture, selects PaddleOCR with preprocessing, runs recognition and
# verifies the result. A missing Node.js runtime is a failure, never a silent
# skip, so a deploy can never pass without a verified functional result.
check_functional() {
  if ! command -v node >/dev/null 2>&1; then
    echo "smoke-check: node is required for the functional smoke test" >&2
    return 1
  fi

  log "functional smoke start app=$DEPLOY_APP version=$VERSION"
  if node "$SCRIPT_DIR/ocr-smoke/run.mjs"; then
    log "functional smoke passed app=$DEPLOY_APP version=$VERSION"
  else
    echo "smoke-check: functional smoke test failed app=$DEPLOY_APP version=$VERSION" >&2
    return 1
  fi
}

log "starting smoke check app=$DEPLOY_APP version=$VERSION"
check_healthz
check_app
check_ocr_assets
if [ "$DEPLOY_APP" = "reader" ]; then
  check_reader_seo
  check_reader_not_found
fi
if [ "${SMOKE_FUNCTIONAL:-0}" = "1" ]; then
  check_functional
fi
log "smoke check passed app=$DEPLOY_APP version=$VERSION"
