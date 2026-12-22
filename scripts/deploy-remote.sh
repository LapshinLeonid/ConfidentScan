#!/bin/sh
#
# Remote production deploy script. It runs on the VDS as
# `ssh ... "DEPLOY_APP=... DEPLOY_PATH=... TARGET_TAG=... bash -s"` and is fed
# over stdin. It stays POSIX-compatible so it can also run under `sh` (for
# example in tests).
#
# The script is shared by both products. `DEPLOY_APP` selects the profile
# (`medical`, the default, or `reader`). Each profile owns a distinct deployment
# directory, compose project, loopback port, image repository and rollback
# anchor, so a deploy of one product can never switch or roll back the other.
#
# The deployment is serialized with a lock file in the selected directory so
# that two concurrent runs for the same application cannot switch the image tag
# at the same time. If pulling or starting the new tag fails, the script rolls
# back to the previously recorded tag of the same application.
#
# Three modes are supported:
#   * deploy  (default) — apply TARGET_TAG and record the previously running
#               tag as the rollback anchor;
#   * ROLLBACK=1 — re-apply the recorded rollback anchor (automatic rollback);
#   * RESTORE=1  — apply TARGET_TAG as an explicit manual rollback without
#               changing the recorded anchor.
set -eu

: "${DEPLOY_PATH:?DEPLOY_PATH is required}"

# Target application profile. `medical` is the legacy Medical Parser stack and
# stays the default; `reader` selects the independent OCR Reader stack.
DEPLOY_APP="${DEPLOY_APP:-medical}"

# Profile constants, matching the provisioning profiles (`--profile
# medical|reader`) and the compose manifests. They may be overridden for hosts
# with a different layout, but the two repositories must stay distinct.
MEDICAL_DEPLOY_PATH="${MEDICAL_DEPLOY_PATH:-/opt/confidentscan}"
READER_DEPLOY_PATH="${READER_DEPLOY_PATH:-/opt/ocr-reader}"
# Container Registry ID (the path segment after the `cr.yandex/` host). It is
# the single point of change when switching registries: both product
# repositories are derived from it.
REGISTRY_ID="${REGISTRY_ID:-crpkcqhgeamudki4i7cc}"
MEDICAL_IMAGE_NAME="${MEDICAL_IMAGE_NAME:-cr.yandex/$REGISTRY_ID/confidentscan-ocr}"
READER_IMAGE_NAME="${READER_IMAGE_NAME:-cr.yandex/$REGISTRY_ID/ocr-reader}"
MEDICAL_APP_PORT="${MEDICAL_APP_PORT:-8080}"
READER_APP_PORT="${READER_APP_PORT:-8081}"

case "$DEPLOY_APP" in
  medical)
    EXPECTED_PORT="$MEDICAL_APP_PORT"
    FOREIGN_DEPLOY_PATH="$READER_DEPLOY_PATH"
    FOREIGN_IMAGE_NAME="$READER_IMAGE_NAME"
    APP_PROJECT="confidentscan"
    ;;
  reader)
    EXPECTED_PORT="$READER_APP_PORT"
    FOREIGN_DEPLOY_PATH="$MEDICAL_DEPLOY_PATH"
    FOREIGN_IMAGE_NAME="$MEDICAL_IMAGE_NAME"
    APP_PROJECT="ocr-reader"
    ;;
  *)
    echo "Invalid DEPLOY_APP: '$DEPLOY_APP' (expected medical or reader)" >&2
    exit 2
    ;;
esac

# The loopback port the health probe must query. It is fixed per profile: a
# deploy that points the probe at the other product's port would report a
# foreign container as healthy.
APP_PORT="${APP_PORT:-$EXPECTED_PORT}"
case "$APP_PORT" in
  '' | *[!0-9]*)
    echo "Invalid APP_PORT: '$APP_PORT'" >&2
    exit 1
    ;;
esac
if [ "$APP_PORT" != "$EXPECTED_PORT" ]; then
  echo "APP_PORT '$APP_PORT' does not match the '$DEPLOY_APP' profile (expected $EXPECTED_PORT)" >&2
  exit 1
fi

# The two stacks must never share a deployment directory: one profile would then
# operate on the other product's compose project and lock.
if [ "$DEPLOY_PATH" = "$FOREIGN_DEPLOY_PATH" ]; then
  echo "Refusing to use the '$DEPLOY_APP' deploy path '$DEPLOY_PATH' for the other application" >&2
  exit 1
fi

# Rollback mode re-applies the tag that was running before the last deploy. It
# is used by the CI side when the external smoke check fails after the new
# version was already started. In that mode TARGET_TAG is not used, so it is
# neither required nor validated.
ROLLBACK="${ROLLBACK:-0}"
# Restore mode applies an explicit TARGET_TAG (a previous working version)
# chosen by the operator. It is the manual rollback path and does not touch the
# recorded rollback anchor.
RESTORE="${RESTORE:-0}"
# The tag whose smoke check failed. When set, ROLLBACK mode only rolls back if
# that tag is still the running one, so a late smoke failure cannot undo a newer
# successful deploy.
EXPECTED_TAG="${EXPECTED_TAG:-}"

# Rejects the Docker tag alphabet violations and the floating `latest` tag. The
# whole-string `case` (not a line-based `grep`) closes the newline-injection
# bypass. `latest` is never allowed as a deploy target or rollback anchor.
validate_tag() {
  case "$1" in
    '' | *[!A-Za-z0-9._-]* | [!A-Za-z0-9_]*)
      echo "Invalid TARGET_TAG: '$1'" >&2
      return 1
      ;;
  esac
  if [ "${#1}" -gt 128 ]; then
    echo "Invalid TARGET_TAG: '$1'" >&2
    return 1
  fi
  if [ "$1" = "latest" ]; then
    echo "Invalid TARGET_TAG: 'latest' must not be deployed" >&2
    return 1
  fi
  return 0
}

if [ "$ROLLBACK" != "1" ]; then
  : "${TARGET_TAG:?TARGET_TAG is required}"
  validate_tag "$TARGET_TAG"
fi
if [ -n "$EXPECTED_TAG" ]; then
  validate_tag "$EXPECTED_TAG"
fi

# The deployment directory may not exist yet on a fresh host; create it so the
# compose manifest and .env can be placed/updated there.
mkdir -p "$DEPLOY_PATH"
cd "$DEPLOY_PATH"

ENV_FILE="$DEPLOY_PATH/.env"
COMPOSE_FILE="$DEPLOY_PATH/compose.yaml"

# Install the compose manifest on the first deploy. It is delivered
# base64-encoded by the CI wrapper and is not secret. The manifest is stored
# under the fixed name `compose.yaml` in the selected directory, so the profile
# is encoded by the directory rather than by the file name on the host.
if [ ! -f "$COMPOSE_FILE" ]; then
  if [ -n "${COMPOSE_B64:-}" ]; then
    printf '%s' "$COMPOSE_B64" | base64 -d > "$COMPOSE_FILE"
  else
    echo "Missing $COMPOSE_FILE and no compose manifest was provided" >&2
    exit 1
  fi
fi

# The default repository baked into the installed compose manifest, parsed from
# the `image:` line's `${IMAGE_NAME:-<repo>}` default. Used to confirm the
# installed manifest belongs to the selected profile: a Reader manifest in a
# Medical Parser directory (or the other way round) is refused before `.env` is
# touched. Older manifests without the pattern yield an empty value and are
# left to the resolved-image check. The default may itself contain a nested
# `${REGISTRY_ID:-<id>}` reference, which is resolved to its default so the
# repository can still be compared with the profile repository.
compose_manifest_repo() {
  sed -n 's/.*IMAGE_NAME:-\(.*\)}:.*/\1/p' "$COMPOSE_FILE" \
    | head -n 1 \
    | sed 's/\${[A-Za-z_][A-Za-z0-9_]*:-\([^}]*\)}/\1/g'
}

# Serialize concurrent deploys of the same application. `flock -n` in a retry
# loop is used instead of `flock -w`, because busybox flock (used on some hosts)
# does not support `-w`. The wait is kept well below the cube timeout so a stuck
# deploy cannot exceed `max_cube_duration`.
LOCK_WAIT="${DEPLOY_LOCK_WAIT:-120}"
exec 9>"$DEPLOY_PATH/.deploy.lock"
locked=0
attempt=0
while [ "$attempt" -le "$LOCK_WAIT" ]; do
  if flock -n 9; then
    locked=1
    break
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -le "$LOCK_WAIT" ]; then
    sleep 1
  fi
done
if [ "$locked" -ne 1 ]; then
  echo "Another deployment is in progress; aborting" >&2
  exit 1
fi

# Scope every `docker compose` call to this application's project so that
# `up --remove-orphans` (and `down`, if it were ever used) can only ever affect
# this profile's containers, never the other product's project.
COMPOSE_PROJECT_NAME="$APP_PROJECT"
export COMPOSE_PROJECT_NAME

# Short-lived IAM token of the VM service account from the metadata service,
# the same source the provisioning script uses. No long-lived registry keys
# are stored on the host.
REGISTRY_METADATA_URL="${REGISTRY_METADATA_URL:-http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token}"

fetch_metadata_iam_token() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --connect-timeout 2 --max-time 5 \
      -H 'Metadata-Flavor: Google' "$REGISTRY_METADATA_URL" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O- --header='Metadata-Flavor: Google' --timeout=5 "$REGISTRY_METADATA_URL" 2>/dev/null
  fi \
    | grep -o '"access_token"[[:space:]]*:[[:space:]]*"[^"]*"' \
    | head -n1 | cut -d'"' -f4 || true
}

# Image name that `docker compose` will actually pull, resolved the same way
# compose resolves it: the deploy environment (`IMAGE_NAME`) wins, otherwise the
# effective image is read from `docker compose config` (which resolves the
# `.env` file and the default baked into `compose.yaml`, so it also works on a
# fresh host without `.env`), and only then from the raw `.env`. Keeping the
# login aligned with the image being deployed means it can never target a
# different registry than the pull.
resolved_image_name() {
  if [ -n "${IMAGE_NAME:-}" ]; then
    printf '%s' "$IMAGE_NAME"
    return 0
  fi

  # Ask compose for the effective image reference with the target tag
  # substituted, so a fresh host without `.env` still resolves the default.
  ref="$(IMAGE_TAG="$TARGET_TAG" docker compose config --images 2>/dev/null | head -n1 || true)"
  if [ -n "$ref" ]; then
    printf '%s' "${ref%:*}"
    return 0
  fi

  # Fallback: the raw IMAGE_NAME line from `.env`, with a trailing CR and
  # surrounding quotes stripped the same way compose strips them. A
  # `${REGISTRY_ID}` reference is resolved from the same `.env` (or the
  # process environment) so the value still names a real repository.
  [ -f "$ENV_FILE" ] || return 0
  raw="$(sed -n 's/^IMAGE_NAME=//p' "$ENV_FILE" | tail -n 1 \
    | tr -d '\r' | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/")"
  case "$raw" in
    *'${REGISTRY_ID}'*)
      registry_id="$(sed -n 's/^REGISTRY_ID=//p' "$ENV_FILE" | tail -n 1 | tr -d '\r')"
      [ -n "$registry_id" ] || registry_id="$REGISTRY_ID"
      printf '%s' "$raw" | sed "s/[\$]{REGISTRY_ID}/$registry_id/g"
      ;;
    *) printf '%s' "$raw" ;;
  esac
}

# Registry host from a `<host>/<path>` image name. Empty when the value has no
# host part, which the caller treats as an unrecoverable configuration error.
registry_host() {
  case "$1" in
    */*) printf '%s' "${1%%/*}" ;;
    *) : ;;
  esac
}

# Resolve the image to deploy and log in to its registry under the short-lived
# IAM token. The token is passed through stdin and never appears in the process
# arguments.
#
# Returns 0 when the login is confirmed and 1 when it cannot be established
# (image or host unresolved, wrong profile, token unavailable or login failed).
# Shared by the deploy/restore path and the rollback path, which both need read
# access before they can verify a tag.
registry_login() {
  name="$(resolved_image_name)"
  if [ -z "$name" ]; then
    echo "Cannot determine the image to deploy: set IMAGE_NAME or provide .env/compose.yaml with an image" >&2
    return 1
  fi
  # Never deploy the other product's image under this profile, and never drive
  # a manifest that belongs to the other product.
  if [ "$name" = "$FOREIGN_IMAGE_NAME" ]; then
    echo "Refusing to deploy the '$DEPLOY_APP' stack with the other application's image '$name'" >&2
    return 1
  fi
  manifest_repo="$(compose_manifest_repo)"
  if [ -n "$manifest_repo" ] && [ "$manifest_repo" = "$FOREIGN_IMAGE_NAME" ]; then
    echo "Installed compose manifest belongs to the other application ('$manifest_repo'); refusing to deploy the '$DEPLOY_APP' stack" >&2
    return 1
  fi
  host="$(registry_host "$name")"
  if [ -z "$host" ]; then
    echo "Cannot determine the registry host from image '$name'" >&2
    return 1
  fi

  token="$(fetch_metadata_iam_token || true)"
  if [ -z "$token" ]; then
    echo "Cannot access registry $host: no IAM token from the metadata service" >&2
    return 1
  fi
  if ! printf '%s' "$token" | docker login "$host" --username iam --password-stdin; then
    unset token
    echo "Cannot access registry $host: docker login failed" >&2
    return 1
  fi
  unset token
  return 0
}

# Make the registry readable before touching the deploy state: confirm the
# installed compose manifest matches the profile and the requested image, log in
# under the short-lived IAM token and verify the target tag can actually be
# pulled.
#
# Returns 0 when access is confirmed and 1 when it cannot be established. The
# caller aborts on failure instead of letting `docker compose pull` fail with an
# opaque `403 FORBIDDEN`.
registry_access() {
  registry_login || return 1
  name="$(resolved_image_name)"
  host="$(registry_host "$name")"

  # Confirm read access with a trial pull of the exact image before switching
  # the tag. A failure here is reported clearly and leaves the deploy state
  # untouched (no rollback is needed).
  if ! docker pull "$name:$TARGET_TAG"; then
    echo "Cannot access registry $host: pulling $name:$TARGET_TAG failed" >&2
    return 1
  fi
  return 0
}

# True when the given tag of the resolved image is actually present in the
# registry and can be pulled. Used to refuse a rollback anchor that was never
# published: a deploy must never record or restore a tag that does not exist,
# otherwise a failed release would leave the stack pointed at a missing image.
image_available() {
  name="$(resolved_image_name)"
  [ -n "$name" ] || return 1
  docker pull "$name:$1" >/dev/null 2>&1
}

# The identity marker that distinguishes the two products. They are built from
# the same context, so the marker is the only reliable way to tell them apart;
# it mirrors `scripts/verify-ocr-image.sh` and `scripts/smoke-check.sh`. The
# Medical Parser is identified by its entry-point title, the OCR Reader by the
# stable `app-identity` meta marker.
image_identity_marker() {
  case "$DEPLOY_APP" in
    medical) printf '%s' '<title>OCR Web Application</title>' ;;
    reader) printf '%s' 'name="app-identity" content="ocr-reader"' ;;
  esac
}

# True when the pulled target tag really is the requested application. A wrong
# or stale image can end up under an expected tag (for example a Reader build
# that predates the stable `app-identity` marker), so the identity is confirmed
# from the image itself before the running tag is switched. Used only by the
# deploy path: restore/rollback deliberately keep accepting an older image that
# predates the marker.
image_is_expected_app() {
  name="$(resolved_image_name)"
  [ -n "$name" ] || return 1
  marker="$(image_identity_marker)"
  docker run --rm --entrypoint sh "$name:$TARGET_TAG" \
    -c "grep -qE '$marker' /usr/share/nginx/html/index.html" >/dev/null 2>&1
}

prev_tag() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n 's/^IMAGE_TAG=//p' "$ENV_FILE" | tail -n 1
}

set_tag() {
  if [ -f "$ENV_FILE" ] && grep -q '^IMAGE_TAG=' "$ENV_FILE"; then
    sed -i "s|^IMAGE_TAG=.*|IMAGE_TAG=$1|" "$ENV_FILE"
  else
    printf 'IMAGE_TAG=%s\n' "$1" >> "$ENV_FILE"
  fi
}

# Each step is checked explicitly: a failing `pull` must not be masked by a
# later `up` that would reuse a stale local image.
apply_tag() {
  IMAGE_TAG="$1" docker compose pull || return 1
  IMAGE_TAG="$1" docker compose up -d --remove-orphans || return 1
}

check_once() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 10 "http://127.0.0.1:$APP_PORT/healthz" >/dev/null 2>&1
  else
    wget -q -T 10 -O /dev/null "http://127.0.0.1:$APP_PORT/healthz"
  fi
}

# The container health status is reported by Docker from the HEALTHCHECK
# declared in the compose manifest. An empty status means no health check is
# configured, which is accepted; otherwise the container must reach `healthy`
# so that a started-but-broken container cannot pass the deploy.
#
# The container id is resolved through Compose itself (`docker compose ps -q`)
# instead of a hardcoded name, so renaming `container_name`/the service in the
# manifest cannot silently break the health gate. Compose runs in the selected
# directory under the selected project, so the status is always that of this
# application's stack.
container_healthy() {
  if ! ids="$(docker compose ps -q 2>/dev/null)"; then
    return 1
  fi
  [ -n "$ids" ] || return 1
  for id in $ids; do
    if ! status="$(docker inspect \
      --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' \
      "$id" 2>/dev/null)"; then
      return 1
    fi
    if [ -n "$status" ] && [ "$status" != "healthy" ]; then
      return 1
    fi
  done
  return 0
}

wait_healthy() {
  retries="${DEPLOY_HEALTH_RETRIES:-20}"
  delay="${DEPLOY_HEALTH_DELAY:-3}"
  i=0
  while [ "$i" -lt "$retries" ]; do
    if check_once && container_healthy; then
      return 0
    fi
    i=$((i + 1))
    echo "Health check attempt $i/$retries failed" >&2
    sleep "$delay"
  done
  return 1
}

# Print the compose state and recent container logs to make a failed deploy
# self-diagnosing in the CI log.
diagnose() {
  echo "--- docker compose ps ($DEPLOY_APP) ---" >&2
  docker compose ps >&2 2>&1 || true
  echo "--- docker compose logs (tail) ---" >&2
  docker compose logs --tail 50 >&2 2>&1 || true
}

PREVIOUS_TAG="$(prev_tag || true)"

# Automatic rollback inside the deploy path. It only ever touches this
# application's directory and anchor. A first deploy without an anchor fails
# with a clear diagnostic instead of falling back to another product's tag.
rollback() {
  if [ -z "$PREVIOUS_TAG" ]; then
    echo "No previous tag recorded for the '$DEPLOY_APP' stack; cannot roll back" >&2
    return 0
  fi
  if [ "$PREVIOUS_TAG" = "latest" ]; then
    echo "Refusing to roll back to the disallowed 'latest' tag; manual intervention required" >&2
    return 0
  fi
  # The tag recorded in `.env` may have been seeded by provisioning and never
  # published. Only restore a tag that actually exists, so the stack is never
  # left pointed at a missing image.
  if ! image_available "$PREVIOUS_TAG"; then
    echo "Previous tag $PREVIOUS_TAG is not available in the registry; cannot roll back" >&2
    return 0
  fi
  echo "Rolling back to previous tag $PREVIOUS_TAG" >&2
  set_tag "$PREVIOUS_TAG"
  apply_tag "$PREVIOUS_TAG" || true
  wait_healthy || true
}

# Rollback mode: re-apply the tag recorded before the last deploy. It is
# triggered by the CI side when the external HTTPS smoke check fails after the
# new version has already been started.
if [ "$ROLLBACK" = "1" ]; then
  previous_file="$DEPLOY_PATH/.deploy.previous"
  if [ ! -f "$previous_file" ]; then
    echo "No previous tag recorded for the '$DEPLOY_APP' stack; cannot roll back" >&2
    exit 1
  fi
  ROLLBACK_TAG="$(cat "$previous_file")"
  validate_tag "$ROLLBACK_TAG"
  running="$(prev_tag || true)"
  # Guard against a late smoke failure: if the tag whose smoke failed is no
  # longer the running one, a newer deploy has already superseded it and must
  # not be rolled back. The comparison happens under the lock, so it is
  # race-free with respect to other deploys of the same application.
  if [ -n "$EXPECTED_TAG" ]; then
    if [ "$running" != "$EXPECTED_TAG" ]; then
      echo "Current tag '$running' is not the failed tag '$EXPECTED_TAG'; a newer deploy superseded it, skipping rollback" >&2
      exit 0
    fi
  fi
  # A recorded anchor equal to the running tag is not a previous working
  # version: re-applying it would restore the very tag that just failed. This is
  # what happens when the stack is (re)deployed on the tag it is already running
  # and the smoke check rejects that tag itself (for example a stale Reader
  # image without the identity marker). Report it instead of a no-op "rollback"
  # that leaves the broken version running.
  if [ -n "$running" ] && [ "$ROLLBACK_TAG" = "$running" ]; then
    echo "Rollback anchor $ROLLBACK_TAG equals the failed running tag; there is no previous working version to restore — deploy a newer tag instead" >&2
    exit 1
  fi
  # Verify the anchor is still published before switching to it. A stale or
  # never-published anchor must fail with a clear diagnostic instead of a raw
  # `docker compose pull` "not found" that leaves `.env` pointing at a missing
  # image.
  if ! registry_login; then
    echo "Cannot verify rollback anchor $ROLLBACK_TAG: registry access failed" >&2
    exit 1
  fi
  if ! image_available "$ROLLBACK_TAG"; then
    echo "Rollback anchor $ROLLBACK_TAG is not available in the registry; cannot roll back" >&2
    exit 1
  fi
  echo "Rolling back to previous tag $ROLLBACK_TAG" >&2
  set_tag "$ROLLBACK_TAG"
  if ! apply_tag "$ROLLBACK_TAG"; then
    diagnose
    exit 1
  fi
  if ! wait_healthy; then
    diagnose
    exit 1
  fi
  echo "Rolled back to tag $ROLLBACK_TAG"
  exit 0
fi

# Make the registry readable before any pull that uses TARGET_TAG. Rollback
# mode above logs in on its own to verify the anchor and exits before this
# point, so the check only guards the deploy and restore paths.
if ! registry_access; then
  echo "Registry access could not be established; aborting before pull" >&2
  exit 1
fi

# Restore mode: apply an explicit tag chosen by the operator (manual rollback).
# The recorded rollback anchor is left untouched, because the restored tag
# becomes the running version and a later deploy will record it as the anchor.
if [ "$RESTORE" = "1" ]; then
  echo "Restoring tag $TARGET_TAG" >&2
  set_tag "$TARGET_TAG"
  if ! apply_tag "$TARGET_TAG"; then
    diagnose
    exit 1
  fi
  if ! wait_healthy; then
    diagnose
    exit 1
  fi
  echo "Restored tag $TARGET_TAG"
  exit 0
fi

# Confirm the pulled target tag really is the requested application before the
# running tag is switched. The two products share a build context, so a wrong or
# stale image can be published under an expected tag; the image itself carries
# the identity marker (the same one the post-deploy smoke check looks for over
# HTTP). Refusing it here turns an opaque post-deploy smoke failure — followed
# by a rollback to the same tag — into a precise deploy-time error, and leaves
# the running version untouched. Restore/rollback above deliberately skip this,
# so an older image that predates the marker can still be restored.
if ! image_is_expected_app; then
  echo "The image $TARGET_TAG is not the '$DEPLOY_APP' application (identity marker missing); refusing to deploy" >&2
  exit 1
fi

# Persist the previously deployed tag so that the CI-side smoke check can roll
# back to it even though it runs in a separate step, after this script has
# already exited successfully. Re-applying the current tag is a no-op for the
# anchor: it must not overwrite a working rollback anchor with the same tag.
# The previous tag is only recorded when it is actually published, so a tag
# seeded by provisioning but never deployed cannot become a rollback anchor
# that points at a missing image.
if [ -n "$PREVIOUS_TAG" ] && [ "$PREVIOUS_TAG" != "latest" ] && [ "$PREVIOUS_TAG" != "$TARGET_TAG" ]; then
  if image_available "$PREVIOUS_TAG"; then
    printf '%s\n' "$PREVIOUS_TAG" > "$DEPLOY_PATH/.deploy.previous"
  else
    echo "Previous tag $PREVIOUS_TAG is not available in the registry; not recording it as a rollback anchor" >&2
  fi
fi

set_tag "$TARGET_TAG"
if ! apply_tag "$TARGET_TAG"; then
  echo "Deploy of tag $TARGET_TAG failed" >&2
  diagnose
  rollback
  exit 1
fi
if ! wait_healthy; then
  echo "Health check failed for tag $TARGET_TAG" >&2
  diagnose
  rollback
  exit 1
fi
echo "Deployed tag $TARGET_TAG"
