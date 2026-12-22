#!/bin/sh
#
# CI-side wrapper for the production deploy cube.
#
# Runs in one of three modes:
#   * `deploy`   (default) — validates the requested image tag, prepares the
#                SSH key from the environment secrets and runs `deploy-remote.sh`
#                on the VDS over SSH; the tag running before the deploy is
#                recorded so it can be restored later;
#   * `rollback` — re-applies the tag that was running before the last deploy,
#                used when the post-deploy smoke check fails;
#   * `restore`  — applies an explicit `IMAGE_TAG` (the previous working
#                version) without touching the recorded rollback anchor. Used by
#                the manual `rollback-production` workflow.
#
# The wrapper is shared by both products. `DEPLOY_APP` selects the target
# profile (`medical`, the default, or `reader`); the profile decides the compose
# manifest, the deployment directory, the image repository and the loopback
# port that are handed to the remote script, so the two stacks can never share
# deployment state. Calling the script without `DEPLOY_APP` keeps the historic
# Medical Parser behaviour.
#
# Secret values are written to a file with mode 600 and never printed. Host key
# verification is intentionally disabled, so the deploy does not depend on the
# server fingerprint or on a known_hosts secret.
set -eu

: "${SSH_HOST:?SSH_HOST is required}"
: "${SSH_USER:?SSH_USER is required}"
: "${SSH_PRIVATE_KEY:?SSH_PRIVATE_KEY is required}"

MODE="${1:-deploy}"
case "$MODE" in
  deploy | rollback | restore) ;;
  *)
    echo "Usage: $0 [deploy|rollback|restore]" >&2
    exit 2
    ;;
esac

# Target application profile. `medical` is the legacy Medical Parser stack and
# stays the default so the historic call without an app parameter keeps working;
# `reader` selects the independent OCR Reader stack.
DEPLOY_APP="${DEPLOY_APP:-medical}"

# Profile constants. They may be overridden for hosts whose registry path or
# directory layout differs, but the two image repositories must never collapse
# onto each other.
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
    DEFAULT_DEPLOY_PATH="$MEDICAL_DEPLOY_PATH"
    DEFAULT_APP_PORT="$MEDICAL_APP_PORT"
    FOREIGN_DEPLOY_PATH="$READER_DEPLOY_PATH"
    FOREIGN_IMAGE_NAME="$READER_IMAGE_NAME"
    COMPOSE_FILE_NAME="compose.yaml"
    ;;
  reader)
    DEFAULT_DEPLOY_PATH="$READER_DEPLOY_PATH"
    DEFAULT_APP_PORT="$READER_APP_PORT"
    FOREIGN_DEPLOY_PATH="$MEDICAL_DEPLOY_PATH"
    FOREIGN_IMAGE_NAME="$MEDICAL_IMAGE_NAME"
    COMPOSE_FILE_NAME="compose.ocr-reader.yaml"
    ;;
  *)
    echo "Invalid DEPLOY_APP: '$DEPLOY_APP' (expected medical or reader)" >&2
    exit 2
    ;;
esac

# The shared global environment defines IMAGE_NAME for the Medical Parser, so
# the Reader profile must never inherit it. Reader derives its repository from
# OCR_READER_IMAGE_NAME — the same variable the provisioning profile uses — so a
# single registry switch still updates both stacks and the two repositories can
# never collapse onto each other.
if [ "$DEPLOY_APP" = "reader" ]; then
  IMAGE_NAME="${OCR_READER_IMAGE_NAME:-$READER_IMAGE_NAME}"
fi

SSH_PORT="${SSH_PORT:-22}"
# The deployment directory holds the compose manifest and `.env`. Each profile
# owns a distinct directory, so the two deployments never share a lock, an
# anchor or a compose project.
DEPLOY_PATH="${DEPLOY_PATH:-$DEFAULT_DEPLOY_PATH}"
# Loopback port the remote health probe must query; the remote script rejects a
# port that does not match the selected profile.
APP_PORT="${APP_PORT:-$DEFAULT_APP_PORT}"

ROLLBACK_FLAG=0
RESTORE_FLAG=0
EXPECTED_TAG=""

if [ "$MODE" = "rollback" ]; then
  # The remote host owns the previously deployed tag; the CI side only asks it
  # to restore that tag, so no IMAGE_TAG is needed here. EXPECTED_TAG names the
  # tag whose smoke check failed, so the remote script can refuse to roll back a
  # newer, already successful deploy.
  TARGET_TAG=""
  ROLLBACK_FLAG=1
  if [ -n "${IMAGE_TAG:-}" ]; then
    EXPECTED_TAG="$IMAGE_TAG"
  elif [ -n "${SOURCECRAFT_COMMIT_SHORT_SHA:-}" ]; then
    EXPECTED_TAG="sha-${SOURCECRAFT_COMMIT_SHORT_SHA}"
  else
    # No version information available: leave the guard disabled rather than
    # fabricate a tag that could never match the running one.
    EXPECTED_TAG=""
  fi
else
  if [ "$MODE" = "restore" ]; then
    # Manual rollback deploys one concrete version, so the tag is mandatory and
    # must not silently fall back to the commit tag.
    RESTORE_FLAG=1
    if [ -z "${IMAGE_TAG:-}" ]; then
      echo "IMAGE_TAG is required for restore" >&2
      exit 1
    fi
  fi
  # An empty input falls back to the commit tag published by the release
  # workflow. The tag is embedded into the remote command line, so it must be
  # restricted to the Docker tag alphabet; anything else (quotes, `&`, `|`, `\`,
  # spaces, newlines) is rejected before it can reach the server. The check uses
  # a shell `case` (whole-string match) instead of grep: grep is line-based, so
  # a value with an embedded newline could match on one line and still inject.
  if [ -n "${IMAGE_TAG:-}" ]; then
    TARGET_TAG="$IMAGE_TAG"
  else
    TARGET_TAG="sha-${SOURCECRAFT_COMMIT_SHORT_SHA:-}"
  fi
fi

validate_tag() {
  case "$1" in
    '' | *[!A-Za-z0-9._-]* | [!A-Za-z0-9_]*)
      echo "Invalid IMAGE_TAG: '$1'" >&2
      exit 1
      ;;
  esac
  if [ "${#1}" -gt 128 ]; then
    echo "Invalid IMAGE_TAG: '$1'" >&2
    exit 1
  fi
  # `latest` must never be deployed or recorded as a rollback anchor: it is a
  # floating tag and would make the deploy non-reproducible.
  if [ "$1" = "latest" ]; then
    echo "Invalid IMAGE_TAG: 'latest' must not be deployed" >&2
    exit 1
  fi
}

if [ -n "$TARGET_TAG" ]; then
  validate_tag "$TARGET_TAG"
fi
if [ -n "$EXPECTED_TAG" ]; then
  validate_tag "$EXPECTED_TAG"
fi

# DEPLOY_PATH is embedded into the remote command line as well; apply the same
# whole-string validation as for the tag: require an absolute path and reject
# newlines, spaces and shell metacharacters that could break out of the quotes.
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
# The two stacks must never share a deployment directory, otherwise one profile
# would drive the other product's compose project.
if [ "$DEPLOY_PATH" = "$FOREIGN_DEPLOY_PATH" ]; then
  echo "Refusing to use the '$DEPLOY_APP' deploy path '$DEPLOY_PATH' for the other application" >&2
  exit 1
fi

# IMAGE_NAME is embedded into the remote command line as well; it must not
# contain a single quote.
case "${IMAGE_NAME:-}" in
  *"'"*)
    echo "Invalid IMAGE_NAME: '$IMAGE_NAME'" >&2
    exit 1
    ;;
esac
# Never hand the other product's repository to this profile: the remote script
# checks the same, but rejecting it on the CI side gives a clear error before
# any SSH connection is opened.
if [ -n "${IMAGE_NAME:-}" ] && [ "$IMAGE_NAME" = "$FOREIGN_IMAGE_NAME" ]; then
  echo "Refusing to deploy the '$DEPLOY_APP' stack with the other application's image '$IMAGE_NAME'" >&2
  exit 1
fi

case "$APP_PORT" in
  '' | *[!0-9]*)
    echo "Invalid APP_PORT: '$APP_PORT'" >&2
    exit 1
    ;;
esac

SCRIPT_DIR="$(dirname "$0")"
COMPOSE_FILE="$SCRIPT_DIR/../$COMPOSE_FILE_NAME"
if [ ! -f "$COMPOSE_FILE" ]; then
  echo "$COMPOSE_FILE_NAME not found at $COMPOSE_FILE" >&2
  exit 1
fi

KEY_FILE="$(mktemp)"
trap 'rm -f "$KEY_FILE"' EXIT
printf '%s\n' "$SSH_PRIVATE_KEY" > "$KEY_FILE"
chmod 600 "$KEY_FILE"

SSH_OPTS="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15"

# The compose manifest is not secret; pass it base64-encoded so the remote
# script can install it on the first deploy.
COMPOSE_B64="$(base64 < "$COMPOSE_FILE" | tr -d '\n')"

ssh $SSH_OPTS -i "$KEY_FILE" -p "$SSH_PORT" "$SSH_USER@$SSH_HOST" \
  "DEPLOY_APP='$DEPLOY_APP' DEPLOY_PATH='$DEPLOY_PATH' APP_PORT='$APP_PORT' ROLLBACK='$ROLLBACK_FLAG' RESTORE='$RESTORE_FLAG' TARGET_TAG='$TARGET_TAG' EXPECTED_TAG='$EXPECTED_TAG' COMPOSE_B64='$COMPOSE_B64' IMAGE_NAME='${IMAGE_NAME:-}' bash -s" < "$SCRIPT_DIR/deploy-remote.sh"
