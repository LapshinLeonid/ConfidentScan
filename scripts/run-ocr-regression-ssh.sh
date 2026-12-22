#!/bin/sh
#
# CI-side SSH launcher for the OCR regression scenario.
#
# Connects to the VDS over SSH, runs `scripts/run-ocr-regression.sh` inside the
# repository checkout on the server and returns the exit code of that remote
# script to the caller unchanged. A successful SSH connection is never treated
# as a successful regression run: success is decided exclusively by the exit
# code of the remote script, exactly as on a local run.
#
# The remote launcher only ever exits with `0`/`1`/`2`/`3`. OpenSSH reserves
# exit status `255` for its own transport and authentication failures, which
# the remote script never emits, so `255` is normalised to `3` (an
# infrastructure error). Every other code is passed through without loss, so a
# failure can never be masked as success anywhere in the chain.
#
# Configuration is forwarded to the remote script through environment
# assignments that prefix the remote command. Values are single-quoted for the
# remote shell, so spaces and shell metacharacters cannot break out of the
# command. The private key is written to a temporary file with mode 600 and is
# never printed.
#
# The remote directory is created idempotently (`mkdir -p`) inside the remote
# command before it is entered, so a checkout path that does not exist yet is
# prepared by the launcher itself instead of relying on provisioning. Creating
# or entering the directory, or a missing remote script, is reported as an
# infrastructure error (`3`).
#
# Every infrastructure failure inside the remote command prints a precise,
# non-medical diagnostic to the remote stderr before it exits with code `3`.
# That stream is forwarded by SSH into the CI log, so a missing checkout can
# never again collapse into a bare exit code with no output — the caller always
# learns why the run did not start. The message never contains medical values,
# only the configured paths.
#
# Configuration precedence, highest first:
#   1. command-line option (`--app-url`, `--data-dir`,
#      `--processing-timeout-ms`, `--engine-init-timeout-ms`, `--remote-dir`,
#      `--ssh-port`);
#   2. environment variable (`OCR_REGRESSION_APP_URL`,
#      `OCR_REGRESSION_DATA_DIR`, `OCR_REGRESSION_PROCESSING_TIMEOUT_MS`,
#      `OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS`, `OCR_REGRESSION_REMOTE_DIR`,
#      `SSH_PORT`, plus the pass-through variables listed below);
#   3. built-in default (see `--help`).
#
# The application URL has no default and must be provided by the caller, either
# here or in the environment of the remote script; it is never hardcoded.
#
# Exit codes:
#   0  all documents and fields matched;
#   1  regression mismatches or a document processing error;
#   2  invalid configuration or invalid input set;
#   3  the application is unreachable, the browser failed to start, another
#      infrastructure error occurred or the SSH transport itself failed.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

DEFAULT_SSH_PORT=22
DEFAULT_REMOTE_DIR=/opt/medical-ocr/app
REMOTE_SCRIPT=scripts/run-ocr-regression.sh

PROGRAM=$(basename -- "$0")

# Environment variables that configure the remote scenario and are forwarded
# verbatim when they are set locally. The list is fixed so an unexpected
# variable can never leak into the remote command line.
FORWARD_VARS="OCR_REGRESSION_DATA_DIR OCR_REGRESSION_REPORT_DIR OCR_REGRESSION_APP_URL OCR_REGRESSION_TIMEOUT_MS OCR_REGRESSION_PROCESSING_TIMEOUT_MS OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS OCR_REGRESSION_APP_VERSION OCR_REGRESSION_ENGINES OCR_REGRESSION_PREPROCESSING_MODES OCR_REGRESSION_DETAILED_REPORT OCR_REGRESSION_DIAGNOSTICS OCR_REGRESSION_PROTECTED_REPORT_DIR"

usage() {
  cat <<EOF
Usage: $PROGRAM [OPTIONS]

Run the OCR regression scenario on the VDS over SSH and return the exit code of
the remote launcher.

Options:
  --app-url URL    Base URL of the deployed application. Forwarded to the
                   remote script. Overrides OCR_REGRESSION_APP_URL.
  --data-dir DIR   Test set directory on the server (images/ and expected.xlsx).
                   Overrides OCR_REGRESSION_DATA_DIR.
  --processing-timeout-ms MS
                   Timeout of the recognition run in milliseconds.
                   Overrides OCR_REGRESSION_PROCESSING_TIMEOUT_MS.
  --engine-init-timeout-ms MS
                   Timeout of the engine initialization wait in milliseconds.
                   Overrides OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS.
  --engines LIST   Comma-separated OCR engine identifiers to compare.
                   Forwarded to the remote script. Overrides
                   OCR_REGRESSION_ENGINES.
  --remote-dir DIR Directory of the repository checkout on the server.
                   Overrides OCR_REGRESSION_REMOTE_DIR.
                   Created idempotently with `mkdir -p` on the server before
                   it is entered, so it may be absent.
                   Default: $DEFAULT_REMOTE_DIR.
  --ssh-port PORT  SSH port of the server. Overrides SSH_PORT.
                   Default: $DEFAULT_SSH_PORT.
  --verbose        Print the resolved connection configuration. Never prints
                   the private key or medical data.
  -h, --help       Show this help and exit.

Environment (connection):
  SSH_HOST         Server host name or address (required).
  SSH_USER         SSH user on the server (required).
  SSH_PRIVATE_KEY  Private key used to authenticate (required).
  SSH_PORT         SSH port. Default: $DEFAULT_SSH_PORT.
  OCR_REGRESSION_REMOTE_DIR
                   Repository checkout on the server.
                   Created idempotently with `mkdir -p` before it is entered.
                   Default: $DEFAULT_REMOTE_DIR.

Environment (forwarded to the remote scenario when set):
  OCR_REGRESSION_DATA_DIR, OCR_REGRESSION_REPORT_DIR,
  OCR_REGRESSION_APP_URL, OCR_REGRESSION_TIMEOUT_MS,
  OCR_REGRESSION_PROCESSING_TIMEOUT_MS, OCR_REGRESSION_APP_VERSION,
  OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS, OCR_REGRESSION_ENGINES,
  OCR_REGRESSION_PREPROCESSING_MODES,
  OCR_REGRESSION_DETAILED_REPORT,
  OCR_REGRESSION_DIAGNOSTICS, OCR_REGRESSION_PROTECTED_REPORT_DIR.

Precedence: command-line option > environment variable > default.

Exit codes: 0 success, 1 regression mismatch, 2 invalid configuration,
3 infrastructure error (including an SSH transport failure).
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

# Quote a value for the remote POSIX shell.
#
# The value is wrapped in single quotes and every embedded single quote is
# replaced by the `'\''` sequence, which closes the quotes, emits an escaped
# quote and reopens them. The result is always a single shell word whose
# expansion is byte-for-byte identical to the input, so spaces, semicolons,
# dollar signs and backslashes cannot break out of the command.
shell_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

VERBOSE=0
APP_URL_OPT=
DATA_DIR_OPT=
PROCESSING_TIMEOUT_MS_OPT=
ENGINE_INIT_TIMEOUT_MS_OPT=
ENGINES_OPT=
REMOTE_DIR_OPT=
SSH_PORT_OPT=

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
      ;;
    --app-url)
      [ "$#" -ge 2 ] || die "option --app-url requires a value"
      [ -n "$2" ] || die "option --app-url requires a non-empty value"
      APP_URL_OPT=$2
      shift 2
      ;;
    --app-url=*)
      APP_URL_OPT=${1#*=}
      [ -n "$APP_URL_OPT" ] || die "option --app-url requires a non-empty value"
      shift
      ;;
    --data-dir)
      [ "$#" -ge 2 ] || die "option --data-dir requires a value"
      [ -n "$2" ] || die "option --data-dir requires a non-empty value"
      DATA_DIR_OPT=$2
      shift 2
      ;;
    --data-dir=*)
      DATA_DIR_OPT=${1#*=}
      [ -n "$DATA_DIR_OPT" ] || die "option --data-dir requires a non-empty value"
      shift
      ;;
    --processing-timeout-ms)
      [ "$#" -ge 2 ] || die "option --processing-timeout-ms requires a value"
      [ -n "$2" ] || die "option --processing-timeout-ms requires a non-empty value"
      PROCESSING_TIMEOUT_MS_OPT=$2
      shift 2
      ;;
    --processing-timeout-ms=*)
      PROCESSING_TIMEOUT_MS_OPT=${1#*=}
      [ -n "$PROCESSING_TIMEOUT_MS_OPT" ] ||
        die "option --processing-timeout-ms requires a non-empty value"
      shift
      ;;
    --engine-init-timeout-ms)
      [ "$#" -ge 2 ] || die "option --engine-init-timeout-ms requires a value"
      [ -n "$2" ] || die "option --engine-init-timeout-ms requires a non-empty value"
      ENGINE_INIT_TIMEOUT_MS_OPT=$2
      shift 2
      ;;
    --engine-init-timeout-ms=*)
      ENGINE_INIT_TIMEOUT_MS_OPT=${1#*=}
      [ -n "$ENGINE_INIT_TIMEOUT_MS_OPT" ] ||
        die "option --engine-init-timeout-ms requires a non-empty value"
      shift
      ;;
    --engines)
      [ "$#" -ge 2 ] || die "option --engines requires a value"
      [ -n "$2" ] || die "option --engines requires a non-empty value"
      ENGINES_OPT=$2
      shift 2
      ;;
    --engines=*)
      ENGINES_OPT=${1#*=}
      [ -n "$ENGINES_OPT" ] || die "option --engines requires a non-empty value"
      shift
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

# The command-line options override the pass-through environment so that an
# explicit flag always wins, matching the precedence of the local launcher.
if [ -n "$APP_URL_OPT" ]; then
  OCR_REGRESSION_APP_URL=$APP_URL_OPT
fi
if [ -n "$DATA_DIR_OPT" ]; then
  OCR_REGRESSION_DATA_DIR=$DATA_DIR_OPT
fi
if [ -n "$PROCESSING_TIMEOUT_MS_OPT" ]; then
  OCR_REGRESSION_PROCESSING_TIMEOUT_MS=$PROCESSING_TIMEOUT_MS_OPT
fi
if [ -n "$ENGINE_INIT_TIMEOUT_MS_OPT" ]; then
  OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS=$ENGINE_INIT_TIMEOUT_MS_OPT
fi
if [ -n "$ENGINES_OPT" ]; then
  OCR_REGRESSION_ENGINES=$ENGINES_OPT
fi

# Build the environment assignments that prefix the remote command. Only the
# allow-listed variables that are actually set are forwarded, and every value
# is quoted for the remote shell.
REMOTE_ENV=
for name in $FORWARD_VARS; do
  eval "value=\${$name:-}"
  [ -n "$value" ] || continue
  REMOTE_ENV="$REMOTE_ENV $name=$(shell_quote "$value")"
done

# The checkout directory is created idempotently before it is entered, so an
# absent `--remote-dir` is prepared by the launcher rather than by provisioning.
# Creating or entering the directory, or a missing remote script, is an
# infrastructure problem, so the remote shell reports it as `3` instead of
# letting a failed `cd` collapse into a generic `1` that could be read as a
# regression mismatch. Each failure prints a precise diagnostic to stderr first
# (SSH forwards it into the CI log), so the run never fails silently.
MSG_MKDIR="$PROGRAM: cannot create remote directory '$REMOTE_DIR' on the server"
MSG_CD="$PROGRAM: cannot enter remote directory '$REMOTE_DIR' on the server"
MSG_SCRIPT="$PROGRAM: remote script '$REMOTE_SCRIPT' not found in '$REMOTE_DIR' on the server; the repository checkout is missing or incomplete"
REMOTE_CMD="mkdir -p $(shell_quote "$REMOTE_DIR") || { echo $(shell_quote "$MSG_MKDIR") >&2; exit 3; }; cd $(shell_quote "$REMOTE_DIR") || { echo $(shell_quote "$MSG_CD") >&2; exit 3; }; [ -f $(shell_quote "$REMOTE_SCRIPT") ] || { echo $(shell_quote "$MSG_SCRIPT") >&2; exit 3; }; $REMOTE_ENV sh $(shell_quote "$REMOTE_SCRIPT")"

verbose "ssh host:   $SSH_USER@$SSH_HOST:$SSH_PORT"
verbose "remote dir: $REMOTE_DIR"
verbose "remote script: $REMOTE_SCRIPT"
if [ -n "$REMOTE_ENV" ]; then
  verbose "forwarded variables:$(printf '%s' "$REMOTE_ENV" | sed 's/=[^ ]*/=<set>/g')"
fi
log "running OCR regression on $SSH_HOST over SSH"

KEY_FILE="$(mktemp)"
trap 'rm -f "$KEY_FILE"' EXIT
printf '%s\n' "$SSH_PRIVATE_KEY" > "$KEY_FILE"
chmod 600 "$KEY_FILE"

SSH_OPTS="-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=15"

# The remote script owns the result: `ssh` returns the exit code of the remote
# command, so a non-zero code is never swallowed. `set -e` is disabled around
# the call so the code can be inspected and normalised before it is returned.
set +e
ssh $SSH_OPTS -i "$KEY_FILE" -p "$SSH_PORT" "$SSH_USER@$SSH_HOST" "$REMOTE_CMD"
STATUS=$?
set -e

# OpenSSH uses 255 for its own transport and authentication failures; the
# remote script never returns it. Normalise it to the infrastructure code so a
# connection failure is never mistaken for a regression mismatch.
if [ "$STATUS" -eq 255 ]; then
  die "SSH connection to $SSH_HOST failed; the remote script did not run" 3
fi

exit "$STATUS"
