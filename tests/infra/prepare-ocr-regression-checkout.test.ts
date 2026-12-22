import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const script = join(repoRoot, 'scripts/prepare-ocr-regression-checkout.sh')

// `ssh` stub. It records its arguments and, when `SSH_STUB_EXEC` is `1`,
// executes the remote command locally with the piped stdin, so the tar stream
// and the remote commands are exercised end to end without a real server.
const SSH_STUB = `#!/bin/sh
printf '%s\\n' "$@" >> "$SSH_ARGS_FILE"
printf '%s\\n' '---' >> "$SSH_ARGS_FILE"
if [ "\${SSH_STUB_EXEC:-0}" = "1" ]; then
  last=
  for arg in "$@"; do last="$arg"; done
  exec sh -c "$last"
fi
exit "\${SSH_STUB_EXIT:-0}"
`

// Stub `npm`/`npx` so the dependency step never touches the network. The stub
// records its invocation so a test can prove the dependencies were prepared.
// `NPM_STUB_EXIT` fails every call (e.g. `npm ci`), while
// `NPM_STUB_BROWSER_EXIT` fails only the Playwright browser install, so both
// failure paths can be exercised independently.
const NPM_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$NPM_ARGS_FILE"
if [ "\${NPM_STUB_EXIT:-0}" != "0" ]; then exit "\${NPM_STUB_EXIT}"; fi
case "$*" in
  *playwright*) exit "\${NPM_STUB_BROWSER_EXIT:-0}" ;;
esac
exit 0
`

// Stubs for the Node.js bootstrap used when `npm` is missing. `sudo` drops the
// non-interactive flag and runs the requested command, `apt-get` records its
// calls and (optionally) installs npm/npx so the bootstrap can succeed,
// `curl`/`gpg` only satisfy the key-download steps without touching the
// network, and `install-ocr-node-env.sh` never reaches the real package
// manager or the real filesystem.
const SUDO_STUB = `#!/bin/sh
[ "\${1:-}" = "-n" ] && shift
exec "$@"
`

const APT_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$APT_ARGS_FILE"
if [ "\${APT_STUB_EXIT:-0}" != "0" ]; then exit "\${APT_STUB_EXIT}"; fi
for arg in "$@"; do
  if [ "$arg" = "nodejs" ]; then
    cp "$NPM_STUB_SRC" "$STUB_BIN_DIR/npm"
    cp "$NPM_STUB_SRC" "$STUB_BIN_DIR/npx"
    chmod 0755 "$STUB_BIN_DIR/npm" "$STUB_BIN_DIR/npx"
  fi
done
exit 0
`

const CURL_STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$CURL_ARGS_FILE"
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

// `tar` stub that drains its stdin and extracts nothing. It models a sync that
// does not overwrite the remote checkout, so a test can change a manifest on
// the "server" and observe the fingerprint reaction.
const TAR_NOOP_STUB = `#!/bin/sh
cat >/dev/null
exit 0
`

interface Sandbox {
  root: string
  binDir: string
  remoteDir: string
  argsFile: string
  npmArgsFile: string
  aptArgsFile: string
  curlArgsFile: string
  npmStubSrc: string
}

const sandboxes: string[] = []

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'prepare-ocr-regression-'))
  sandboxes.push(root)

  const binDir = join(root, 'bin')
  const remoteDir = join(root, 'remote')
  mkdirSync(binDir)

  const npmStubSrc = join(root, 'npm-stub')
  writeExecutable(npmStubSrc, NPM_STUB)

  writeExecutable(join(binDir, 'ssh'), SSH_STUB)
  writeExecutable(join(binDir, 'npm'), NPM_STUB)
  writeExecutable(join(binDir, 'npx'), NPM_STUB)
  writeExecutable(join(binDir, 'sudo'), SUDO_STUB)
  writeExecutable(join(binDir, 'apt-get'), APT_STUB)
  writeExecutable(join(binDir, 'curl'), CURL_STUB)
  writeExecutable(join(binDir, 'gpg'), GPG_STUB)

  return {
    root,
    binDir,
    remoteDir,
    argsFile: join(root, 'ssh-args'),
    npmArgsFile: join(root, 'npm-args'),
    aptArgsFile: join(root, 'apt-args'),
    curlArgsFile: join(root, 'curl-args'),
    npmStubSrc,
  }
}

// Run the preparation script with a clean SSH/OCR environment so values
// inherited from the CI process cannot leak into the assertions.
const run = (sb: Sandbox, args: string[] = [], extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(env)) {
    if (key.startsWith('OCR_REGRESSION_') || key.startsWith('SSH_')) delete env[key]
  }
  return spawnSync('sh', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...env,
      PATH: `${sb.binDir}:${process.env.PATH}`,
      SSH_ARGS_FILE: sb.argsFile,
      NPM_ARGS_FILE: sb.npmArgsFile,
      APT_ARGS_FILE: sb.aptArgsFile,
      CURL_ARGS_FILE: sb.curlArgsFile,
      NPM_STUB_SRC: sb.npmStubSrc,
      STUB_BIN_DIR: sb.binDir,
      NODE_KEYRING: join(sb.root, 'nodesource.gpg'),
      NODE_APT_SOURCE: join(sb.root, 'nodesource.list'),
      SSH_HOST: 'vds.example',
      SSH_USER: 'deploy',
      SSH_PRIVATE_KEY: '-----BEGIN KEY-----\nSUPERSECRETKEY\n-----END KEY-----',
      OCR_REGRESSION_REMOTE_DIR: sb.remoteDir,
      SSH_STUB_EXEC: '1',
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

describe('scripts/prepare-ocr-regression-checkout.sh', () => {
  it('prints help and exits with code 0', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage: prepare-ocr-regression-checkout.sh')
    expect(result.stdout).toContain('--remote-dir')
    expect(result.stdout).toContain('SSH_PRIVATE_KEY')
  })

  it('syncs the scenario sources into the remote checkout', () => {
    const sb = makeSandbox()
    const result = run(sb, [], { OCR_REGRESSION_REMOTE_DIR: sb.remoteDir })
    expect(result.status).toBe(0)
    // The files the scenario needs must be present on the "server" afterwards.
    expect(existsSync(join(sb.remoteDir, 'scripts', 'run-ocr-regression.sh'))).toBe(true)
    expect(existsSync(join(sb.remoteDir, 'scripts', 'ocr-tooling-build.sh'))).toBe(true)
    expect(existsSync(join(sb.remoteDir, 'package.json'))).toBe(true)
    expect(existsSync(join(sb.remoteDir, 'package-lock.json'))).toBe(true)
    // The workspace manifests are transferred too, so `npm ci` installs the
    // workspace dependencies and the remote fingerprint covers them.
    expect(existsSync(join(sb.remoteDir, 'apps', 'medical-parser', 'package.json'))).toBe(true)
  })

  it('transfers the root TypeScript configurations the tooling build extends', () => {
    // The application TypeScript configs extend the root ones, so a clean
    // checkout cannot build the tooling bundle without them.
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', sb.remoteDir])
    expect(result.status).toBe(0)
    expect(existsSync(join(sb.remoteDir, 'tsconfig.json'))).toBe(true)
    expect(existsSync(join(sb.remoteDir, 'tsconfig.node.json'))).toBe(true)
  })

  it('records the source commit for the tooling build provenance', () => {
    // The server checkout has no Git metadata, so the commit of the calling
    // checkout is transferred explicitly and stamped into the tooling build.
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', sb.remoteDir], {
      OCR_TOOLING_APP_COMMIT: 'commit-from-ci',
    })
    expect(result.status).toBe(0)
    expect(readFileSync(join(sb.remoteDir, '.ocr-source-commit'), 'utf8').trim()).toBe(
      'commit-from-ci',
    )
  })

  it('updates the source commit marker on a repeated preparation', () => {
    // A later preparation of the same checkout must stamp the marker with the
    // commit of the sources it just transferred, never the previous one.
    const sb = makeSandbox()
    expect(
      run(sb, ['--remote-dir', sb.remoteDir], { OCR_TOOLING_APP_COMMIT: 'commit-one' }).status,
    ).toBe(0)
    expect(
      run(sb, ['--remote-dir', sb.remoteDir], { OCR_TOOLING_APP_COMMIT: 'commit-two' }).status,
    ).toBe(0)
    expect(readFileSync(join(sb.remoteDir, '.ocr-source-commit'), 'utf8').trim()).toBe('commit-two')
  })

  it('invalidates the previous source commit marker when the commit cannot be determined', () => {
    const sb = makeSandbox()
    // The first preparation records a known commit.
    expect(
      run(sb, ['--remote-dir', sb.remoteDir], { OCR_TOOLING_APP_COMMIT: 'commit-one' }).status,
    ).toBe(0)
    expect(readFileSync(join(sb.remoteDir, '.ocr-source-commit'), 'utf8').trim()).toBe('commit-one')
    // A later preparation of refreshed sources cannot resolve their commit: the
    // stale marker must not survive to label the updated sources, and the
    // failure must not be masked as a successful identification.
    writeExecutable(join(sb.binDir, 'git'), '#!/bin/sh\nexit 1\n')
    const second = run(sb, ['--remote-dir', sb.remoteDir], {
      OCR_TOOLING_APP_COMMIT: '',
      SOURCECRAFT_COMMIT_SHORT_SHA: '',
    })
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('could not determine the source commit')
    expect(existsSync(join(sb.remoteDir, '.ocr-source-commit'))).toBe(false)
  })

  it('creates the remote checkout directory when it does not exist', () => {
    const sb = makeSandbox()
    const missing = join(sb.root, 'created-on-demand')
    const result = run(sb, ['--remote-dir', missing])
    expect(result.status).toBe(0)
    expect(existsSync(join(missing, 'scripts', 'run-ocr-regression.sh'))).toBe(true)
  })

  it('extracts the sources inside the configured remote directory', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', sb.remoteDir])
    expect(result.status).toBe(0)
    const args = readFileSync(sb.argsFile, 'utf8')
    expect(args).toContain(`tar -xzf - -C '${sb.remoteDir}'`)
  })

  it('installs the dependencies and writes the readiness marker', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', sb.remoteDir])
    expect(result.status).toBe(0)
    const npmArgs = readFileSync(sb.npmArgsFile, 'utf8')
    expect(npmArgs).toContain('ci')
    expect(npmArgs).toContain('playwright-core install --with-deps chromium')
    expect(existsSync(join(sb.remoteDir, '.deps-ready'))).toBe(true)
  })

  it('skips installation when the readiness marker is current', () => {
    const sb = makeSandbox()
    expect(run(sb, ['--remote-dir', sb.remoteDir]).status).toBe(0)
    // The first run installed and wrote the marker; the second must not
    // reinstall while the lockfile is unchanged.
    rmSync(sb.npmArgsFile, { force: true })
    const second = run(sb, ['--remote-dir', sb.remoteDir])
    expect(second.status).toBe(0)
    expect(existsSync(sb.npmArgsFile)).toBe(false)
  })

  it('reinstalls when the readiness marker is stale', () => {
    const sb = makeSandbox()
    expect(run(sb, ['--remote-dir', sb.remoteDir]).status).toBe(0)
    // Simulate a lockfile change that invalidates the recorded fingerprint.
    writeFileSync(join(sb.remoteDir, '.deps-ready'), 'stale-fingerprint\n')
    rmSync(sb.npmArgsFile, { force: true })
    const second = run(sb, ['--remote-dir', sb.remoteDir])
    expect(second.status).toBe(0)
    expect(readFileSync(sb.npmArgsFile, 'utf8')).toContain('ci')
  })

  it('reinstalls when the readiness marker predates the fingerprint version', () => {
    const sb = makeSandbox()
    expect(run(sb, ['--remote-dir', sb.remoteDir]).status).toBe(0)
    // A marker written by a script without the versioned fingerprint carries
    // the bare lockfile checksum. It must not be treated as current: the
    // install step has to re-run so the new browser command is applied.
    const marker = readFileSync(join(sb.remoteDir, '.deps-ready'), 'utf8')
    expect(marker).toMatch(/^v\d+ /)
    writeFileSync(join(sb.remoteDir, '.deps-ready'), marker.replace(/^v\d+ /, ''))
    rmSync(sb.npmArgsFile, { force: true })
    const second = run(sb, ['--remote-dir', sb.remoteDir])
    expect(second.status).toBe(0)
    expect(readFileSync(sb.npmArgsFile, 'utf8')).toContain(
      'playwright-core install --with-deps chromium',
    )
  })

  it('records every dependency manifest in the readiness fingerprint', () => {
    const sb = makeSandbox()
    expect(run(sb, ['--remote-dir', sb.remoteDir]).status).toBe(0)
    const marker = readFileSync(join(sb.remoteDir, '.deps-ready'), 'utf8')
    // `cksum` records the file name next to the checksum, so the fingerprint
    // proves which manifests were hashed.
    expect(marker).toContain('package.json')
    expect(marker).toContain('package-lock.json')
    expect(marker).toContain('apps/medical-parser/package.json')
  })

  it('reinstalls when a workspace manifest changes', () => {
    const sb = makeSandbox()
    expect(run(sb, ['--remote-dir', sb.remoteDir]).status).toBe(0)
    // Model the manifest delivered by a later checkout: the sync must not
    // overwrite the change we are about to make, so it is made a no-op.
    writeExecutable(join(sb.binDir, 'tar'), TAR_NOOP_STUB)
    writeFileSync(
      join(sb.remoteDir, 'apps', 'medical-parser', 'package.json'),
      '{"name":"@confidentscan/medical-parser","version":"0.2.0"}\n',
    )
    rmSync(sb.npmArgsFile, { force: true })
    const second = run(sb, ['--remote-dir', sb.remoteDir])
    expect(second.status).toBe(0)
    expect(readFileSync(sb.npmArgsFile, 'utf8')).toContain('ci')
  })

  it('does not mark the environment ready when a manifest is missing', () => {
    const sb = makeSandbox()
    // A workspace directory without a manifest is a broken checkout: the run
    // must abort instead of computing a fingerprint from an incomplete set.
    // The script resolves the repository from its own location, so it is copied
    // into a repository whose workspace manifest is deliberately absent.
    const fakeRepo = join(sb.root, 'fake-repo')
    mkdirSync(join(fakeRepo, 'scripts'), { recursive: true })
    mkdirSync(join(fakeRepo, 'apps', 'broken'), { recursive: true })
    writeFileSync(join(fakeRepo, 'package.json'), '{"workspaces":["apps/*"]}\n')
    writeFileSync(join(fakeRepo, 'package-lock.json'), '{}\n')
    copyFileSync(script, join(fakeRepo, 'scripts', 'prepare-ocr-regression-checkout.sh'))

    const result = spawnSync(
      'sh',
      [join(fakeRepo, 'scripts', 'prepare-ocr-regression-checkout.sh')],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          SSH_HOST: 'vds.example',
          SSH_USER: 'deploy',
          SSH_PRIVATE_KEY: 'key',
        },
      },
    )
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('has no package.json manifest')
  })

  it('does not mark the environment ready when the fingerprint cannot be computed', () => {
    const sb = makeSandbox()
    // A failing `cksum` simulates an unreadable manifest: the run must abort
    // before the readiness marker is written.
    writeExecutable(join(sb.binDir, 'cksum'), '#!/bin/sh\nexit 1\n')
    const result = run(sb, ['--remote-dir', sb.remoteDir])
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('failed to compute the dependency fingerprint')
    expect(existsSync(join(sb.remoteDir, '.deps-ready'))).toBe(false)
  })

  it('retries after a failed install and never marks it ready', () => {
    const sb = makeSandbox()
    const failed = run(sb, ['--remote-dir', sb.remoteDir], { NPM_STUB_EXIT: '1' })
    expect(failed.status).toBe(3)
    // The infrastructure failure must be reported, not swallowed.
    expect(failed.stderr).toContain('failed to prepare the Node.js dependencies')
    // A partial install must not leave a readiness marker behind.
    expect(existsSync(join(sb.remoteDir, '.deps-ready'))).toBe(false)
    // The next run retries the installation.
    rmSync(sb.npmArgsFile, { force: true })
    const retry = run(sb, ['--remote-dir', sb.remoteDir])
    expect(retry.status).toBe(0)
    expect(readFileSync(sb.npmArgsFile, 'utf8')).toContain('ci')
    expect(existsSync(join(sb.remoteDir, '.deps-ready'))).toBe(true)
  })

  it('fails with code 3 when only the browser install fails', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', sb.remoteDir], { NPM_STUB_BROWSER_EXIT: '1' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('failed to prepare the Node.js dependencies')
    // A failed browser install must not be recorded as ready.
    expect(existsSync(join(sb.remoteDir, '.deps-ready'))).toBe(false)
  })

  it('installs Node.js when npm is missing and then installs the dependencies', () => {
    const sb = makeSandbox()
    // Drop the npm/npx stubs and hide the real Node.js directory from PATH so
    // the bootstrap has to install Node.js itself. The apt-get stub recreates
    // npm/npx, proving the install step is what makes the run succeed.
    rmSync(join(sb.binDir, 'npm'), { force: true })
    rmSync(join(sb.binDir, 'npx'), { force: true })
    const result = run(sb, ['--remote-dir', sb.remoteDir], {
      PATH: `${sb.binDir}:/usr/bin:/bin`,
    })
    expect(result.status).toBe(0)
    // The NodeSource repository was added and Node.js installed.
    expect(readFileSync(sb.aptArgsFile, 'utf8')).toContain('install -y nodejs')
    expect(existsSync(join(sb.root, 'nodesource.list'))).toBe(true)
    // The dependencies were installed afterwards and marked ready.
    expect(readFileSync(sb.npmArgsFile, 'utf8')).toContain('ci')
    expect(existsSync(join(sb.remoteDir, '.deps-ready'))).toBe(true)
  })

  it('fails with code 3 when Node.js cannot be installed', () => {
    const sb = makeSandbox()
    rmSync(join(sb.binDir, 'npm'), { force: true })
    rmSync(join(sb.binDir, 'npx'), { force: true })
    const result = run(sb, ['--remote-dir', sb.remoteDir], {
      PATH: `${sb.binDir}:/usr/bin:/bin`,
      APT_STUB_EXIT: '1',
    })
    expect(result.status).toBe(3)
    // The bootstrap failure and the checkout-level failure are both reported.
    expect(result.stderr).toContain('failed to install Node.js or npm on the server')
    expect(result.stderr).toContain('failed to prepare the Node.js dependencies')
    // A failed Node.js install must not leave a readiness marker behind.
    expect(existsSync(join(sb.remoteDir, '.deps-ready'))).toBe(false)
  })

  it('is idempotent across repeated runs', () => {
    const sb = makeSandbox()
    expect(run(sb, ['--remote-dir', sb.remoteDir]).status).toBe(0)
    const second = run(sb, ['--remote-dir', sb.remoteDir])
    expect(second.status).toBe(0)
    expect(existsSync(join(sb.remoteDir, 'scripts', 'run-ocr-regression.sh'))).toBe(true)
  })

  it('fails with code 3 when the remote directory cannot be created', () => {
    const sb = makeSandbox()
    const blocker = join(sb.root, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const result = run(sb, ['--remote-dir', join(blocker, 'sub')])
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('failed to sync')
  })

  it('fails with code 2 when a required connection variable is missing', () => {
    const sb = makeSandbox()
    const result = run(sb, [], { SSH_HOST: '' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('SSH_HOST is required')
  })

  it('fails with code 2 on a relative remote directory', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', 'relative/dir'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('remote directory must be an absolute path')
  })

  it('fails with code 2 on a remote directory with shell metacharacters', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', '/opt/medical ocr/app'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('must not contain spaces or shell metacharacters')
  })

  it('fails with code 2 on an invalid SSH port', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--ssh-port', 'not-a-port'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('SSH port must be a positive integer')
  })

  it('accepts the --remote-dir=DIR equals form', () => {
    const sb = makeSandbox()
    const missing = join(sb.root, 'equals-remote')
    const result = run(sb, [`--remote-dir=${missing}`])
    expect(result.status).toBe(0)
    expect(existsSync(join(missing, 'scripts', 'run-ocr-regression.sh'))).toBe(true)
  })

  it('accepts the --ssh-port=PORT equals form', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--ssh-port=2222', '--remote-dir', sb.remoteDir])
    expect(result.status).toBe(0)
    expect(readFileSync(sb.argsFile, 'utf8')).toContain('2222')
  })

  it('fails with code 2 on empty equals-form option values', () => {
    const sb = makeSandbox()
    const remoteDir = run(sb, ['--remote-dir='])
    expect(remoteDir.status).toBe(2)
    expect(remoteDir.stderr).toContain('--remote-dir requires a non-empty value')

    const sshPort = run(sb, ['--ssh-port='])
    expect(sshPort.status).toBe(2)
    expect(sshPort.stderr).toContain('--ssh-port requires a non-empty value')
  })

  it('fails with code 2 on unknown options and unexpected arguments', () => {
    const sb = makeSandbox()
    const unknown = run(sb, ['--nope'])
    expect(unknown.status).toBe(2)
    expect(unknown.stderr).toContain('unknown option')

    const positional = run(sb, ['extra'])
    expect(positional.status).toBe(2)
    expect(positional.stderr).toContain('unexpected argument')
  })

  it('does not print the private key', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--verbose'])
    expect(`${result.stdout}${result.stderr}`).not.toContain('SUPERSECRETKEY')
  })
})
