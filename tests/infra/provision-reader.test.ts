import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

// The provisioning script is bash-only, so the behavioural test runs it only
// where bash is available (the CI test cube uses node:22-alpine without bash).
const hasBash = spawnSync('bash', ['--version']).status === 0

const scriptPath = join(repoRoot, 'infra/provision/provision.sh')
const currentUser = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()

const writeExecutable = (path: string, content: string) => {
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

const mode = (path: string) => statSync(path).mode & 0o777

interface DeploydirSandbox {
  dir: string
  deployPath: string
  composeSource: string
  envExample: string
}

function makeDeploydirSandbox(): DeploydirSandbox {
  const dir = mkdtempSync(join(tmpdir(), 'reader-deploydir-'))
  const composeSource = join(dir, 'compose.ocr-reader.yaml')
  const envExample = join(dir, '.env.ocr-reader.example')
  writeFileSync(composeSource, 'services:\n  web:\n    image: reader\n')
  writeFileSync(envExample, '# example\nIMAGE_NAME=cr.yandex/test/ocr-reader\nIMAGE_TAG=\n')
  return { dir, deployPath: join(dir, 'deploy'), composeSource, envExample }
}

function runReaderDeploydir(sandbox: DeploydirSandbox, args: string[] = []) {
  return spawnSync(
    'bash',
    [
      scriptPath,
      '--step',
      'deploydir',
      '--profile',
      'reader',
      '--deploy-user',
      currentUser,
      '--deploy-path',
      sandbox.deployPath,
      '--compose-source',
      sandbox.composeSource,
      '--env-example',
      sandbox.envExample,
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
      },
    },
  )
}

describe.skipIf(!hasBash)('reader deploydir module behaviour', () => {
  it('creates only the Reader directory and files without a known_hosts', () => {
    const sandbox = makeDeploydirSandbox()
    const result = runReaderDeploydir(sandbox, ['--dry-run', 'false', '--image-tag', '1.2.3'])
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)

    expect(mode(sandbox.deployPath)).toBe(0o750)
    expect(mode(join(sandbox.deployPath, 'compose.yaml'))).toBe(0o644)
    expect(mode(join(sandbox.deployPath, '.env'))).toBe(0o600)
    // Reader must not introduce its own known_hosts or change SSH policy.
    expect(existsSync(join(sandbox.deployPath, 'known_hosts'))).toBe(false)

    const env = readFileSync(join(sandbox.deployPath, '.env'), 'utf8')
    expect(env).toContain('IMAGE_NAME=cr.yandex/test/ocr-reader')
    expect(env).toContain('IMAGE_TAG=1.2.3')
  })

  it('keeps the existing Reader .env on a second run', () => {
    const sandbox = makeDeploydirSandbox()
    runReaderDeploydir(sandbox, ['--dry-run', 'false', '--image-tag', '1.2.3'])
    const second = runReaderDeploydir(sandbox, ['--dry-run', 'false', '--image-tag', '9.9.9'])
    expect(second.status).toBe(0)
    expect(readFileSync(join(sandbox.deployPath, '.env'), 'utf8')).toContain('IMAGE_TAG=1.2.3')
  })

  it('refuses to run a medical-only step for the Reader profile', () => {
    const sandbox = makeDeploydirSandbox()
    const result = spawnSync(
      'bash',
      [scriptPath, '--step', 'testdata', '--profile', 'reader', '--dry-run', 'true'],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '',
          PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        },
      },
    )
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('недоступен для профиля')
  })
})

interface NginxSandbox {
  dir: string
  bin: string
  sitesDir: string
  sitesEnabledDir: string
  calls: string
  readerSite: string
  medicalSite: string
}

function makeNginxSandbox(): NginxSandbox {
  const dir = mkdtempSync(join(tmpdir(), 'reader-nginx-'))
  const bin = join(dir, 'bin')
  const sitesDir = join(dir, 'sites-available')
  const sitesEnabledDir = join(dir, 'sites-enabled')
  for (const path of [bin, sitesDir, sitesEnabledDir]) {
    mkdirSync(path, { recursive: true })
  }
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')

  writeExecutable(
    join(bin, 'nginx'),
    `#!/bin/sh
echo "nginx $*" >> "$CALLS"
case "$*" in
  -t*) [ -n "\${FAKE_NGINX_FAIL:-}" ] && exit 1; exit 0 ;;
esac
exit 0
`,
  )
  writeExecutable(
    join(bin, 'systemctl'),
    `#!/bin/sh
echo "systemctl $*" >> "$CALLS"
cmd="$1"; shift
case "$cmd" in
  reload) : > "$RELOAD_MARK"; exit 0 ;;
  *) exit 0 ;;
esac
`,
  )
  writeExecutable(
    join(bin, 'id'),
    `#!/bin/sh\n[ "$1" = "-u" ] && { echo 0; exit 0; }\necho root\nexit 0\n`,
  )

  const medicalSite = join(sitesDir, 'confidentscan.conf')
  writeFileSync(medicalSite, 'server {\n    server_name app.example.com;\n}\n')
  const readerSite = join(sitesDir, 'ocr-reader.conf')
  writeFileSync(readerSite, '# previous reader vhost\n')

  return { dir, bin, sitesDir, sitesEnabledDir, calls, readerSite, medicalSite }
}

function runReaderNginx(sandbox: NginxSandbox, extraEnv: Record<string, string> = {}) {
  return spawnSync(
    'bash',
    [
      scriptPath,
      '--step',
      'nginx',
      '--profile',
      'reader',
      '--dry-run',
      'false',
      '--domain',
      'reader.example.com',
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
        CALLS: sandbox.calls,
        RELOAD_MARK: join(sandbox.dir, 'reload'),
        NGINX_SITES_DIR: sandbox.sitesDir,
        NGINX_SITES_ENABLED_DIR: sandbox.sitesEnabledDir,
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        ...extraEnv,
      },
    },
  )
}

describe.skipIf(!hasBash)('reader nginx module behaviour', () => {
  it('renders its own vhost on 127.0.0.1:8081 without touching the medical site', () => {
    const sandbox = makeNginxSandbox()
    const medicalBefore = readFileSync(sandbox.medicalSite, 'utf8')
    const result = runReaderNginx(sandbox)

    expect(result.status).toBe(0)
    const readerSite = readFileSync(sandbox.readerSite, 'utf8')
    expect(readerSite).toContain('server_name reader.example.com;')
    expect(readerSite).toContain('proxy_pass http://127.0.0.1:8081;')
    // The Medical Parser vhost must not be modified or disabled.
    expect(readFileSync(sandbox.medicalSite, 'utf8')).toBe(medicalBefore)
    expect(readFileSync(sandbox.calls, 'utf8')).toContain('systemctl reload nginx')
  })

  it('restores the previous Reader vhost and skips reload when the config is invalid', () => {
    const sandbox = makeNginxSandbox()
    const result = runReaderNginx(sandbox, { FAKE_NGINX_FAIL: '1' })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('восстанавливаю предыдущий vhost')
    expect(readFileSync(sandbox.readerSite, 'utf8')).toBe('# previous reader vhost\n')
    expect(existsSync(join(sandbox.dir, 'reload'))).toBe(false)
  })

  it('refuses a Reader domain already used by the medical vhost', () => {
    const sandbox = makeNginxSandbox()
    const result = spawnSync(
      'bash',
      [
        scriptPath,
        '--step',
        'nginx',
        '--profile',
        'reader',
        '--dry-run',
        'false',
        '--domain',
        'app.example.com',
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
          CALLS: sandbox.calls,
          NGINX_SITES_DIR: sandbox.sitesDir,
          NGINX_SITES_ENABLED_DIR: sandbox.sitesEnabledDir,
          PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        },
      },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('уже используется')
    expect(readFileSync(sandbox.readerSite, 'utf8')).toBe('# previous reader vhost\n')
  })
})
