import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

// The provisioning script is bash-only (arrays, `set -o pipefail`), so the
// behavioural test runs it only where bash is available. The CI test cube uses
// `node:22-alpine`, which has no bash, so the test is skipped there.
const hasBash = spawnSync('bash', ['--version']).status === 0

const scriptPath = join(repoRoot, 'infra/provision/provision.sh')
// Expected daemon.json content, kept inline so the test does not read any
// documentation or example file.
const expectedDaemonJson = `{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "10m",
    "max-file": "3"
  }
}
`

interface Sandbox {
  dir: string
  bin: string
  home: string
  state: string
  units: string
  calls: string
  deployPath: string
  daemonJson: string
  diskScript: string
  logrotate: string
}

const writeExecutable = (path: string, content: string) => {
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

// Builds an isolated sandbox with fake system tools on PATH and every managed
// path redirected under the sandbox directory, so the real /etc is never touched.
function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'logs-behaviour-'))
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  const state = join(dir, 'state')
  const units = join(dir, 'units')
  const deployPath = join(dir, 'deploy')
  for (const path of [bin, home, state, units, deployPath]) {
    mkdirSync(path, { recursive: true })
  }
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')

  writeExecutable(
    join(bin, 'systemctl'),
    `#!/bin/sh
echo "systemctl $*" >> "$CALLS"
cmd="$1"; shift
case "$cmd" in
  cat)
    case "$1" in
      systemd-timesyncd.service|docker.service) exit 0 ;;
    esac
    [ -f "$SYSTEMD_UNIT_DIR/$1" ] && exit 0 || exit 1 ;;
  is-enabled) [ -f "$SYSTEMCTL_STATE/$1.enabled" ] && exit 0 || exit 1 ;;
  is-active) [ -f "$SYSTEMCTL_STATE/$1.active" ] && exit 0 || exit 1 ;;
  enable)
    [ "$1" = "--now" ] && shift
    : > "$SYSTEMCTL_STATE/$1.enabled"
    : > "$SYSTEMCTL_STATE/$1.active"
    exit 0 ;;
  restart) : > "$SYSTEMCTL_STATE/$1.active"; exit 0 ;;
  *) exit 0 ;;
esac
`,
  )
  writeExecutable(
    join(bin, 'timedatectl'),
    `#!/bin/sh
echo "timedatectl $*" >> "$CALLS"
[ "$1" = "show" ] && { echo yes; exit 0; }
echo "System clock synchronized: yes"
exit 0
`,
  )
  writeExecutable(
    join(bin, 'df'),
    `#!/bin/sh
[ -n "\${FAKE_DF_FAIL:-}" ] && exit 1
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/fake 1000 500 500 %s%% /\\n' "\${FAKE_DF_USAGE:-50}"
`,
  )
  writeExecutable(join(bin, 'logger'), `#!/bin/sh\necho "logger $*" >> "$CALLS"\nexit 0\n`)
  writeExecutable(join(bin, 'logrotate'), `#!/bin/sh\nexit 0\n`)
  // require_root checks `id -u`; the sandbox pretends to be root.
  writeExecutable(join(bin, 'id'), `#!/bin/sh\n[ "$1" = "-u" ] && { echo 0; exit 0; }\nexit 0\n`)

  return {
    dir,
    bin,
    home,
    state,
    units,
    calls,
    deployPath,
    daemonJson: join(dir, 'daemon.json'),
    diskScript: join(dir, 'confidentscan-disk-check.sh'),
    logrotate: join(dir, 'logrotate-confidentscan'),
  }
}

function runLogs(sandbox: Sandbox, extraEnv: Record<string, string> = {}) {
  return spawnSync(
    'bash',
    [scriptPath, '--step', 'logs', '--dry-run', 'false', '--deploy-path', sandbox.deployPath],
    {
      encoding: 'utf8',
      env: {
        PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
        HOME: sandbox.home,
        CALLS: sandbox.calls,
        SYSTEMCTL_STATE: sandbox.state,
        SYSTEMD_UNIT_DIR: sandbox.units,
        DOCKER_DAEMON_JSON: sandbox.daemonJson,
        DISK_CHECK_SCRIPT: sandbox.diskScript,
        LOGROTATE_CONF: sandbox.logrotate,
        DEPLOY_PATH: sandbox.deployPath,
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        ...extraEnv,
      },
    },
  )
}

const restartCount = (sandbox: Sandbox) =>
  readFileSync(sandbox.calls, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('systemctl restart docker')).length

describe.skipIf(!hasBash)('logs module behaviour', () => {
  it('writes daemon.json and restarts docker on the first run', () => {
    const sandbox = makeSandbox()
    const result = runLogs(sandbox)

    expect(result.status).toBe(0)
    expect(readFileSync(sandbox.daemonJson, 'utf8')).toBe(expectedDaemonJson)
    expect(restartCount(sandbox)).toBe(1)
    expect(result.stdout).toContain('ротация логов Docker, время и мониторинг диска настроены')
  })

  it('is a no-op on the second run and does not restart docker', () => {
    const sandbox = makeSandbox()
    expect(runLogs(sandbox).status).toBe(0)
    const before = readFileSync(sandbox.daemonJson, 'utf8')

    const second = runLogs(sandbox)
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('перезапуск docker не требуется')
    expect(readFileSync(sandbox.daemonJson, 'utf8')).toBe(before)
    // Docker must not be restarted again when nothing changed.
    expect(restartCount(sandbox)).toBe(1)
  })

  it('rewrites daemon.json and restarts docker when the rotation values change', () => {
    const sandbox = makeSandbox()
    expect(runLogs(sandbox).status).toBe(0)
    expect(restartCount(sandbox)).toBe(1)

    const result = runLogs(sandbox, { LOG_MAX_SIZE: '20m', LOG_MAX_FILE: '5' })
    expect(result.status).toBe(0)
    expect(restartCount(sandbox)).toBe(2)
    const written = JSON.parse(readFileSync(sandbox.daemonJson, 'utf8')) as {
      'log-opts': { 'max-size': string; 'max-file': string }
    }
    expect(written['log-opts']['max-size']).toBe('20m')
    expect(written['log-opts']['max-file']).toBe('5')
  })

  it('installs and enables the disk check timer and script', () => {
    const sandbox = makeSandbox()
    expect(runLogs(sandbox).status).toBe(0)

    expect(existsSync(sandbox.diskScript)).toBe(true)
    expect(statSync(sandbox.diskScript).mode & 0o777).toBe(0o755)
    expect(existsSync(join(sandbox.units, 'confidentscan-disk-check.service'))).toBe(true)
    expect(existsSync(join(sandbox.units, 'confidentscan-disk-check.timer'))).toBe(true)
    expect(existsSync(join(sandbox.state, 'confidentscan-disk-check.timer.enabled'))).toBe(true)
    expect(existsSync(join(sandbox.state, 'confidentscan-disk-check.timer.active'))).toBe(true)
  })

  it('raises an alert when the disk usage reaches the threshold', () => {
    const sandbox = makeSandbox()
    expect(runLogs(sandbox).status).toBe(0)

    const env = { PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`, CALLS: sandbox.calls }
    const ok = spawnSync('bash', [sandbox.diskScript], {
      encoding: 'utf8',
      env: { ...env, FAKE_DF_USAGE: '10' },
    })
    expect(ok.status).toBe(0)

    const alert = spawnSync('bash', [sandbox.diskScript], {
      encoding: 'utf8',
      env: { ...env, FAKE_DF_USAGE: '95' },
    })
    expect(alert.status).toBe(1)
    expect(readFileSync(sandbox.calls, 'utf8')).toContain('logger -t confidentscan-disk')
  })

  it('alerts instead of silently exiting when the df output is not numeric', () => {
    const sandbox = makeSandbox()
    expect(runLogs(sandbox).status).toBe(0)

    const env = { PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`, CALLS: sandbox.calls }
    const result = spawnSync('bash', [sandbox.diskScript], {
      encoding: 'utf8',
      env: { ...env, FAKE_DF_USAGE: 'N/A' },
    })
    expect(result.status).toBe(1)
    expect(readFileSync(sandbox.calls, 'utf8')).toContain('logger -t confidentscan-disk')
  })

  it('still logs the alert when df itself fails under set -e/pipefail', () => {
    const sandbox = makeSandbox()
    expect(runLogs(sandbox).status).toBe(0)

    const env = { PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`, CALLS: sandbox.calls }
    const result = spawnSync('bash', [sandbox.diskScript], {
      encoding: 'utf8',
      env: { ...env, FAKE_DF_FAIL: '1' },
    })
    // The script must reach the numeric guard and alert, not die silently in the
    // command substitution.
    expect(result.status).toBe(1)
    expect(readFileSync(sandbox.calls, 'utf8')).toContain('logger -t confidentscan-disk')
  })

  it('rejects an out-of-range or non-numeric threshold without writing anything', () => {
    for (const bad of ['0', '101', 'abc', '50%']) {
      const sandbox = makeSandbox()
      const result = runLogs(sandbox, { DISK_USAGE_THRESHOLD: bad })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('DISK_USAGE_THRESHOLD')
      expect(existsSync(sandbox.daemonJson)).toBe(false)
      expect(restartCount(sandbox)).toBe(0)
    }
  })

  it('rejects an invalid log rotation value before touching daemon.json', () => {
    const badSize = makeSandbox()
    const sizeResult = runLogs(badSize, { LOG_MAX_SIZE: '10m"' })
    expect(sizeResult.status).not.toBe(0)
    expect(sizeResult.stderr).toContain('LOG_MAX_SIZE')
    expect(existsSync(badSize.daemonJson)).toBe(false)

    const badFile = makeSandbox()
    const fileResult = runLogs(badFile, { LOG_MAX_FILE: '0' })
    expect(fileResult.status).not.toBe(0)
    expect(fileResult.stderr).toContain('LOG_MAX_FILE')
    expect(existsSync(badFile.daemonJson)).toBe(false)
  })

  it('rejects a DISK_PATH that could inject commands into the generated script', () => {
    for (const bad of ['/"; echo INJECTED; "', 'relative/path', '/var/run/a"b']) {
      const sandbox = makeSandbox()
      const result = runLogs(sandbox, { DISK_PATH: bad })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('DISK_PATH')
      // Nothing is written, so the injection never reaches the root timer.
      expect(existsSync(sandbox.diskScript)).toBe(false)
      expect(existsSync(sandbox.daemonJson)).toBe(false)
    }
  })

  it('accepts a safe absolute DISK_PATH', () => {
    const sandbox = makeSandbox()
    const result = runLogs(sandbox, { DISK_PATH: '/var/lib/docker' })
    expect(result.status).toBe(0)
    expect(readFileSync(sandbox.diskScript, 'utf8')).toContain('path="/var/lib/docker"')
  })

  it('accepts the boundary thresholds', () => {
    for (const good of ['1', '100']) {
      const sandbox = makeSandbox()
      const result = runLogs(sandbox, { DISK_USAGE_THRESHOLD: good })
      expect(result.status).toBe(0)
      expect(existsSync(sandbox.daemonJson)).toBe(true)
    }
  })

  it('preserves existing daemon.json keys and only adds the rotation settings', () => {
    const sandbox = makeSandbox()
    writeFileSync(
      sandbox.daemonJson,
      JSON.stringify({ 'registry-mirrors': ['https://mirror.example'], 'live-restore': true }),
    )

    const result = runLogs(sandbox)
    expect(result.status).toBe(0)
    const merged = JSON.parse(readFileSync(sandbox.daemonJson, 'utf8')) as Record<string, unknown>
    expect(merged['registry-mirrors']).toEqual(['https://mirror.example'])
    expect(merged['live-restore']).toBe(true)
    expect(merged['log-driver']).toBe('json-file')
    expect(merged['log-opts']).toEqual({ 'max-size': '10m', 'max-file': '3' })
    expect(restartCount(sandbox)).toBe(1)
  })

  it('is a no-op after merging into a pre-existing config', () => {
    const sandbox = makeSandbox()
    writeFileSync(sandbox.daemonJson, JSON.stringify({ 'live-restore': true }))
    expect(runLogs(sandbox).status).toBe(0)

    const second = runLogs(sandbox)
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('перезапуск docker не требуется')
    expect(restartCount(sandbox)).toBe(1)
  })

  it('does not rewrite an equivalently-configured daemon.json in another format', () => {
    const sandbox = makeSandbox()
    // Same settings, different key order and compact formatting.
    writeFileSync(
      sandbox.daemonJson,
      '{"log-opts":{"max-file":"3","max-size":"10m"},"log-driver":"json-file"}\n',
    )

    const result = runLogs(sandbox)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('перезапуск docker не требуется')
    expect(restartCount(sandbox)).toBe(0)
  })

  it('refuses to clobber an invalid daemon.json', () => {
    const sandbox = makeSandbox()
    writeFileSync(sandbox.daemonJson, '{ not valid json')

    const result = runLogs(sandbox)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('не удалось объединить')
    expect(readFileSync(sandbox.daemonJson, 'utf8')).toBe('{ not valid json')
    expect(restartCount(sandbox)).toBe(0)
  })

  it('does not touch anything in dry-run mode', () => {
    const sandbox = makeSandbox()
    const result = spawnSync(
      'bash',
      [scriptPath, '--step', 'logs', '--dry-run', 'true', '--deploy-path', sandbox.deployPath],
      {
        encoding: 'utf8',
        env: {
          PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
          HOME: sandbox.home,
          CALLS: sandbox.calls,
          SYSTEMCTL_STATE: sandbox.state,
          SYSTEMD_UNIT_DIR: sandbox.units,
          DOCKER_DAEMON_JSON: sandbox.daemonJson,
          DISK_CHECK_SCRIPT: sandbox.diskScript,
          LOGROTATE_CONF: sandbox.logrotate,
          DEPLOY_PATH: sandbox.deployPath,
          PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        },
      },
    )
    expect(result.status).toBe(0)
    expect(existsSync(sandbox.daemonJson)).toBe(false)
    expect(existsSync(sandbox.diskScript)).toBe(false)
    expect(restartCount(sandbox)).toBe(0)
  })
})
