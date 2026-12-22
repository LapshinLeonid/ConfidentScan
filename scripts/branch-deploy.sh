#!/bin/sh
#
# Helper for the manual `deploy-branch` workflow. It validates a branch name,
# derives the deterministic image tags used to publish and deploy a build from
# that branch, and (in `checkout` mode) checks the branch out in the CI
# workspace so the image is built from the requested code instead of the
# workflow trigger ref.
#
# Usage:
#   branch-deploy.sh tag      <branch>   # print branch-<encoded>
#   branch-deploy.sh checkout <branch>   # check out the branch and print sha-<short>
#
# Two tags are produced:
#   * `branch-<encoded>` — deterministic, human-friendly, tied to the branch
#     name. It stays inside the Docker tag alphabet ([A-Za-z0-9._-]) and never
#     uses the release `v*` tag. The encoding is injective (see below), so
#     different branches cannot collapse onto the same tag.
#   * `sha-<short>` — immutable per commit. The workflow deploys this tag, so a
#     repeated deploy of the same branch records a *different* previous image
#     and the automatic rollback is not a no-op that re-pulls the broken image.
#
# The `tag`/`checkout` modes are run from the trusted trigger-ref copy of this
# script (before/without checking out the target branch), so a branch created
# before this script existed still builds and deploys.
set -eu

usage() {
  echo "Usage: $0 [tag|checkout] <branch>" >&2
}

MODE="${1:-}"
case "$MODE" in
  tag | checkout) ;;
  *)
    usage
    exit 2
    ;;
esac

BRANCH="${2:-}"
if [ -z "$BRANCH" ]; then
  echo "branch name is required" >&2
  usage
  exit 2
fi

# Reject anything that is not a plausible branch name. The charset check blocks
# shell metacharacters and newlines; the explicit patterns block the git ref
# forms that are invalid or could be abused as options/traversals (`-x`, `..`,
# leading/trailing or doubled `/`, a trailing `.` or `.lock`). Whole-string
# `case` matching is used instead of a line-based `grep`, which a value with an
# embedded newline could bypass.
case "$BRANCH" in
  '' | *[!A-Za-z0-9._/-]* | -* | .* | */ | *//* | *..* | *. | *.lock)
    echo "Invalid branch name: '$BRANCH'" >&2
    exit 1
    ;;
esac
if [ "${#BRANCH}" -gt 255 ]; then
  echo "Invalid branch name: '$BRANCH'" >&2
  exit 1
fi

# Map the branch name onto the Docker tag alphabet with an injective (uniquely
# decodable) encoding: an existing `_` becomes `__` first, then `/` becomes
# `_-` (decode: `__` -> `_`, `_-` -> `/`). Because `_` only ever starts the
# two-character escapes `__`/`_-`, and no other escaped form starts with `_`,
# the mapping is a prefix code and different branches can never collapse onto
# the same tag (`a_/b` -> `a___-b` vs `a/_b` -> `a_-__b`). `-` and `.` are
# already valid and are left as-is.
branch_tag() {
  encoded="$(printf '%s' "$BRANCH" | sed -e 's/_/__/g' -e 's#/#_-#g')"
  tag="branch-${encoded}"
  # Docker tags are limited to 128 characters. For a very long branch name the
  # prefix is truncated and a hash of the full encoding is appended, so the
  # result stays valid (it ends with a hex digit, never with `.`/`-`), unique
  # and deterministic.
  if [ "${#tag}" -gt 128 ]; then
    digest="$(printf '%s' "$encoded" | sha256sum | cut -c1-12)"
    # 128 = len("branch-") + len(prefix) + len("-") + len(digest).
    prefix_len=$((128 - 7 - 1 - 12))
    tag="branch-$(printf '%s' "$encoded" | cut -c1-"$prefix_len")-${digest}"
  fi
  printf '%s\n' "$tag"
}

# Print `sha-<short>` for the tip of the branch. `git` output is redirected to
# stderr so stdout carries only the tag (the caller captures it verbatim).
commit_tag() {
  printf 'sha-%s\n' "$(git rev-parse --short=12 "$1")"
}

case "$MODE" in
  tag)
    branch_tag
    ;;
  checkout)
    git fetch --depth 1 origin "$BRANCH" >&2
    # Print the commit tag before switching the working tree: the checkout
    # replaces this very script with the target branch's copy, so nothing may
    # be read from it afterwards. FETCH_HEAD and HEAD point at the same commit
    # after the checkout below.
    commit_tag FETCH_HEAD
    git checkout --detach FETCH_HEAD >&2
    ;;
esac
