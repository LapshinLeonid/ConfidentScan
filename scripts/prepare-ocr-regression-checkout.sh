#!/bin/sh
#
# CI-side helper that prepares the repository checkout used by the OCR
# regression scenario on the VDS.
#
# The `ocr-regression` workflow runs `scripts/run-ocr-regression.sh` on the
# server, but that script lives in a repository checkout which no provisioning
# step creates. This helper streams the files the scenario needs (`scripts/`,
# `package.json`, `package-lock.json`) from the CI checkout into the remote
# directory over SSH, installs Node.js and npm when they are missing and then
# installs the Node dependencies, so the workflow does not depend on a manually
# prepared server checkout.
#
# Installation is tracked by a `.deps-ready` marker that stores a fingerprint of
# every dependency manifest and is written only after both `npm ci` and the
# Playwright browser install succeed. A partial install left by a failed
# `npm ci` therefore never counts as ready (the next run retries). The
# fingerprint covers the root `package.json`, the root `package-lock.json` and
# the manifest of every existing workspace package, in a deterministic order, so
# a lockfile bump *or* a workspace manifest change invalidates the fingerprint
# and triggers a reinstall instead of silently keeping stale dependencies.
# `npm ci` replaces `node_modules` on its own, so no explicit cleanup is needed
# before it. The fingerprint also carries a version
# (`DEPS_FINGERPRINT_VERSION`) so that changing *how* the fingerprint or the
# browser is computed invalidates markers written by an older script: without it
# a server whose marker is still current would skip the install step and never
# pick up the new command.
#
# Only repository sources are transferred: the medical test set (images and the
# reference workbook) and the generated reports never leave the server, and the
# `node_modules` tree already present on the server is preserved. The private
# key is written to a temporary file with mode 600 and is never printed.
#
# Exit codes:
#   0  the checkout is ready on the server;
#   2  invalid configuration;
#   3  an infrastructure error (SSH transport, unwritable directory, a Node.js
#      runtime that cannot be installed).
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)

DEFAULT_SSH_PORT=22
DEFAULT_REMOTE_DIR=/opt/medical-ocr/app

# Bump when the fingerprint inputs or the installation command change in a way
# that must be re-run on a server that already carries a current marker (for
# example when the fingerprint starts covering workspace manifests, or when the
# browser install gains `--with-deps`). The value is part of the marker
# fingerprint.
DEPS_FINGERPRINT_VERSION=3

PROGRAM=$(basename -- "$0")

usage() {
  cat <<EOF
Usage: $PROGRAM [OPTIONS]

Prepare the repository checkout for the OCR regression scenario on the VDS.

Options:
  --remote-dir DIR Directory of the repository checkout on the server.
                   Overrides OCR_REGRESSION_REMOTE_DIR.
                   Default: $DEFAULT_REMOTE_DIR.
  --ssh-port PORT  SSH port of the server. Overrides SSH_PORT.
                   Default: $DEFAULT_SSH_PORT.
  --verbose        Print the resolved configuration. Never prints the private
                   key or medical data.
  -h, --help       Show this help and exit.

Environment:
  SSH_HOST         Server host name or address (required).
  SSH_USER         SSH user on the server (required).
  SSH_PRIVATE_KEY  Private key used to authenticate (required).
  SSH_PORT         SSH port. Default: $DEFAULT_SSH_PORT.
  OCR_REGRESSION_REMOTE_DIR
                   Repository checkout on the server.
                   Default: $DEFAULT_REMOTE_DIR.

Exit codes: 0 success, 2 invalid configuration, 3 infrastructure error.
EOF
}

die() {
  printf '%s: %s\n' "$PROGRAM" "$1" >&2
  exit "${2:-2}"
}

log() {
  printf '[%s] %s\n' "$PROGRAM" "$*"
}

verbose() {
  if [ "$VERBOSE" -eq 1 ]; then
    printf '[%s] %s\n' "$PROGRAM" "$*"
  fi
}

# Quote a value for the remote POSIX shell (see run-ocr-regression-ssh.sh).
shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Print the workspace globs declared in a root manifest, one per line. The
# transferred manifests and the install fingerprint are derived from the
# declared workspace layout instead of duplicating the `workspaces` field, so a
# layout change is picked up here automatically. A manifest without a
# `workspaces` field yields no globs.
workspace_globs() {
  sed -n '/"workspaces"[[:space:]]*:/,/]/p' "$1" |
    sed '1s/.*\[//' |
    tr ',' '\n' |
    sed -n 's/.*"\([^"]*\)".*/\1/p'
}

# Print the dependency manifests that define the installed dependency tree, one
# relative path per line: the root `package.json`, the root `package-lock.json`
# and the manifest of every existing workspace package, in a deterministic
# order. A workspace directory without a manifest is a hard error: the
# environment must never be reported as ready when an expected manifest is
# missing.
collect_manifests() {
  [ -f "$REPO_ROOT/package.json" ] || die "missing root manifest: package.json"
  [ -f "$REPO_ROOT/package-lock.json" ] || die "missing root lock file: package-lock.json"

  printf '%s\n' package.json package-lock.json

  globs=$(workspace_globs "$REPO_ROOT/package.json")
  # `set -f` keeps the globs literal while they are split into positional
  # parameters; globbing is needed again below to expand each glob against the
  # repository root rather than the current working directory.
  set -f
  set -- $globs
  set +f
  workspace_manifests=
  for glob in "$@"; do
    for dir in "$REPO_ROOT"/$glob; do
      [ -d "$dir" ] || continue
      [ -f "$dir/package.json" ] ||
        die "workspace '$dir' has no package.json manifest"
      workspace_manifests="$workspace_manifests
${dir#"$REPO_ROOT"/}/package.json"
    done
  done

  # Drop the leading empty line and sort the workspace manifests so the order
  # never depends on the glob or filesystem order.
  printf '%s\n' "$workspace_manifests" | sed '/^$/d' | LC_ALL=C sort
}

# Print the source commit of the CI or calling checkout, used as
# `VITE_APP_COMMIT` for the tooling build on the server. The server checkout has
# no Git metadata, so the identifier is resolved here and transferred
# explicitly. The explicit `OCR_TOOLING_APP_COMMIT` wins over the CI-provided
# `SOURCECRAFT_COMMIT_SHORT_SHA`, which in turn wins over the local Git checkout.
# Returns non-zero when the commit cannot be determined.
resolve_source_commit() {
  if [ -n "${OCR_TOOLING_APP_COMMIT:-}" ]; then
    printf '%s\n' "$OCR_TOOLING_APP_COMMIT"
    return 0
  fi
  if [ -n "${SOURCECRAFT_COMMIT_SHORT_SHA:-}" ]; then
    printf '%s\n' "$SOURCECRAFT_COMMIT_SHORT_SHA"
    return 0
  fi
  if [ -d "$REPO_ROOT/.git" ] && command -v git >/dev/null 2>&1; then
    _commit=$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || true)
    if [ -n "$_commit" ]; then
      printf '%s\n' "$_commit"
      return 0
    fi
  fi
  return 1
}

VERBOSE=0
REMOTE_DIR_OPT=
SSH_PORT_OPT=

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --remote-dir)
      [ "$#" -ge 2 ] || die "option --remote-dir requires a value"
      [ -n "$2" ] || die "option --remote-dir requires a non-empty value"
      REMOTE_DIR_OPT=$2
      shift 2
      ;;
    --remote-dir=*)
      REMOTE_DIR_OPT=${1#*=}
      [ -n "$REMOTE_DIR_OPT" ] || die "option --remote-dir requires a non-empty value"
      shift
      ;;
    --ssh-port)
      [ "$#" -ge 2 ] || die "option --ssh-port requires a value"
      [ -n "$2" ] || die "option --ssh-port requires a non-empty value"
      SSH_PORT_OPT=$2
      shift 2
      ;;
    --ssh-port=*)
      SSH_PORT_OPT=${1#*=}
      [ -n "$SSH_PORT_OPT" ] || die "option --ssh-port requires a non-empty value"
      shift
      ;;
    --verbose)
      VERBOSE=1
      shift
      ;;
    --)
      shift
      break
      ;;
    -*)
      usage >&2
      die "unknown option: $1"
      ;;
    *)
      usage >&2
      die "unexpected argument: $1"
      ;;
  esac
done

[ "$#" -eq 0 ] || die "unexpected argument: $1"

# Resolve the connection configuration.
SSH_HOST=${SSH_HOST:-}
SSH_USER=${SSH_USER:-}
SSH_PRIVATE_KEY=${SSH_PRIVATE_KEY:-}
SSH_PORT=${SSH_PORT_OPT:-${SSH_PORT:-$DEFAULT_SSH_PORT}}
REMOTE_DIR=${REMOTE_DIR_OPT:-${OCR_REGRESSION_REMOTE_DIR:-$DEFAULT_REMOTE_DIR}}

[ -n "$SSH_HOST" ] || die "SSH_HOST is required"
[ -n "$SSH_USER" ] || die "SSH_USER is required"
[ -n "$SSH_PRIVATE_KEY" ] || die "SSH_PRIVATE_KEY is required"

case "$SSH_PORT" in
  '' | *[!0-9]*) die "SSH port must be a positive integer: '$SSH_PORT'" ;;
esac
[ "$SSH_PORT" -gt 0 ] || die "SSH port must be a positive integer: '$SSH_PORT'"

case "$REMOTE_DIR" in
  /*) ;;
  *) die "remote directory must be an absolute path: '$REMOTE_DIR'" ;;
esac
case "$REMOTE_DIR" in
  *[!A-Za-z0-9._/-]*)
    die "remote directory must not contain spaces or shell metacharacters: '$REMOTE_DIR'"
    ;;
esac

verbose "ssh host:   $SSH_USER@$SSH_HOST:$SSH_PORT"
verbose "remote dir: $REMOTE_DIR"

log "preparing OCR regression checkout at $REMOTE_DIR over SSH"

KEY_FILE="$(mktemp)"
trap 'rm -f "$KEY_FILE"' EXIT
printf '%s\n' "$SSH_PRIVATE_KEY" > "$KEY_FILE"
chmod 600 "$KEY_FILE"

SSH_OPTS="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15"

remote() {
  ssh $SSH_OPTS -i "$KEY_FILE" -p "$SSH_PORT" "$SSH_USER@$SSH_HOST" "$1"
}

# Stream the files the scenario needs. Extracting over an existing checkout is
# idempotent and leaves `node_modules` untouched, so only the sources are
# refreshed on every run. The workspace manifests are transferred alongside the
# root ones so `npm ci` can install the workspace dependencies and so a manifest
# change is visible to the remote fingerprint. The application and package
# sources are transferred too, so the checkout can build the tooling-only
# recognition-probe bundle (`npm run build:ocr-tooling`) that the diagnostic
# scenarios serve on a loopback port; the public production build never carries
# the probe. The root TypeScript configurations are transferred as well: the
# application configurations extend them, so the tooling build needs them in a
# checkout that has no earlier copy to fall back on.
MANIFESTS_LIST=$(collect_manifests)
MANIFESTS=$(printf '%s\n' "$MANIFESTS_LIST" | tr '\n' ' ')
# The root TypeScript configurations the application configs extend. They must
# exist in the CI checkout; a missing one is a broken checkout, not something to
# skip silently.
ROOT_TSCONFIGS="tsconfig.json tsconfig.node.json"
for _config in $ROOT_TSCONFIGS; do
  [ -f "$REPO_ROOT/$_config" ] || die "missing root TypeScript configuration: $_config"
done
if ! tar -czf - -C "$REPO_ROOT" scripts apps packages $MANIFESTS $ROOT_TSCONFIGS |
  remote "mkdir -p $(shell_quote "$REMOTE_DIR") && tar -xzf - -C $(shell_quote "$REMOTE_DIR")"; then
  die "failed to sync the repository checkout to $REMOTE_DIR on the server" 3
fi

# The server checkout has no Git metadata, so the source commit of the CI or
# calling checkout is transferred explicitly. The tooling build stamps the
# bundle with it through `VITE_APP_COMMIT`, so a diagnostic run can attribute
# its results to the exact sources it was launched from instead of `unknown`.
if SOURCE_COMMIT=$(resolve_source_commit); then
  if ! remote "printf '%s\\n' $(shell_quote "$SOURCE_COMMIT") > $(shell_quote "$REMOTE_DIR/.ocr-source-commit")"; then
    die "failed to record the source commit in $REMOTE_DIR on the server" 3
  fi
  verbose "source commit: $SOURCE_COMMIT"
else
  # The sources were just refreshed, but their commit cannot be identified, so
  # any marker left by a previous preparation no longer describes them. Drop it
  # instead of letting a stale identifier label the updated sources: without the
  # marker the diagnostic tooling build requires an explicit
  # OCR_TOOLING_APP_COMMIT instead of trusting a wrong version.
  if ! remote "rm -f $(shell_quote "$REMOTE_DIR/.ocr-source-commit")"; then
    die "failed to invalidate the source commit marker in $REMOTE_DIR on the server" 3
  fi
  log "warning: could not determine the source commit; the previous marker was invalidated and the diagnostic tooling build will require OCR_TOOLING_APP_COMMIT"
fi

# Ensure the scenario can run: Node.js and the npm dependencies must be present
# on the server. When `npm` is missing the checkout installs Node.js itself
# (`scripts/install-ocr-node-env.sh`), so preparing the server no longer
# requires a manual Node.js installation. The Playwright browser is installed
# together with its system libraries (`--with-deps`) as part of the checkout
# preparation, mirroring the documented preparation of the server checkout, so
# the browser can actually start when the scenario runs. Installing with
# `--with-deps` keeps the browser binary in the cache of the SSH user while the
# system packages are installed through the passwordless `sudo` of that user.
#
# Installation is gated on a marker file (`.deps-ready`) that carries a
# versioned fingerprint of the root manifests and every existing workspace
# manifest, and is written only after both `npm ci` and the browser install
# succeed. This is deliberate:
#   * a partial `node_modules` left behind by a failed `npm ci` never counts as
#     ready, because the marker is removed before the install and only written
#     on success, so the next run retries;
#   * a lockfile bump or a workspace manifest change invalidates the
#     fingerprint, so the dependencies are reinstalled instead of being
#     silently kept stale;
#   * a missing manifest or a failed fingerprint computation aborts the run
#     before the marker is written, so a broken checkout is never reported as
#     ready;
#   * a bump of `DEPS_FINGERPRINT_VERSION` invalidates a marker written by an
#     older script, so a server whose marker is still current re-runs the
#     install (and picks up the new command) instead of silently skipping it.
# `npm ci` removes and recreates `node_modules` itself, so no explicit cleanup
# runs first and a transient failure cannot delete a working tree before the
# install has even started.
msg_cd="$(shell_quote "$PROGRAM: cannot enter remote directory '$REMOTE_DIR' on the server")"
msg_node="$(shell_quote "$PROGRAM: failed to install Node.js or npm on the server")"
msg_deps="$(shell_quote "$PROGRAM: failed to install the Node.js dependencies, the Playwright browser or its system libraries in '$REMOTE_DIR'")"
msg_fp="$(shell_quote "$PROGRAM: failed to compute the dependency fingerprint in '$REMOTE_DIR' (an expected manifest is missing or unreadable)")"
install_node="sh $(shell_quote "scripts/install-ocr-node-env.sh")"
deps_cmd="cd $(shell_quote "$REMOTE_DIR") || { echo $msg_cd >&2; exit 3; }; $install_node || { echo $msg_node >&2; exit 3; }; fp_sums=\$(cksum $MANIFESTS) || { echo $msg_fp >&2; exit 3; }; fp=\"v$DEPS_FINGERPRINT_VERSION \$(printf '%s' \"\$fp_sums\" | tr '\\n' ' ')\"; if [ ! -f .deps-ready ] || [ \"\$(cat .deps-ready 2>/dev/null)\" != \"\$fp\" ]; then rm -f .deps-ready; npm ci && npx playwright-core install --with-deps chromium || { echo $msg_deps >&2; exit 3; }; printf '%s\\n' \"\$fp\" > .deps-ready; fi"
if ! remote "$deps_cmd"; then
  die "failed to prepare the Node.js dependencies in $REMOTE_DIR on the server" 3
fi

log "OCR regression checkout is ready at $REMOTE_DIR"
