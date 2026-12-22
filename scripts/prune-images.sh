#!/bin/sh
#
# Image cleanup for the VDS deployment directory.
#
# Runs on the VDS (for example from a scheduled workflow over SSH). It removes
# local images of one application repository that are older than the retention
# window, but never removes the tags that a rollback may need:
#   * the currently running tag (IMAGE_TAG in `.env`);
#   * the recorded rollback anchor (`.deploy.previous`);
#   * the floating `latest` tag.
#
# `DEPLOY_APP` selects the profile (`medical`, the default, or `reader`); the
# cleanup only ever lists and removes images of that profile's repository, and
# reads the current/previous tags from that profile's own deployment directory,
# so the two stacks (whose repository names share a prefix) can never prune each
# other. The whole run is serialized with the deploy lock of the same
# directory, so an image required by an in-flight deploy or rollback is never
# removed.
#
# The deploy itself never deletes images, so at least the current and the
# previous version stay available on the host between runs.
#
# Environment:
#   DEPLOY_APP      Target profile: `medical` (default) or `reader`.
#   IMAGE_NAME      Full image name without a tag. Required (defaults to the
#                   profile repository when the wrapper passes it).
#   DEPLOY_PATH     Deployment directory holding `.env` and `.deploy.previous`.
#                   Defaults to the profile directory.
#   RETENTION_DAYS  Keep images newer than this many days. Defaults to 30.
#   PRUNE_DRY_RUN   When truthy (1/true/yes), only report what would be removed.
set -eu

DEPLOY_APP="${DEPLOY_APP:-medical}"

# Profile constants, kept in sync with the deploy scripts.
MEDICAL_DEPLOY_PATH="${MEDICAL_DEPLOY_PATH:-/opt/confidentscan}"
READER_DEPLOY_PATH="${READER_DEPLOY_PATH:-/opt/ocr-reader}"
# Container Registry ID (the path segment after the `cr.yandex/` host). It is
# the single point of change when switching registries: both product
# repositories are derived from it.
REGISTRY_ID="${REGISTRY_ID:-crpkcqhgeamudki4i7cc}"
MEDICAL_IMAGE_NAME="${MEDICAL_IMAGE_NAME:-cr.yandex/$REGISTRY_ID/confidentscan-ocr}"
READER_IMAGE_NAME="${READER_IMAGE_NAME:-cr.yandex/$REGISTRY_ID/ocr-reader}"

case "$DEPLOY_APP" in
  medical)
    DEFAULT_DEPLOY_PATH="$MEDICAL_DEPLOY_PATH"
    DEFAULT_IMAGE_NAME="$MEDICAL_IMAGE_NAME"
    FOREIGN_IMAGE_NAME="$READER_IMAGE_NAME"
    ;;
  reader)
    DEFAULT_DEPLOY_PATH="$READER_DEPLOY_PATH"
    DEFAULT_IMAGE_NAME="$READER_IMAGE_NAME"
    FOREIGN_IMAGE_NAME="$MEDICAL_IMAGE_NAME"
    ;;
  *)
    echo "Invalid DEPLOY_APP: '$DEPLOY_APP' (expected medical or reader)" >&2
    exit 2
    ;;
esac

DEPLOY_PATH="${DEPLOY_PATH:-$DEFAULT_DEPLOY_PATH}"
IMAGE_NAME="${IMAGE_NAME:-$DEFAULT_IMAGE_NAME}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"

: "${IMAGE_NAME:?IMAGE_NAME is required}"

# Normalise the dry-run flag so the CI input (bool) and the host env var agree.
case "${PRUNE_DRY_RUN:-0}" in
  1 | true | yes) DRY_RUN=1 ;;
  *) DRY_RUN=0 ;;
esac

case "$RETENTION_DAYS" in
  '' | *[!0-9]*)
    echo "Invalid RETENTION_DAYS: '$RETENTION_DAYS'" >&2
    exit 1
    ;;
esac

# Never prune the other product's repository: the two repository names share a
# prefix, so an accidental swap would delete the wrong stack's images.
if [ "$IMAGE_NAME" = "$FOREIGN_IMAGE_NAME" ]; then
  echo "Refusing to prune the '$DEPLOY_APP' stack with the other application's image '$IMAGE_NAME'" >&2
  exit 1
fi

# Coordinate with the deploy lock of the same directory so an image needed by an
# in-flight deploy or rollback is never removed. When the lock cannot be taken
# within the bounded wait, skip this run instead of racing the deploy; the next
# scheduled run cleans up.
# The deployment directory is created by provisioning and by the first deploy.
# A scheduled cleanup on a host where the stack was never provisioned must not
# touch the image cache at all, so it exits before listing or removing anything.
if [ ! -d "$DEPLOY_PATH" ]; then
  echo "Deployment directory $DEPLOY_PATH does not exist; skipping image cleanup"
  exit 0
fi

# Coordinate with the deploy lock of the same directory so an image needed by an
# in-flight deploy or rollback is never removed. When the lock cannot be taken
# within the bounded wait, skip this run instead of racing the deploy; the next
# scheduled run cleans up.
exec 8>"$DEPLOY_PATH/.deploy.lock"
lock_wait="${PRUNE_LOCK_WAIT:-30}"
locked=0
attempt=0
while [ "$attempt" -le "$lock_wait" ]; do
  if flock -n 8; then
    locked=1
    break
  fi
  attempt=$((attempt + 1))
  if [ "$attempt" -le "$lock_wait" ]; then
    sleep 1
  fi
done
if [ "$locked" -ne 1 ]; then
  echo "A deploy is in progress in $DEPLOY_PATH; skipping image cleanup" >&2
  exit 0
fi

ENV_FILE="$DEPLOY_PATH/.env"
PREVIOUS_FILE="$DEPLOY_PATH/.deploy.previous"

current_tag() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n 's/^IMAGE_TAG=//p' "$ENV_FILE" | tail -n 1
}

previous_tag() {
  [ -f "$PREVIOUS_FILE" ] || return 0
  head -n 1 "$PREVIOUS_FILE"
}

CURRENT_TAG="$(current_tag || true)"
PREVIOUS_TAG="$(previous_tag || true)"

# A tag must be kept if a rollback could target it. `latest` is not used for
# deploys, but keeping it makes a manual `docker pull` predictable.
keep_tag() {
  [ -n "$CURRENT_TAG" ] && [ "$1" = "$CURRENT_TAG" ] && return 0
  [ -n "$PREVIOUS_TAG" ] && [ "$1" = "$PREVIOUS_TAG" ] && return 0
  [ "$1" = "latest" ] && return 0
  return 1
}

# Cutoff as a Unix timestamp. `date +%s` is POSIX and available in BusyBox.
now="$(date +%s)"
cutoff=$((now - RETENTION_DAYS * 86400))

removed=0
# `docker image ls <repo>` matches the repository exactly, so the sibling
# repository (whose name is a prefix of this one) is never listed here.
for tag in $(docker image ls "$IMAGE_NAME" --format '{{.Tag}}'); do
  [ "$tag" = "<none>" ] && continue
  if keep_tag "$tag"; then
    echo "keep $IMAGE_NAME:$tag (rollback anchor)"
    continue
  fi
  created="$(docker image inspect --format '{{.Created}}' "$IMAGE_NAME:$tag" 2>/dev/null || true)"
  [ -n "$created" ] || continue
  # Docker reports `.Created` as RFC3339Nano in UTC, e.g.
  # `2000-01-01T00:00:00.123Z`. Only that UTC form is handled: a numeric offset
  # would be parsed by `date -u` as if it were already UTC and skew the age, so
  # an unexpected timestamp is skipped rather than mis-read.
  case "$created" in
    *Z) ;;
    *)
      echo "Unexpected image timestamp '$created' for $IMAGE_NAME:$tag; skipping" >&2
      continue
      ;;
  esac
  # BusyBox `date` (used by the CI image and some VDS images) does not parse
  # RFC3339, so normalise to `YYYY-MM-DD HH:MM:SS` and parse in UTC.
  created_norm="$(printf '%s' "$created" | sed -e 's/[.].*//' -e 's/T/ /' -e 's/Z$//')"
  created_ts="$(date -u -d "$created_norm" +%s 2>/dev/null || true)"
  [ -n "$created_ts" ] || continue
  if [ "$created_ts" -ge "$cutoff" ]; then
    echo "keep $IMAGE_NAME:$tag (within retention window)"
    continue
  fi
  echo "remove $IMAGE_NAME:$tag"
  if [ "$DRY_RUN" = "1" ]; then
    removed=$((removed + 1))
    continue
  fi
  # One image held by a stopped container must not abort the whole cleanup:
  # report it and keep going so the other old tags are still pruned.
  if docker image rm "$IMAGE_NAME:$tag"; then
    removed=$((removed + 1))
  else
    echo "Could not remove $IMAGE_NAME:$tag (in use?); skipping" >&2
  fi
done

echo "Prune finished: removed $removed image(s)"
