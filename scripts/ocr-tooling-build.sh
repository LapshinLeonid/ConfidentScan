#!/bin/sh
#
# Shared helper that prepares the OCR tooling bundle used by the research and
# diagnostic scenarios.
#
# The Medical Parser production interface fixes its recognition policy and
# offers no engine, preprocessing or diagnostics control, so the research and
# diagnostic scenarios drive the unlisted recognition-probe and detector-probe
# pages instead. Those pages are tooling-only entry points: they are not part of
# the public production build and are served on a loopback port by the runner.
#
# The bundle is built from the current checkout on every diagnostic run, so a
# stale bundle left behind by a previous checkout can never be reused: the OCR
# run always executes the code of the sources it was launched from. The build
# runs once per run, before the OCR loop, and its failure aborts the run with a
# non-zero code instead of falling back to a previous artifact.
#
# The build is stamped with the source commit through the existing
# `VITE_APP_COMMIT` mechanism, so the diagnostic reports carry the actual commit
# of the tooling sources instead of `unknown`. The commit is resolved, in order,
# from `OCR_TOOLING_APP_COMMIT`, a `.ocr-source-commit` file written into a
# remote checkout that has no Git metadata, or the Git checkout itself.
#
# This file is sourced by `scripts/run-ocr-regression.sh` and
# `scripts/run-ocr-dump.sh`; it relies on their `REPO_ROOT`, `log` and `die`
# helpers and on the caller's `set -eu`.

# Print the source commit used as `VITE_APP_COMMIT` for the tooling build.
#
# Returns:
#   The commit identifier on stdout, or a non-zero status when it cannot be
#   resolved.
ocr_tooling_source_commit() {
  if [ -n "${OCR_TOOLING_APP_COMMIT:-}" ]; then
    printf '%s\n' "$OCR_TOOLING_APP_COMMIT"
    return 0
  fi
  if [ -f "${REPO_ROOT:-}/.ocr-source-commit" ]; then
    _commit=$(sed -n '1p' "$REPO_ROOT/.ocr-source-commit" 2>/dev/null || true)
    if [ -n "$_commit" ]; then
      printf '%s\n' "$_commit"
      return 0
    fi
  fi
  if [ -d "${REPO_ROOT:-}/.git" ] && command -v git >/dev/null 2>&1; then
    _commit=$(git -C "$REPO_ROOT" rev-parse --short HEAD 2>/dev/null || true)
    if [ -n "$_commit" ]; then
      printf '%s\n' "$_commit"
      return 0
    fi
  fi
  return 1
}

# Prepare the OCR tooling bundle and set `OCR_TOOLING_BUNDLE_DIR` to its
# absolute directory.
#
# When `EXTERNAL_DIR` is non-empty it names an already built bundle that the
# caller supplied explicitly. Such a bundle is only accepted when it carries a
# provenance marker (`.ocr-tooling-commit`) equal to the resolved source commit,
# so an artifact of unknown or older origin is rejected instead of being used
# silently.
#
# Otherwise the bundle is rebuilt from the current checkout into a fixed
# directory once per run. The build command and output directory can be
# overridden through the internal `OCR_TOOLING_BUILD_CMD` / `OCR_TOOLING_BUILD_DIR`
# variables; those are not part of the public interface and exist for tests.
#
# Args:
#   EXTERNAL_DIR: Absolute directory of an explicitly supplied bundle, or an
#     empty string to build from the current checkout.
#
# Returns:
#   `0` on success (with `OCR_TOOLING_BUNDLE_DIR` set); terminates the process
#   with exit code `3` when the bundle cannot be resolved, verified or built.
ensure_ocr_tooling_bundle() {
  _external_dir="$1"
  _commit=$(ocr_tooling_source_commit) ||
    die "cannot determine the source commit for the OCR tooling bundle: pass OCR_TOOLING_APP_COMMIT or prepare a checkout with Git metadata" 3

  if [ -n "$_external_dir" ]; then
    # Both diagnostic entry points are required: a bundle that carries only one
    # of them is incomplete and must be rejected before OCR runs instead of
    # failing later when the missing probe page is requested.
    for _page in recognition-probe.html detector-probe.html; do
      if [ ! -s "$_external_dir/scripts/ocr-dump/$_page" ]; then
        die "external OCR tooling bundle is incomplete: '$_external_dir' is missing a non-empty 'scripts/ocr-dump/$_page'" 3
      fi
    done
    _marker="$_external_dir/.ocr-tooling-commit"
    if [ ! -f "$_marker" ]; then
      die "external OCR tooling bundle has no provenance marker '$_marker'; refusing to use a bundle of unknown origin" 3
    fi
    _marked_commit=$(sed -n '1p' "$_marker" 2>/dev/null || true)
    if [ "$_marked_commit" != "$_commit" ]; then
      die "external OCR tooling bundle was built from '$_marked_commit' but the sources are at '$_commit'; refusing to use a stale bundle" 3
    fi
    OCR_TOOLING_BUNDLE_DIR="$_external_dir"
    return 0
  fi

  _dir=${OCR_TOOLING_BUILD_DIR:-$REPO_ROOT/dist-ocr-tooling}
  _build_cmd=${OCR_TOOLING_BUILD_CMD:-npm run build:ocr-tooling}
  if [ -z "${OCR_TOOLING_BUILD_CMD:-}" ]; then
    command -v npm >/dev/null 2>&1 ||
      die "npm is required to build the OCR tooling bundle" 3
  fi
  log "building the OCR tooling bundle (commit $_commit)"
  mkdir -p "$_dir" 2>/dev/null ||
    die "cannot create the OCR tooling bundle directory: '$_dir'" 3
  if ! (
    cd "$REPO_ROOT" &&
      VITE_APP_COMMIT="$_commit" OCR_TOOLING_OUTPUT_DIR="$_dir" sh -c "$_build_cmd"
  ); then
    die "failed to build the OCR tooling bundle" 3
  fi
  printf '%s\n' "$_commit" > "$_dir/.ocr-tooling-commit" 2>/dev/null ||
    die "cannot record the OCR tooling bundle provenance in '$_dir'" 3
  OCR_TOOLING_BUNDLE_DIR="$_dir"
  return 0
}
