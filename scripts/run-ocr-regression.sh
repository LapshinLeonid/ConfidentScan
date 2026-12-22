#!/bin/sh
#
# Launcher for the OCR regression scenario.
#
# This is the single entry point that resolves and validates the configuration
# of the OCR regression scenario and then hands control over to the Node
# runner under `scripts/ocr-regression/`. The runner validates the input set and
# drives the deployed production build through Playwright, waiting for the
# whole batch to be processed, downloading the produced workbook into a
# run-specific report directory and validating it; the field comparison is a
# later stage. This script only owns the command-line interface, the
# environment variables and the pre-flight checks.
#
# Configuration precedence, highest first:
#   1. command-line option (`--data-dir`, `--app-url`,
#      `--processing-timeout-ms`, `--engine-init-timeout-ms`, `--engines`,
#      `--protected-report-dir`);
#   2. environment variable (`OCR_REGRESSION_DATA_DIR`,
#      `OCR_REGRESSION_REPORT_DIR`, `OCR_REGRESSION_APP_URL`,
#      `OCR_REGRESSION_PROCESSING_TIMEOUT_MS`,
#      `OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS`, `OCR_REGRESSION_ENGINES`,
#      `OCR_REGRESSION_PROTECTED_REPORT_DIR`);
#   3. built-in default (see `--help`).
#
# The engine list selects the scenario: one engine runs the original single
# engine regression, two or more engines run the comparative scenario and write
# a comparative report. The default compares Tesseract and PaddleOCR.
#
# The application URL has no default and must be provided by the caller: it is
# never hardcoded, so the same script works against any deployment.
#
# Exit codes:
#   0  all documents and fields matched;
#   1  regression mismatches or a document processing error;
#   2  invalid configuration or invalid input set;
#   3  the application is unreachable, the browser failed to start or another
#      infrastructure error occurred.
#
# `--verbose` only adds diagnostics about the resolved configuration. It never
# prints medical values; detailed field values are only ever written to the
# protected local report and only when `--detailed-report` is passed together
# with a protected report directory.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)

# Shared helper that prepares the OCR tooling bundle once per diagnostic run.
# shellcheck source=scripts/ocr-tooling-build.sh
. "$SCRIPT_DIR/ocr-tooling-build.sh"

DEFAULT_DATA_DIR=/opt/medical-ocr/test-data/ocr-regression
DEFAULT_REPORT_DIR=/opt/medical-ocr/test-results/ocr-regression
DEFAULT_PROCESSING_TIMEOUT_MS=300000
DEFAULT_ENGINE_INIT_TIMEOUT_MS=300000
DEFAULT_ENGINES=paddleocr
DEFAULT_RUNNER="$SCRIPT_DIR/ocr-regression/run.mjs"

PROGRAM=$(basename -- "$0")

usage() {
  cat <<EOF
Usage: $PROGRAM [OPTIONS]

Run the OCR regression scenario against a deployed production build.

Options:
  --data-dir DIR   Test set directory (images/ and expected.xlsx).
                   Overrides OCR_REGRESSION_DATA_DIR.
  --app-url URL    Base URL of the deployed application.
                   Overrides OCR_REGRESSION_APP_URL. Required.
  --processing-timeout-ms MS
                   Timeout of the recognition run in milliseconds.
                   Overrides OCR_REGRESSION_PROCESSING_TIMEOUT_MS.
                   Default: $DEFAULT_PROCESSING_TIMEOUT_MS.
  --engine-init-timeout-ms MS
                   Timeout of the engine initialization wait in milliseconds.
                   Loading an OCR engine is a cold, heavy operation, so this is
                   larger than the browser-stage timeout.
                   Overrides OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS.
                   Default: $DEFAULT_ENGINE_INIT_TIMEOUT_MS.
  --engines LIST   Comma-separated OCR engine identifiers to run.
                   Overrides OCR_REGRESSION_ENGINES. The fixed product policy
                   (paddleocr with preprocessing) is the default; another
                   engine or several engines select the research scenario.
                   Default: $DEFAULT_ENGINES.
  --diagnostics    Collect the raw-OCR diagnostic report of each engine into
                   the protected directory and record aggregate text,
                   coordinate and reading-order metrics. Requires a protected
                   report directory. Overrides OCR_REGRESSION_DIAGNOSTICS.
  --detailed-report
                   Write a detailed local report with the expected and actual
                   values of every mismatch. Requires a protected report
                   directory; the values are never printed to stdout.
  --protected-report-dir DIR
                   Directory for the detailed local report and the raw-OCR
                   diagnostics. Only used together with --detailed-report or
                   --diagnostics. Overrides
                   OCR_REGRESSION_PROTECTED_REPORT_DIR.
  --verbose        Print the resolved configuration (never medical data).
  -h, --help       Show this help and exit.

Environment:
  OCR_REGRESSION_DATA_DIR    Test set directory.
                             Default: $DEFAULT_DATA_DIR
  OCR_REGRESSION_REPORT_DIR  Directory for reports and artifacts.
                             Default: $DEFAULT_REPORT_DIR
  OCR_REGRESSION_APP_URL     Base URL of the deployed application (required).
  OCR_REGRESSION_TIMEOUT_MS  Timeout of the browser stage in milliseconds.
                             Default: 60000.
  OCR_REGRESSION_PROCESSING_TIMEOUT_MS
                             Timeout of the recognition run in milliseconds.
                             Default: $DEFAULT_PROCESSING_TIMEOUT_MS.
  OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS
                             Timeout of the engine initialization wait in
                             milliseconds.
                             Default: $DEFAULT_ENGINE_INIT_TIMEOUT_MS.
  OCR_REGRESSION_ENGINES     Comma-separated OCR engine identifiers to run.
                             The fixed product policy (paddleocr) is the default;
                             another engine or several engines run the research
                             scenario through the recognition-probe page.
                             Default: $DEFAULT_ENGINES
  OCR_REGRESSION_PREPROCESSING_MODES
                             Comma-separated preprocessing modes (on/off) to
                             compare. Several modes run each engine under every
                             mode. Default: on.
  OCR_REGRESSION_DIAGNOSTICS Collect raw-OCR diagnostics (1/true) into the
                             protected directory and record aggregate metrics.
                             Default: 0.
  OCR_REGRESSION_PROTECTED_REPORT_DIR
                             Directory for the detailed local report and the
                             diagnostics, used only together with
                             --detailed-report or --diagnostics.
  OCR_REGRESSION_APP_VERSION Optional build version or identifier of the
                             deployed application, recorded in the JSON report.

Precedence: command-line option > environment variable > default.

Exit codes: 0 success, 1 regression mismatch, 2 invalid configuration,
3 infrastructure error.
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
DETAILED_REPORT_OPT=
DIAGNOSTICS_OPT=
DATA_DIR_OPT=
APP_URL_OPT=
PROCESSING_TIMEOUT_MS_OPT=
ENGINE_INIT_TIMEOUT_MS_OPT=
ENGINES_OPT=
PROTECTED_REPORT_DIR_OPT=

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
    --detailed-report)
      DETAILED_REPORT_OPT=1
      shift
      ;;
    --diagnostics)
      DIAGNOSTICS_OPT=1
      shift
      ;;
    --protected-report-dir)
      [ "$#" -ge 2 ] || die "option --protected-report-dir requires a value"
      [ -n "$2" ] || die "option --protected-report-dir requires a non-empty value"
      PROTECTED_REPORT_DIR_OPT=$2
      shift 2
      ;;
    --protected-report-dir=*)
      PROTECTED_REPORT_DIR_OPT=${1#*=}
      [ -n "$PROTECTED_REPORT_DIR_OPT" ] ||
        die "option --protected-report-dir requires a non-empty value"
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
DATA_DIR=${DATA_DIR_OPT:-${OCR_REGRESSION_DATA_DIR:-$DEFAULT_DATA_DIR}}
REPORT_DIR=${OCR_REGRESSION_REPORT_DIR:-$DEFAULT_REPORT_DIR}
APP_URL=${APP_URL_OPT:-${OCR_REGRESSION_APP_URL:-}}
PROCESSING_TIMEOUT_MS=${PROCESSING_TIMEOUT_MS_OPT:-${OCR_REGRESSION_PROCESSING_TIMEOUT_MS:-$DEFAULT_PROCESSING_TIMEOUT_MS}}
ENGINE_INIT_TIMEOUT_MS=${ENGINE_INIT_TIMEOUT_MS_OPT:-${OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS:-$DEFAULT_ENGINE_INIT_TIMEOUT_MS}}
ENGINES=${ENGINES_OPT:-${OCR_REGRESSION_ENGINES:-$DEFAULT_ENGINES}}
PROTECTED_REPORT_DIR=${PROTECTED_REPORT_DIR_OPT:-${OCR_REGRESSION_PROTECTED_REPORT_DIR:-}}

# The detailed local report is opt-in: the explicit `--detailed-report` flag
# wins, otherwise the environment variable may enable it, and anything else
# keeps it disabled so that `--verbose` alone can never publish medical values.
DETAILED_REPORT=${DETAILED_REPORT_OPT:-${OCR_REGRESSION_DETAILED_REPORT:-0}}
case "$DETAILED_REPORT" in
  1 | true) DETAILED_REPORT=1 ;;
  *) DETAILED_REPORT=0 ;;
esac

# Raw-OCR diagnostics are likewise opt-in and carry medical text, so they are
# only ever collected into the protected directory.
DIAGNOSTICS=${DIAGNOSTICS_OPT:-${OCR_REGRESSION_DIAGNOSTICS:-0}}
case "$DIAGNOSTICS" in
  1 | true) DIAGNOSTICS=1 ;;
  *) DIAGNOSTICS=0 ;;
esac

# The engine list must name at least one engine; the identifiers themselves are
# validated by the runner.
[ -n "$ENGINES" ] || die "engine list is empty: pass --engines or set OCR_REGRESSION_ENGINES"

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
  die "application URL is required: pass --app-url or set OCR_REGRESSION_APP_URL"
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
# it over HTTP. The `testdata` provisioning step prepares `/opt/medical-ocr`
# with restricted permissions.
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

# The detailed local report carries medical values, so it is opt-in and must be
# written into a dedicated protected directory that the caller names explicitly.
if [ "$DETAILED_REPORT" -eq 1 ]; then
  [ -n "$PROTECTED_REPORT_DIR" ] ||
    die "--detailed-report requires a protected report directory: pass --protected-report-dir or set OCR_REGRESSION_PROTECTED_REPORT_DIR"
fi
if [ "$DIAGNOSTICS" -eq 1 ]; then
  [ -n "$PROTECTED_REPORT_DIR" ] ||
    die "--diagnostics requires a protected report directory: pass --protected-report-dir or set OCR_REGRESSION_PROTECTED_REPORT_DIR"
fi
if [ -n "$PROTECTED_REPORT_DIR" ]; then
  case "$PROTECTED_REPORT_DIR" in
    /*) ;;
    *) die "protected report directory must be an absolute path: '$PROTECTED_REPORT_DIR'" ;;
  esac
  reject_web_accessible_path "$PROTECTED_REPORT_DIR" "protected report directory"
  if [ ! -d "$PROTECTED_REPORT_DIR" ]; then
    # The detailed report carries medical values, so the directory is created
    # owner-only (0700) regardless of the ambient umask.
    (umask 077 && mkdir -p "$PROTECTED_REPORT_DIR") 2>/dev/null ||
      die "cannot create protected report directory: '$PROTECTED_REPORT_DIR'"
  fi
  [ -w "$PROTECTED_REPORT_DIR" ] ||
    die "protected report directory is not writable: '$PROTECTED_REPORT_DIR'"
fi

verbose "data dir:   $DATA_DIR"
verbose "report dir: $REPORT_DIR"
verbose "app url:    $APP_URL"
verbose "processing timeout: $PROCESSING_TIMEOUT_MS ms"
verbose "engine init timeout: $ENGINE_INIT_TIMEOUT_MS ms"
verbose "engines:    $ENGINES"
if [ "$DETAILED_REPORT" -eq 1 ]; then
  verbose "detailed report: enabled (protected dir: $PROTECTED_REPORT_DIR)"
fi
if [ "$DIAGNOSTICS" -eq 1 ]; then
  verbose "diagnostics: enabled (protected dir: $PROTECTED_REPORT_DIR)"
fi
log "starting OCR regression (data dir: $DATA_DIR, report dir: $REPORT_DIR)"

# Hand the resolved configuration to the runner. `OCR_REGRESSION_RUNNER` is an
# internal override used by the tests; it is not part of the public interface.
RUNNER=${OCR_REGRESSION_RUNNER:-$DEFAULT_RUNNER}
[ -f "$RUNNER" ] || die "OCR regression runner not found: '$RUNNER'" 3
command -v node >/dev/null 2>&1 ||
  die "node is required to run the OCR regression scenario" 3

# The recognition-probe page is a tooling-only entry point: it is deliberately
# not part of the public production build and is instead built into a dedicated
# directory and served on a loopback port by the runner. It is only needed when
# the run uses the research path, so the fixed product scenario never depends on
# the tooling build. When the research path is selected the bundle is rebuilt
# from the current checkout once per run, so a stale bundle left by a previous
# checkout is never reused; an explicitly supplied external bundle is only
# accepted when it proves it was built from the same sources.
PROBE_NEEDED=0
[ "$ENGINES" = "$DEFAULT_ENGINES" ] || PROBE_NEEDED=1
[ "$DIAGNOSTICS" -eq 1 ] && PROBE_NEEDED=1
[ "${OCR_REGRESSION_PREPROCESSING_MODES:-on}" = "on" ] || PROBE_NEEDED=1

PROBE_DIR=
if [ "$PROBE_NEEDED" -eq 1 ]; then
  ensure_ocr_tooling_bundle "${OCR_REGRESSION_TOOLING_DIR:-}"
  PROBE_DIR=$OCR_TOOLING_BUNDLE_DIR
fi

export OCR_REGRESSION_DATA_DIR="$DATA_DIR"
export OCR_REGRESSION_REPORT_DIR="$REPORT_DIR"
export OCR_REGRESSION_APP_URL="$APP_URL"
export OCR_REGRESSION_PROCESSING_TIMEOUT_MS="$PROCESSING_TIMEOUT_MS"
export OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS="$ENGINE_INIT_TIMEOUT_MS"
export OCR_REGRESSION_ENGINES="$ENGINES"
export OCR_REGRESSION_DETAILED_REPORT="$DETAILED_REPORT"
export OCR_REGRESSION_DIAGNOSTICS="$DIAGNOSTICS"
if [ -n "$PROBE_DIR" ]; then
  export OCR_REGRESSION_PROBE_DIR="$PROBE_DIR"
fi
if [ -n "$PROTECTED_REPORT_DIR" ]; then
  export OCR_REGRESSION_PROTECTED_REPORT_DIR="$PROTECTED_REPORT_DIR"
fi

verbose "running runner: $RUNNER"
exec node "$RUNNER"
