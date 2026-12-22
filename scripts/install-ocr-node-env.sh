#!/bin/sh
#
# Installs Node.js and npm on a Debian/Ubuntu server when they are missing.
#
# `prepare-ocr-regression-checkout.sh` runs this on the VDS before `npm ci`,
# so preparing the OCR regression checkout no longer depends on Node.js being
# provisioned by hand. The official NodeSource repository is used because the
# Node.js packaged by Debian/Ubuntu is older than the version required by the
# project (`package.json`).
#
# Changing apt/system state needs root. When the SSH user is not root the
# script uses non-interactive `sudo`, matching the provisioning workflow in
# `infra/provision/remote-provision.sh`. The install is idempotent: a server
# that already has `npm` is left untouched.
#
# Only infrastructure is touched: no repository sources and no medical data are
# read or written here. The apt keyring and source paths can be overridden for
# tests through `NODE_KEYRING` and `NODE_APT_SOURCE`.
#
# Exit codes:
#   0  npm is available (already installed or installed now);
#   3  Node.js could not be installed (no root/sudo, missing apt, or a failed
#      download/installation step).
set -eu

NODE_MAJOR=${OCR_REGRESSION_NODE_MAJOR:-22}
NODESOURCE_REPO=${NODESOURCE_REPO:-https://deb.nodesource.com}
NODE_KEYRING=${NODE_KEYRING:-/etc/apt/keyrings/nodesource.gpg}
NODE_APT_SOURCE=${NODE_APT_SOURCE:-/etc/apt/sources.list.d/nodesource.list}

PROGRAM=$(basename -- "$0")

log() {
  printf '[%s] %s\n' "$PROGRAM" "$*" >&2
}

die() {
  log "$1"
  exit 3
}

# A working npm is the only precondition of the caller, so an already prepared
# server is a no-op.
if command -v npm >/dev/null 2>&1; then
  exit 0
fi

if [ "$(id -u)" -eq 0 ]; then
  run() { "$@"; }
elif command -v sudo >/dev/null 2>&1; then
  run() { sudo -n "$@"; }
else
  die "npm is not available and installing Node.js needs root or passwordless sudo"
fi

command -v apt-get >/dev/null 2>&1 ||
  die "npm is not available and apt-get was not found; this server is not Debian/Ubuntu"

apt_get() {
  run env DEBIAN_FRONTEND=noninteractive apt-get "$@"
}

# An earlier run may have left a NodeSource source behind that describes the
# repository incorrectly (for example with the release line in the suite field,
# which makes apt request `<repo>/dists/node_<major>.x/Release` and get HTTP
# 404). Such a file breaks the very first `apt-get update` below, before this
# script gets a chance to rewrite it, so a server that ever ran the buggy
# installer would keep failing forever. Drop any pre-existing NodeSource source
# first: the correct file is written again once the prerequisites and the
# signing key are in place, so the index refresh always starts from a clean
# state.
run rm -f "$NODE_APT_SOURCE"

log "installing Node.js ${NODE_MAJOR}.x from the official NodeSource repository"

apt_get update || die "failed to update the apt package index"
apt_get install -y ca-certificates curl gnupg ||
  die "failed to install the apt prerequisites for the NodeSource repository"

run mkdir -p "$(dirname -- "$NODE_KEYRING")"
key_asc="${NODE_KEYRING}.asc"
run curl -fsSL "${NODESOURCE_REPO}/gpgkey/nodesource-repo.gpg.key" -o "$key_asc" ||
  die "failed to download the NodeSource signing key"
run gpg --batch --yes --dearmor -o "$NODE_KEYRING" "$key_asc" ||
  die "failed to install the NodeSource signing key"
run rm -f "$key_asc"
run chmod a+r "$NODE_KEYRING"

# NodeSource serves every release line from a versioned path and keeps the
# suite distro-independent: the Release file lives at
# `<repo>/node_<major>.x/dists/nodistro/Release`. The version therefore belongs
# in the URI, while the suite is always `nodistro`. Writing the version as the
# suite instead makes apt look for `<repo>/dists/node_<major>.x/Release`, which
# does not exist (HTTP 404), so the repository must be described with the
# version in the path and `nodistro` as the suite.
repo_file=$(mktemp)
trap 'rm -f "$repo_file"' EXIT
printf 'deb [signed-by=%s] %s/node_%s.x nodistro main\n' \
  "$NODE_KEYRING" "$NODESOURCE_REPO" "$NODE_MAJOR" > "$repo_file"
run mkdir -p "$(dirname -- "$NODE_APT_SOURCE")"
run cp "$repo_file" "$NODE_APT_SOURCE" ||
  die "failed to add the NodeSource apt repository"
run chmod 0644 "$NODE_APT_SOURCE"

apt_get update || die "failed to update the apt package index after adding NodeSource"
apt_get install -y nodejs || die "failed to install Node.js"

command -v npm >/dev/null 2>&1 || die "npm is still unavailable after installing Node.js"

log "Node.js and npm are ready"
