import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const script = join(repoRoot, 'scripts/install-ocr-node-env.sh')

// Resolve a utility on the current PATH so the sandbox can expose exactly the
// tools the script needs without leaking the real `npm` into the child PATH.
const resolveOnPath = (name: string): string => {
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  throw new Error(`cannot find ${name} on PATH`)
}

const SH = resolveOnPath('sh')

// The utilities the installer and the stubs rely on. Only these are exposed in
// the sandbox PATH, so `npm` is genuinely absent regardless of where the host
// installs it (e.g. `/usr/bin` on a distro-provided Node.js).
const SYSTEM_UTILS = ['basename', 'chmod', 'cp', 'dirname', 'env', 'id', 'mkdir', 'mktemp', 'rm']

// `sudo` drops the non-interactive flag and runs the requested command, so the
// script can be exercised the same way whether the test runs as root or not.
const SUDO_STUB = `#!/bin/sh
[ "\${1:-}" = "-n" ] && shift
exec "$@"
`

// `apt-get` records its calls. When `APT_STUB_INSTALL_NPM` is set it installs
// the npm/npx stubs on `install ... nodejs`, so the "npm is still unavailable"
// check can be satisfied without touching the network. `APT_STUB_EXIT` fails
// every call, while `APT_STUB_FAIL_AFTER_SOURCE` fails only the call made after
// the NodeSource source file exists, i.e. the second `apt-get update` — the
// exact step that regressed in CI 1011. `APT_STUB_FAIL_ON_BROKEN_NODESOURCE`
// fails while a NodeSource source still carries the buggy layout (the release
// line in the suite field), emulating the HTTP 404 apt hits on a server that
// kept a source written by an earlier run.
const APT_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$APT_ARGS_FILE"
if [ "\${APT_STUB_EXIT:-0}" != "0" ]; then exit "\${APT_STUB_EXIT}"; fi
if [ "\${APT_STUB_FAIL_AFTER_SOURCE:-0}" = "1" ] && [ -f "\${NODE_APT_SOURCE:-}" ]; then
  exit 1
fi
if [ "\${APT_STUB_FAIL_ON_BROKEN_NODESOURCE:-0}" = "1" ] && [ -f "\${NODE_APT_SOURCE:-}" ]; then
  while IFS= read -r line; do
    case "$line" in
      *"deb.nodesource.com node_"*) exit 1 ;;
    esac
  done < "\${NODE_APT_SOURCE}"
fi
for arg in "$@"; do
  if [ "$arg" = "nodejs" ] && [ "\${APT_STUB_INSTALL_NPM:-0}" = "1" ]; then
    cp "$NPM_STUB_SRC" "$STUB_BIN_DIR/npm"
    cp "$NPM_STUB_SRC" "$STUB_BIN_DIR/npx"
    chmod 0755 "$STUB_BIN_DIR/npm" "$STUB_BIN_DIR/npx"
  fi
done
exit 0
`

const NPM_STUB = `#!/bin/sh
exit 0
`

// `curl` records its arguments and materialises the `-o FILE` target so the
// keyring step has something to hand to `gpg`. `CURL_STUB_EXIT` fails the
// download.
const CURL_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$CURL_ARGS_FILE"
if [ "\${CURL_STUB_EXIT:-0}" != "0" ]; then exit "\${CURL_STUB_EXIT}"; fi
prev=
for arg in "$@"; do
  [ "$prev" = "-o" ] && : > "$arg"
  prev="$arg"
done
exit 0
`

const GPG_STUB = `#!/bin/sh
prev=
for arg in "$@"; do
  [ "$prev" = "-o" ] && : > "$arg"
  prev="$arg"
done
exit 0
`

interface Sandbox {
  root: string
  binDir: string
  sysBinDir: string
  argsFile: string
  curlArgsFile: string
  keyring: string
  aptSource: string
  npmStubSrc: string
}

const sandboxes: string[] = []

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'install-ocr-node-env-'))
  sandboxes.push(root)

  const binDir = join(root, 'bin')
  mkdirSync(binDir)

  // A PATH entry that carries only the system utilities the script needs and no
  // `npm`, so the "npm missing" scenarios are independent of the host.
  const sysBinDir = join(root, 'sysbin')
  mkdirSync(sysBinDir)
  for (const name of SYSTEM_UTILS) {
    symlinkSync(resolveOnPath(name), join(sysBinDir, name))
  }

  const npmStubSrc = join(root, 'npm-stub')
  writeExecutable(npmStubSrc, NPM_STUB)

  writeExecutable(join(binDir, 'sudo'), SUDO_STUB)
  writeExecutable(join(binDir, 'apt-get'), APT_STUB)
  writeExecutable(join(binDir, 'curl'), CURL_STUB)
  writeExecutable(join(binDir, 'gpg'), GPG_STUB)

  return {
    root,
    binDir,
    sysBinDir,
    argsFile: join(root, 'apt-args'),
    curlArgsFile: join(root, 'curl-args'),
    keyring: join(root, 'keyrings', 'nodesource.gpg'),
    aptSource: join(root, 'sources.list.d', 'nodesource.list'),
    npmStubSrc,
  }
}

// Run the installer with a PATH built from the sandbox directories only, so the
// real `npm` is never visible and the bootstrap path is always exercised,
// unless the caller adds an npm stub to the sandbox bin directory.
const run = (sb: Sandbox, extra: Record<string, string> = {}) => {
  return spawnSync(SH, [script], {
    encoding: 'utf8',
    env: {
      PATH: `${sb.binDir}:${sb.sysBinDir}`,
      APT_ARGS_FILE: sb.argsFile,
      CURL_ARGS_FILE: sb.curlArgsFile,
      NPM_STUB_SRC: sb.npmStubSrc,
      STUB_BIN_DIR: sb.binDir,
      NODE_KEYRING: sb.keyring,
      NODE_APT_SOURCE: sb.aptSource,
      ...extra,
    },
  })
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/install-ocr-node-env.sh', () => {
  it('writes the NodeSource repository with the version in the URI and the nodistro suite', () => {
    const sb = makeSandbox()
    const result = run(sb)
    expect(result.status).toBe(3)
    // npm is never installed by default, so the run fails, but the repository
    // must have been described correctly before that.
    expect(existsSync(sb.aptSource)).toBe(true)
    expect(readFileSync(sb.aptSource, 'utf8')).toBe(
      `deb [signed-by=${sb.keyring}] https://deb.nodesource.com/node_22.x nodistro main\n`,
    )
    // The buggy layout (version as the suite) must never be produced: apt would
    // then request `<repo>/dists/node_22.x/Release`, which returns HTTP 404.
    expect(readFileSync(sb.aptSource, 'utf8')).not.toContain('deb.nodesource.com node_22.x')
  })

  it('replaces a stale NodeSource source left by an earlier run before updating apt', () => {
    const sb = makeSandbox()
    // Simulate the broken source an earlier run wrote: the release line landed
    // in the suite field, so apt requests `<repo>/dists/node_22.x/Release` and
    // gets HTTP 404, which fails the first `apt-get update` before the
    // installer can repair the file.
    mkdirSync(dirname(sb.aptSource), { recursive: true })
    writeFileSync(
      sb.aptSource,
      `deb [signed-by=${sb.keyring}] https://deb.nodesource.com node_22.x nodistro main\n`,
    )
    const result = run(sb, {
      APT_STUB_FAIL_ON_BROKEN_NODESOURCE: '1',
      APT_STUB_INSTALL_NPM: '1',
    })
    // Without the pre-update cleanup the stale source fails the first update
    // and the run ends with code 3.
    expect(result.status).toBe(0)
    expect(readFileSync(sb.aptSource, 'utf8')).toBe(
      `deb [signed-by=${sb.keyring}] https://deb.nodesource.com/node_22.x nodistro main\n`,
    )
  })

  it('honours the configured Node.js major version', () => {
    const sb = makeSandbox()
    run(sb, { OCR_REGRESSION_NODE_MAJOR: '20' })
    expect(readFileSync(sb.aptSource, 'utf8')).toContain(
      'https://deb.nodesource.com/node_20.x nodistro main',
    )
  })

  it('honours the NodeSource repository override', () => {
    const sb = makeSandbox()
    run(sb, { NODESOURCE_REPO: 'https://mirror.example/nodesource' })
    expect(readFileSync(sb.aptSource, 'utf8')).toContain(
      'https://mirror.example/nodesource/node_22.x nodistro main',
    )
  })

  it('downloads the signing key from the configured repository', () => {
    const sb = makeSandbox()
    run(sb)
    expect(readFileSync(sb.curlArgsFile, 'utf8')).toContain(
      'https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key',
    )
    expect(existsSync(sb.keyring)).toBe(true)
  })

  it('is a no-op when npm is already available', () => {
    const sb = makeSandbox()
    writeExecutable(join(sb.binDir, 'npm'), NPM_STUB)
    const result = run(sb)
    expect(result.status).toBe(0)
    // Neither apt nor the NodeSource repository must be touched.
    expect(existsSync(sb.argsFile)).toBe(false)
    expect(existsSync(sb.aptSource)).toBe(false)
  })

  it('installs Node.js and succeeds once npm becomes available', () => {
    const sb = makeSandbox()
    const result = run(sb, { APT_STUB_INSTALL_NPM: '1' })
    expect(result.status).toBe(0)
    expect(readFileSync(sb.argsFile, 'utf8')).toContain('install -y nodejs')
  })

  it('fails with code 3 when apt-get update fails', () => {
    const sb = makeSandbox()
    const result = run(sb, { APT_STUB_EXIT: '1' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('failed to update the apt package index')
  })

  it('fails with code 3 when the apt-get update after adding NodeSource fails', () => {
    const sb = makeSandbox()
    const result = run(sb, { APT_STUB_FAIL_AFTER_SOURCE: '1' })
    expect(result.status).toBe(3)
    // This is the branch that regressed in CI 1011: the repository file has
    // already been written when the second update fails.
    expect(result.stderr).toContain(
      'failed to update the apt package index after adding NodeSource',
    )
    expect(existsSync(sb.aptSource)).toBe(true)
  })

  it('fails with code 3 when the signing key download fails', () => {
    const sb = makeSandbox()
    const result = run(sb, { CURL_STUB_EXIT: '1' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('failed to download the NodeSource signing key')
    // A failed key download must not leave a broken repository behind.
    expect(existsSync(sb.aptSource)).toBe(false)
  })

  it('fails with code 3 when npm is still missing after the install', () => {
    const sb = makeSandbox()
    const result = run(sb)
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('npm is still unavailable after installing Node.js')
  })
})
