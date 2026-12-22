import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

// The provisioning script is bash-only (arrays, `set -o pipefail`), so the
// behavioural test runs it only where bash is available (for example on a
// developer machine). The CI test cube uses `node:22-alpine`, which has no
// bash, so the test is skipped there instead of failing.
const hasBash = spawnSync('bash', ['--version']).status === 0

const scriptPath = join(repoRoot, 'infra/provision/provision.sh')
const IMAGE_NAME = 'cr.yandex/abc/confidentscan-ocr'

interface Sandbox {
  dir: string
  bin: string
  home: string
  calls: string
  config: string
}

// Builds an isolated sandbox with fake `docker` and `curl` on PATH. The fake
// `docker pull` succeeds only after a login has written config.json, which lets
// the test observe real idempotency instead of matching strings.
function makeSandbox(options: { metadataOk?: boolean } = {}): Sandbox {
  const metadataOk = options.metadataOk ?? true
  const dir = mkdtempSync(join(tmpdir(), 'registry-behaviour-'))
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  mkdirSync(bin)
  mkdirSync(home)
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')

  writeFileSync(
    join(bin, 'docker'),
    `#!/bin/sh
echo "docker $*" >> "$CALLS"
cmd="$1"; shift
case "$cmd" in
  pull)
    if [ -f "$DOCKER_CONFIG/config.json" ]; then echo "Pull complete"; exit 0; fi
    echo "unauthorized" >&2; exit 1 ;;
  login)
    host="$1"; shift
    user=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --username) user="$2"; shift 2 ;;
        --password-stdin) shift ;;
        *) shift ;;
      esac
    done
    pw="$(cat)"
    [ -n "$pw" ] || { echo "empty password" >&2; exit 1; }
    [ "$user" = "iam" ] || { echo "unexpected user: $user" >&2; exit 1; }
    mkdir -p "$DOCKER_CONFIG"
    printf '{"auths":{"%s":{}}}' "$host" > "$DOCKER_CONFIG/config.json"
    echo "Login Succeeded" ;;
  *) exit 0 ;;
esac
`,
  )
  chmodSync(join(bin, 'docker'), 0o755)

  writeFileSync(
    join(bin, 'curl'),
    metadataOk
      ? `#!/bin/sh\nprintf '%s' '{"access_token":"test-token","expires_in":43200,"token_type":"Bearer"}'\n`
      : '#!/bin/sh\nexit 1\n',
  )
  chmodSync(join(bin, 'curl'), 0o755)

  return { dir, bin, home, calls, config: join(home, '.docker', 'config.json') }
}

function runRegistry(sandbox: Sandbox, args: string[] = []) {
  return spawnSync(
    'bash',
    [scriptPath, '--step', 'registry', '--deploy-user', 'nonexistent-user', ...args],
    {
      encoding: 'utf8',
      env: {
        PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
        HOME: sandbox.home,
        DOCKER_CONFIG: join(sandbox.home, '.docker'),
        CALLS: sandbox.calls,
        DEPLOY_USER: 'nonexistent-user',
        IMAGE_NAME,
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
      },
    },
  )
}

const loginCount = (sandbox: Sandbox) =>
  readFileSync(sandbox.calls, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('docker login')).length

describe.skipIf(!hasBash)('registry module behaviour', () => {
  it('logs in and pulls on the first run, then becomes a no-op', () => {
    const sandbox = makeSandbox()

    const first = runRegistry(sandbox, ['--dry-run', 'false', '--image-name', IMAGE_NAME])
    expect(first.status).toBe(0)
    expect(first.stdout).toContain('доступ к реестру подтверждён')
    expect(loginCount(sandbox)).toBe(1)
    expect(readFileSync(sandbox.calls, 'utf8')).toContain('docker pull')

    const second = runRegistry(sandbox, ['--dry-run', 'false', '--image-name', IMAGE_NAME])
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('тестовый образ уже доступен')
    // The second run must not authenticate again.
    expect(loginCount(sandbox)).toBe(1)
  })

  it('writes config.json with mode 600', () => {
    const sandbox = makeSandbox()
    const result = runRegistry(sandbox, ['--dry-run', 'false', '--image-name', IMAGE_NAME])
    expect(result.status).toBe(0)
    expect(statSync(sandbox.config).mode & 0o777).toBe(0o600)
  })

  it('fails clearly when the metadata token is unavailable', () => {
    const sandbox = makeSandbox({ metadataOk: false })
    const result = runRegistry(sandbox, ['--dry-run', 'false', '--image-name', IMAGE_NAME])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('не удалось получить IAM-токен')
  })

  it('rejects an IMAGE_NAME without a repository path', () => {
    const sandbox = makeSandbox()
    const result = runRegistry(sandbox, ['--dry-run', 'false', '--image-name', 'cr.yandex'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('IMAGE_NAME должен быть в формате <host>/<path>')
  })

  it('does not touch docker during a dry run', () => {
    const sandbox = makeSandbox()
    const result = runRegistry(sandbox, ['--dry-run', 'true', '--image-name', IMAGE_NAME])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('[dry-run]')
    expect(readFileSync(sandbox.calls, 'utf8').trim()).toBe('')
  })
})
