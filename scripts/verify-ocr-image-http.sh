#!/bin/sh
#
# Verifies that a built production image actually starts and serves the
# application over HTTP before the image is published.
#
# `verify-ocr-image.sh` proves that the required OCR assets exist inside the
# image filesystem. This script proves that nginx serves them: the container
# starts, `/healthz` and `/` answer with the SPA shell, and representative OCR
# assets are delivered with the MIME types the browser needs. It never runs OCR
# and never downloads a full model: the checks use `wget --spider`, which issues
# a HEAD request and discards the body.
#
# The `ocr-reader` profile additionally proves the Reader's own HTTP contract:
# the static SEO files are served with the right MIME types, and a route or an
# OCR resource that does not exist returns a real HTTP 404 instead of the SPA
# shell. The `medical-parser` profile keeps its existing SPA fallback checks.
#
# Usage:
#   sh scripts/verify-ocr-image-http.sh <image>
#
# Environment:
#   OCR_IMAGE_APP  Application the image must serve. One of `medical-parser` or
#                  `ocr-reader`. Default: medical-parser.
#
# Exit codes:
#   0  the container started and every endpoint answered as expected;
#   1  at least one endpoint did not answer as expected;
#   2  the image argument is missing, or OCR_IMAGE_APP is unsupported.
#
# Diagnostics mention request paths and MIME types only. They never contain
# medical values.

set -eu

IMAGE="${1:-}"
APP="${OCR_IMAGE_APP:-medical-parser}"

if [ -z "$IMAGE" ]; then
  echo "usage: verify-ocr-image-http.sh <image>" >&2
  exit 2
fi

case "$APP" in
  medical-parser | ocr-reader) ;;
  *)
    echo "verify-ocr-image-http: unsupported OCR_IMAGE_APP \"$APP\"; expected medical-parser or ocr-reader" >&2
    exit 2
    ;;
esac

CONTAINER="verify-ocr-http-$$"

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# Start the image detached. The check container below joins this container's
# network namespace, so the requests reach nginx over the loopback inside the
# same network stack without publishing a host port or racing on one.
docker run -d --name "$CONTAINER" "$IMAGE" >/dev/null

# Run the checks in a throwaway container built from the same image: it ships a
# POSIX shell and busybox wget, so no extra tooling is required on the CI
# worker. Passing the script through `-c` keeps the quoting explicit; the app
# profile is passed as the first positional argument so the in-image checks can
# branch on it.
docker run --rm --network "container:$CONTAINER" --entrypoint sh "$IMAGE" -c '
  set -eu
  app="${1:-medical-parser}"
  base="http://127.0.0.1"
  tmp="$(mktemp -d)"
  fail=0

  # First HTTP status code in a wget -S header dump.
  status_of() {
    sed -n "s/^ *HTTP\/[0-9.]* \([0-9][0-9][0-9]\).*/\1/p" "$1" | head -n 1
  }

  # Content-Type value (without parameters) in a wget -S header dump.
  content_type_of() {
    sed -n "s/^ *[Cc]ontent-[Tt]ype: *\([^;]*\).*/\1/p" "$1" | head -n 1 | tr -d " \r"
  }

  # check <path> <expected-status> <accepted-content-types> [required-header]
  # <accepted-content-types> is a space-separated list; the response may match
  # any of them (nginx versions differ on the `.js` type). An empty list skips
  # the Content-Type assertion, which is used for the 404 checks.
  check() {
    path="$1"; want_status="$2"; want_type="$3"; want_header="${4:-}"
    headers="$tmp/headers"
    # busybox wget prints the response headers to stderr and exits non-zero on
    # an HTTP error status, so the status is read from the headers instead of
    # the exit code.
    wget --spider -S "$base$path" 2>"$headers" || true
    status="$(status_of "$headers")"
    type="$(content_type_of "$headers")"
    if [ "$status" != "$want_status" ]; then
      echo "verify-ocr-image-http: $path returned HTTP ${status:-none}, expected $want_status" >&2
      fail=1
    fi
    if [ -n "$want_type" ]; then
      type_ok=0
      for want in $want_type; do
        if [ "$type" = "$want" ]; then
          type_ok=1
        fi
      done
      if [ "$type_ok" -ne 1 ]; then
        echo "verify-ocr-image-http: $path Content-Type is ${type:-none}, expected $want_type" >&2
        fail=1
      fi
    fi
    if [ -n "$want_header" ] && ! grep -qi "$want_header" "$headers"; then
      echo "verify-ocr-image-http: $path response is missing header $want_header" >&2
      fail=1
    fi
  }

  # Wait for nginx to accept connections before the first assertion.
  i=0
  while [ "$i" -lt 30 ]; do
    if wget -q --spider "$base/healthz" 2>/dev/null; then
      break
    fi
    i=$((i + 1))
    sleep 1
  done

  # /healthz must answer 200 as plain text and must not be cached.
  check /healthz 200 text/plain "Cache-Control: no-store"
  # / must answer 200 with the SPA shell (HTML).
  check / 200 text/html
  # Representative OCR assets: the PaddleOCR models, the recognition dictionary,
  # the ONNX Runtime ES-module glue and WASM binary, the Tesseract language data
  # and worker script, each with the MIME type the browser needs.
  check /paddleocr/ch_PP-OCRv5_det_mobile.onnx 200 application/octet-stream
  check /paddleocr/eslav_PP-OCRv5_rec_mobile.onnx 200 application/octet-stream
  check /paddleocr/ppocrv5_eslav_dict.txt 200 text/plain
  check /paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs 200 text/javascript
  check /paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm 200 application/wasm
  check /tessdata/rus.traineddata.gz 200 application/gzip
  check /tesseract/worker.min.js 200 "text/javascript application/javascript"

  if [ "$app" = "ocr-reader" ]; then
    # Static SEO files are served as themselves with the crawler MIME types.
    check /robots.txt 200 text/plain
    check /sitemap.xml 200 application/xml
    # The Reader has no SPA fallback: an unknown route and a missing OCR
    # resource are real 404s, not an HTTP 200 index.html shell.
    check /does-not-exist 404 ""
    check /paddleocr/does-not-exist.onnx 404 ""
  fi

  exit "$fail"
' sh "$APP"

echo "verify-ocr-image-http: container serves /healthz, / and the OCR assets with the expected MIME types ($IMAGE, $APP)"
