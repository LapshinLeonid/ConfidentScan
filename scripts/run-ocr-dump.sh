#!/bin/sh
#
# Launcher for the OCR recognition-result dump scenario.
#
# This is the single entry point that resolves and validates the configuration
# of the dump scenario and then hands control over to the Node runner under
# `scripts/ocr-dump/`. The runner drives the deployed production build through
# the same real user interface as the regression scenario and writes the
# recognised value of every target field for every document into a per-engine
# recognition-report file inside the run directory. It also collects the
# diagnostic report of every engine through the real diagnostics control and
# stores it next to the recognition report. The run directory is meant to be
# published as a workflow artifact, so the recognised values are never printed
# to stdout and never land in the CI log.
#
# The runner exercises every configured OCR engine, selecting each one through
# the real engine selector. The engine list defaults to Tesseract and
# PaddleOCR, so the dump compares the raw recognition output of both engines out
# of the box; a single engine keeps the original single-engine behaviour.
#
# Unlike the regression scenario, which deliberately hides recognised medical
# values, this scenario publishes them: the dump exists precisely for OCR
# quality analysis, so no additional access restriction applies to the artifact
# it produces. The scenario is independent of `scripts/run-ocr-regression.sh`
# and never runs as part of a regression run.
#
# Configuration precedence, highest first:
#   1. command-line option (`--data-dir`, `--app-url`,
#      `--processing-timeout-ms`, `--engine-init-timeout-ms`, `--engines`);
#   2. environment variable (`OCR_DUMP_DATA_DIR`, `OCR_DUMP_REPORT_DIR`,
#      `OCR_DUMP_APP_URL`, `OCR_DUMP_PROCESSING_TIMEOUT_MS`,
#      `OCR_DUMP_ENGINE_INIT_TIMEOUT_MS`, `OCR_DUMP_ENGINES`);
#   3. built-in default (see `--help`).
#
# The application URL has no default and must be provided by the caller: it is
# never hardcoded, so the same script works against any deployment.
#
# Exit codes:
#   0  every document was processed and its values and diagnostics were written
#      to the run directory;
#   1  a document failed processing or the produced workbook did not match the
#      export contract;
#   2  invalid configuration or invalid input set;
#   3  the application is unreachable, the browser failed to start or another
#      infrastructure error occurred.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)

# Shared helper that prepares the OCR tooling bundle once per diagnostic run.
# shellcheck source=scripts/ocr-tooling-build.sh
. "$SCRIPT_DIR/ocr-tooling-build.sh"

DEFAULT_DATA_DIR=/opt/medical-ocr/test-data/ocr-regression
DEFAULT_REPORT_DIR=/opt/medical-ocr/test-results/ocr-dump
DEFAULT_PROCESSING_TIMEOUT_MS=300000
DEFAULT_ENGINE_INIT_TIMEOUT_MS=300000
DEFAULT_ENGINES=tesseract,paddleocr
DEFAULT_RUNNER="$SCRIPT_DIR/ocr-dump/run.mjs"

PROGRAM=$(basename -- "$0")

usage() {
  cat <<EOF
Usage: $PROGRAM [OPTIONS]

Run the OCR recognition-result dump against a deployed production build and
write the recognised values and the diagnostic reports into the run directory
so they can be published as workflow artifacts.

Options:
  --data-dir DIR   Test set directory (images/ and expected.xlsx).
                   Overrides OCR_DUMP_DATA_DIR.
  --app-url URL    Base URL of the deployed application.
                   Overrides OCR_DUMP_APP_URL. Required.
  --processing-timeout-ms MS
                   Timeout of the recognition run in milliseconds.
                   Overrides OCR_DUMP_PROCESSING_TIMEOUT_MS.
                   Default: $DEFAULT_PROCESSING_TIMEOUT_MS.
  --engine-init-timeout-ms MS
                   Timeout of the engine initialization wait in milliseconds.
                   Overrides OCR_DUMP_ENGINE_INIT_TIMEOUT_MS.
                   Default: $DEFAULT_ENGINE_INIT_TIMEOUT_MS.
  --engines LIST   Comma-separated OCR engine identifiers to dump.
                   Overrides OCR_DUMP_ENGINES.
                   Default: $DEFAULT_ENGINES.
  --verbose        Print the resolved configuration.
  -h, --help       Show this help and exit.

Environment:
  OCR_DUMP_DATA_DIR    Test set directory.
                       Default: $DEFAULT_DATA_DIR
  OCR_DUMP_REPORT_DIR  Directory for the downloaded workbook.
                       Default: $DEFAULT_REPORT_DIR
  OCR_DUMP_APP_URL     Base URL of the deployed application (required).
  OCR_DUMP_TIMEOUT_MS  Timeout of the browser stage in milliseconds.
                       Default: 60000.
  OCR_DUMP_PROCESSING_TIMEOUT_MS
                       Timeout of the recognition run in milliseconds.
                       Default: $DEFAULT_PROCESSING_TIMEOUT_MS.
  OCR_DUMP_ENGINE_INIT_TIMEOUT_MS
                       Timeout of the engine initialization wait in
                       milliseconds.
                       Default: $DEFAULT_ENGINE_INIT_TIMEOUT_MS.
  OCR_DUMP_ENGINES     Comma-separated OCR engine identifiers to dump, each
                       selected through the real engine selector. One engine
                       keeps the single-engine behaviour; two or more write
                       the values of every engine under a per-engine heading
                       into its own recognition report.
                       Default: $DEFAULT_ENGINES.

Precedence: command-line option > environment variable > default.

Exit codes: 0 success, 1 processing failure or invalid recognition output,
2 invalid configuration, 3 infrastructure error.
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

# Canonicalize a path: expand symlinks in existing components and lexically
# resolve `.`/`..`. `realpath -m`/`readlink -m` do not require the path to exist;
# when neither utility is available only lexical normalization is performed.
canonicalize_path() {
  if command -v realpath >/dev/null 2>&1; then
    realpath -m -- "$1" 2>/dev/null && return 0
  fi
  if command -v readlink >/dev/null 2>&1; then
    readlink -m -- "$1" 2>/dev/null && return 0
  fi
  printf '%s\n' "$1"
}

# Refuse to run when a directory that carries medical data (the test set or the
# downloaded workbook with extracted fields) lives under an internet-reachable
# path — a web root, the Nginx configuration or its ACME webroot — or inside the
# built bundle. The comparison uses the canonical path, so `..` components and
# symlinks cannot bypass it.
reject_web_accessible_path() {
  local path="$1" label="$2" resolved forbidden
  resolved="$(canonicalize_path "$path")"
  for forbidden in /var/www /usr/share/nginx /etc/nginx; do
    case "$resolved" in
      "$forbidden" | "$forbidden"/*)
        die "$label must not live inside a web-accessible path '$forbidden': '$path'"
        ;;
    esac
  done
  case "$resolved" in
    */dist | */dist/* | */public | */public/*)
      die "$label must not live inside 'dist'/'public': '$path'"
      ;;
  esac
}

VERBOSE=0
DATA_DIR_OPT=
APP_URL_OPT=
PROCESSING_TIMEOUT_MS_OPT=
ENGINE_INIT_TIMEOUT_MS_OPT=
ENGINES_OPT=

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h | --help)
      usage
      exit 0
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

# Resolve the effective configuration: an explicit option wins over the
# environment variable, which in turn wins over the built-in default.
DATA_DIR=${DATA_DIR_OPT:-${OCR_DUMP_DATA_DIR:-$DEFAULT_DATA_DIR}}
REPORT_DIR=${OCR_DUMP_REPORT_DIR:-$DEFAULT_REPORT_DIR}
APP_URL=${APP_URL_OPT:-${OCR_DUMP_APP_URL:-}}
PROCESSING_TIMEOUT_MS=${PROCESSING_TIMEOUT_MS_OPT:-${OCR_DUMP_PROCESSING_TIMEOUT_MS:-$DEFAULT_PROCESSING_TIMEOUT_MS}}
ENGINE_INIT_TIMEOUT_MS=${ENGINE_INIT_TIMEOUT_MS_OPT:-${OCR_DUMP_ENGINE_INIT_TIMEOUT_MS:-$DEFAULT_ENGINE_INIT_TIMEOUT_MS}}
ENGINES=${ENGINES_OPT:-${OCR_DUMP_ENGINES:-$DEFAULT_ENGINES}}

# The engine list must name at least one engine; the identifiers themselves are
# validated by the runner, which also reports an engine the deployment does not
# offer as explicitly unavailable instead of silently skipping it.
[ -n "$ENGINES" ] || die "engine list is empty: pass --engines or set OCR_DUMP_ENGINES"

# The processing timeout must be a positive integer number of milliseconds.
case "$PROCESSING_TIMEOUT_MS" in
  '' | *[!0-9]*) die "processing timeout must be a positive integer number of milliseconds: '$PROCESSING_TIMEOUT_MS'" ;;
esac
[ "$PROCESSING_TIMEOUT_MS" -gt 0 ] ||
  die "processing timeout must be a positive integer number of milliseconds: '$PROCESSING_TIMEOUT_MS'"

# The engine initialization timeout must be a positive integer number of
# milliseconds. Loading an engine is a cold, heavy operation, so it is bounded
# separately from the navigation timeout.
case "$ENGINE_INIT_TIMEOUT_MS" in
  '' | *[!0-9]*) die "engine initialization timeout must be a positive integer number of milliseconds: '$ENGINE_INIT_TIMEOUT_MS'" ;;
esac
[ "$ENGINE_INIT_TIMEOUT_MS" -gt 0 ] ||
  die "engine initialization timeout must be a positive integer number of milliseconds: '$ENGINE_INIT_TIMEOUT_MS'"

# The application URL is mandatory and must be supplied by the caller.
[ -n "$APP_URL" ] ||
  die "application URL is required: pass --app-url or set OCR_DUMP_APP_URL"
case "$APP_URL" in
  http://* | https://*) ;;
  *) die "invalid application URL: expected an http:// or https:// URL" ;;
esac

# The test set must be an existing absolute directory; a relative or missing
# path is a configuration error, not an infrastructure one.
case "$DATA_DIR" in
  /*) ;;
  *) die "test data directory must be an absolute path: '$DATA_DIR'" ;;
esac
[ -d "$DATA_DIR" ] || die "test data directory not found: '$DATA_DIR'"

# Test data carries medical documents and the report directory receives the
# downloaded workbook with extracted fields. Refuse to run when either lives
# under an internet-reachable path — a web root, the Nginx configuration or its
# ACME webroot — or inside the built bundle, so a misconfiguration cannot expose
# it over HTTP.
reject_web_accessible_path "$DATA_DIR" "test data directory"

# The report directory is created on demand and must be writable.
case "$REPORT_DIR" in
  /*) ;;
  *) die "report directory must be an absolute path: '$REPORT_DIR'" ;;
esac
reject_web_accessible_path "$REPORT_DIR" "report directory"
if [ ! -d "$REPORT_DIR" ]; then
  mkdir -p "$REPORT_DIR" 2>/dev/null ||
    die "cannot create report directory: '$REPORT_DIR'"
fi
[ -w "$REPORT_DIR" ] || die "report directory is not writable: '$REPORT_DIR'"

verbose "data dir:   $DATA_DIR"
verbose "report dir: $REPORT_DIR"
verbose "app url:    $APP_URL"
verbose "processing timeout: $PROCESSING_TIMEOUT_MS ms"
verbose "engine init timeout: $ENGINE_INIT_TIMEOUT_MS ms"
verbose "engines:    $ENGINES"
log "starting OCR result dump (data dir: $DATA_DIR, report dir: $REPORT_DIR)"

# Hand the resolved configuration to the runner. `OCR_DUMP_RUNNER` is an
# internal override used by the tests; it is not part of the public interface.
RUNNER=${OCR_DUMP_RUNNER:-$DEFAULT_RUNNER}
[ -f "$RUNNER" ] || die "OCR dump runner not found: '$RUNNER'" 3
command -v node >/dev/null 2>&1 ||
  die "node is required to run the OCR dump scenario" 3

# The dump always exercises engines through the recognition-probe page, which is
# a tooling-only entry point and is not part of the public production build. It
# is built into a dedicated directory and served on a loopback port by the
# runner, so the probe is never published by the production web server. The
# bundle is rebuilt from the current checkout once per run, so a stale bundle
# left by a previous checkout is never reused; an explicitly supplied external
# bundle is only accepted when it proves it was built from the same sources.
ensure_ocr_tooling_bundle "${OCR_DUMP_TOOLING_DIR:-}"
PROBE_DIR=$OCR_TOOLING_BUNDLE_DIR

export OCR_DUMP_DATA_DIR="$DATA_DIR"
export OCR_DUMP_REPORT_DIR="$REPORT_DIR"
export OCR_DUMP_APP_URL="$APP_URL"
export OCR_DUMP_PROCESSING_TIMEOUT_MS="$PROCESSING_TIMEOUT_MS"
export OCR_DUMP_ENGINE_INIT_TIMEOUT_MS="$ENGINE_INIT_TIMEOUT_MS"
export OCR_DUMP_ENGINES="$ENGINES"
export OCR_DUMP_PROBE_DIR="$PROBE_DIR"

verbose "running runner: $RUNNER"
exec node "$RUNNER"
