#!/bin/sh
#
# CI-side wrapper for the scheduled image cleanup cube.
#
# Prepares the SSH key from the environment secrets and runs
# `scripts/prune-images.sh` on the VDS over SSH. Secret values are written to a
# file with mode 600 and never printed. Host key verification is intentionally
# disabled, matching the deploy path.
#
# `DEPLOY_APP` selects the target profile (`medical`, the default, or `reader`);
# each profile cleans only its own image repository and protects only the tags
# recorded in its own deployment directory.
set -eu

: "${SSH_HOST:?SSH_HOST is required}"
: "${SSH_USER:?SSH_USER is required}"
: "${SSH_PRIVATE_KEY:?SSH_PRIVATE_KEY is required}"

DEPLOY_APP="${DEPLOY_APP:-medical}"

# Profile constants, kept in sync with the deploy scripts and the provisioning
# profiles.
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

# The shared global environment defines IMAGE_NAME for the Medical Parser, so
# the Reader profile must never inherit it. Reader derives its repository from
# OCR_READER_IMAGE_NAME — the same variable the deploy and provisioning profiles
# use — so a single registry switch still updates both stacks.
if [ "$DEPLOY_APP" = "reader" ]; then
  IMAGE_NAME="${OCR_READER_IMAGE_NAME:-$DEFAULT_IMAGE_NAME}"
fi

SSH_PORT="${SSH_PORT:-22}"
DEPLOY_PATH="${DEPLOY_PATH:-$DEFAULT_DEPLOY_PATH}"
IMAGE_NAME="${IMAGE_NAME:-$DEFAULT_IMAGE_NAME}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"

# The wrapper and the remote script must agree on the full effective repository
# pair, otherwise the remote cross-application guard can fall back to a stale
# `REGISTRY_ID` default when the registry is switched through the environment
# (or when `OCR_READER_IMAGE_NAME` overrides the reader repository). The
# profile's own repository is the one being pruned (possibly overridden); make
# that the effective value of the matching variable so both can be sent to the
# host.
case "$DEPLOY_APP" in
  medical) MEDICAL_IMAGE_NAME="$IMAGE_NAME" ;;
  reader) READER_IMAGE_NAME="$IMAGE_NAME" ;;
esac

# Normalise the dry-run flag (bool input from CI or an env var) before it is
# embedded into the remote command line.
case "${PRUNE_DRY_RUN:-0}" in
  1 | true | yes) DRY_RUN_FLAG=1 ;;
  *) DRY_RUN_FLAG=0 ;;
esac

case "$RETENTION_DAYS" in
  '' | *[!0-9]*)
    echo "Invalid RETENTION_DAYS: '$RETENTION_DAYS'" >&2
    exit 1
    ;;
esac

# DEPLOY_PATH is embedded into the remote command line; require an absolute
# path and reject characters that could break out of the quotes.
case "$DEPLOY_PATH" in
  /*) ;;
  *)
    echo "Invalid DEPLOY_PATH: '$DEPLOY_PATH'" >&2
    exit 1
    ;;
esac
case "$DEPLOY_PATH" in
  *[!A-Za-z0-9._/-]*)
    echo "Invalid DEPLOY_PATH: '$DEPLOY_PATH'" >&2
    exit 1
    ;;
esac

# IMAGE_NAME, MEDICAL_IMAGE_NAME and READER_IMAGE_NAME are embedded into the
# remote command line. Require values that cannot break out of the surrounding
# quotes: a strict character set rejects quotes, whitespace and control
# characters before any SSH connection is made.
validate_image_name() {
  case "$1" in
    '')
      echo "Invalid IMAGE_NAME: '$1'" >&2
      exit 1
      ;;
    *[!A-Za-z0-9._/:@-]*)
      echo "Invalid IMAGE_NAME: '$1'" >&2
      exit 1
      ;;
  esac
}
validate_image_name "$IMAGE_NAME"
validate_image_name "$MEDICAL_IMAGE_NAME"
validate_image_name "$READER_IMAGE_NAME"
# Never point a cleanup at the other product's repository: the two repositories
# share a name prefix, so this guards against deleting the wrong stack's tags.
if [ "$IMAGE_NAME" = "$FOREIGN_IMAGE_NAME" ]; then
  echo "Refusing to prune the '$DEPLOY_APP' stack with the other application's image '$IMAGE_NAME'" >&2
  exit 1
fi

SCRIPT_DIR="$(dirname "$0")"

KEY_FILE="$(mktemp)"
trap 'rm -f "$KEY_FILE"' EXIT
printf '%s\n' "$SSH_PRIVATE_KEY" > "$KEY_FILE"
chmod 600 "$KEY_FILE"

SSH_OPTS="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15"

ssh $SSH_OPTS -i "$KEY_FILE" -p "$SSH_PORT" "$SSH_USER@$SSH_HOST" \
  "DEPLOY_APP='$DEPLOY_APP' DEPLOY_PATH='$DEPLOY_PATH' IMAGE_NAME='$IMAGE_NAME' MEDICAL_IMAGE_NAME='$MEDICAL_IMAGE_NAME' READER_IMAGE_NAME='$READER_IMAGE_NAME' RETENTION_DAYS='$RETENTION_DAYS' PRUNE_DRY_RUN='$DRY_RUN_FLAG' bash -s" < "$SCRIPT_DIR/prune-images.sh"
