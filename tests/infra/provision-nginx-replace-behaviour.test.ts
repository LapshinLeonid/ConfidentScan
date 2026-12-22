import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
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
const domain = 'confidentscan.ru'

const writeExecutable = (path: string, content: string) => {
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

// A vhost that mimics the provisioning output: generation marker plus an HTTP
// server block for the requested domain.
const generatedVhost = (
  serverName: string,
  port: number,
) => `# Сгенерировано infra/provision/provision.sh (шаг nginx). Ручные правки
# перезаписываются; эталон — docs/infra/nginx-vds.conf.example.
server {
    listen 80;
    server_name ${serverName};

    location / {
        proxy_pass http://127.0.0.1:${port};
    }
}
`

const foreignVhost = (serverName: string, port: number) => `server {
    listen 80;
    server_name ${serverName};

    location / {
        proxy_pass http://127.0.0.1:${port};
    }
}
`

interface NginxSandbox {
  dir: string
  bin: string
  sitesDir: string
  sitesEnabledDir: string
  backupDir: string
  calls: string
  reloadMark: string
  targetSite: string
  conflictSite: string
  conflictLink: string
  foreignSite: string
}

function makeNginxSandbox(): NginxSandbox {
  const dir = mkdtempSync(join(tmpdir(), 'nginx-replace-'))
  const bin = join(dir, 'bin')
  const sitesDir = join(dir, 'sites-available')
  const sitesEnabledDir = join(dir, 'sites-enabled')
  const backupDir = join(dir, 'backups')
  for (const path of [bin, sitesDir, sitesEnabledDir, backupDir]) {
    mkdirSync(path, { recursive: true })
  }
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')
  const reloadMark = join(dir, 'reload')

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
cmd="$1"
case "$cmd" in
  reload) [ -n "\${FAKE_RELOAD_FAIL:-}" ] && exit 1; : > "$RELOAD_MARK"; exit 0 ;;
  *) exit 0 ;;
esac
`,
  )
  writeExecutable(
    join(bin, 'id'),
    `#!/bin/sh\n[ "$1" = "-u" ] && { echo 0; exit 0; }\necho root\nexit 0\n`,
  )

  const conflictSite = join(sitesDir, 'confidentscan.conf')
  writeFileSync(conflictSite, generatedVhost(domain, 8080))
  const conflictLink = join(sitesEnabledDir, 'confidentscan.conf')
  symlinkSync(conflictSite, conflictLink)
  const foreignSite = join(sitesDir, 'emias-parser.conf')
  writeFileSync(foreignSite, foreignVhost('emias-parser.aynode.ru', 8080))
  const targetSite = join(sitesDir, 'ocr-reader.conf')

  return {
    dir,
    bin,
    sitesDir,
    sitesEnabledDir,
    backupDir,
    calls,
    reloadMark,
    targetSite,
    conflictSite,
    conflictLink,
    foreignSite,
  }
}

function runNginx(
  sandbox: NginxSandbox,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
): ReturnType<typeof spawnSync> {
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
      domain,
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
        CALLS: sandbox.calls,
        RELOAD_MARK: sandbox.reloadMark,
        NGINX_SITES_DIR: sandbox.sitesDir,
        NGINX_SITES_ENABLED_DIR: sandbox.sitesEnabledDir,
        NGINX_BACKUP_DIR: sandbox.backupDir,
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        RETRY_ATTEMPTS: '1',
        RETRY_DELAY: '0',
        ...extraEnv,
      },
    },
  )
}

const reloaded = (sandbox: NginxSandbox) => existsSync(sandbox.reloadMark)

describe.skipIf(!hasBash)('reader nginx vhost replacement behaviour', () => {
  it('refuses a conflicting vhost when the flag is absent, without changes', () => {
    const sandbox = makeNginxSandbox()
    const conflictBefore = readFileSync(sandbox.conflictSite, 'utf8')
    const result = runNginx(sandbox)

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('уже используется')
    expect(result.stderr).toContain('REPLACE_NGINX_VHOST')
    expect(readFileSync(sandbox.conflictSite, 'utf8')).toBe(conflictBefore)
    expect(existsSync(sandbox.conflictLink)).toBe(true)
    expect(existsSync(sandbox.targetSite)).toBe(false)
    expect(reloaded(sandbox)).toBe(false)
  })

  it('refuses a conflicting vhost when the flag is false, without changes', () => {
    const sandbox = makeNginxSandbox()
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'false'])

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('уже используется')
    expect(existsSync(sandbox.conflictSite)).toBe(true)
    expect(existsSync(sandbox.conflictLink)).toBe(true)
    expect(existsSync(sandbox.targetSite)).toBe(false)
    expect(reloaded(sandbox)).toBe(false)
  })

  it('prints a replacement plan in dry-run without touching files or reloading', () => {
    const sandbox = makeNginxSandbox()
    const conflictBefore = readFileSync(sandbox.conflictSite, 'utf8')
    const result = runNginx(sandbox, ['--dry-run', 'true', '--replace-nginx-vhost', 'true'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('конфликтующим vhost')
    expect(result.stdout).toContain('http://127.0.0.1:8081')
    expect(readFileSync(sandbox.conflictSite, 'utf8')).toBe(conflictBefore)
    expect(existsSync(sandbox.conflictLink)).toBe(true)
    expect(existsSync(sandbox.targetSite)).toBe(false)
    expect(reloaded(sandbox)).toBe(false)
  })

  it('replaces the conflicting vhost with the Reader vhost and keeps the foreign site', () => {
    const sandbox = makeNginxSandbox()
    const foreignBefore = readFileSync(sandbox.foreignSite, 'utf8')
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'true'])

    expect(result.status).toBe(0)
    expect(result.stderr).toBe('')
    const target = readFileSync(sandbox.targetSite, 'utf8')
    expect(target).toContain(`server_name ${domain};`)
    expect(target).toContain('proxy_pass http://127.0.0.1:8081;')
    // The erroneous vhost and its enabled symlink are gone; the foreign site is intact.
    expect(existsSync(sandbox.conflictSite)).toBe(false)
    expect(existsSync(sandbox.conflictLink)).toBe(false)
    expect(readFileSync(sandbox.foreignSite, 'utf8')).toBe(foreignBefore)
    expect(reloaded(sandbox)).toBe(true)
    // A backup of the replaced vhost is stored outside the Nginx include paths.
    const backups = readdirSync(sandbox.backupDir)
    expect(backups.some((name) => name.includes('conflict-confidentscan.conf'))).toBe(true)
  })

  it('refuses a conflicting vhost that also serves another domain', () => {
    const sandbox = makeNginxSandbox()
    writeFileSync(sandbox.conflictSite, generatedVhost(`${domain} other.example.com`, 8080))
    const before = readFileSync(sandbox.conflictSite, 'utf8')
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'true'])

    expect(result.status).not.toBe(0)
    expect(readFileSync(sandbox.conflictSite, 'utf8')).toBe(before)
    expect(existsSync(sandbox.targetSite)).toBe(false)
    expect(reloaded(sandbox)).toBe(false)
  })

  it('refuses an ambiguous vhost without the provisioning marker', () => {
    const sandbox = makeNginxSandbox()
    writeFileSync(sandbox.conflictSite, foreignVhost(domain, 8080))
    const before = readFileSync(sandbox.conflictSite, 'utf8')
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'true'])

    expect(result.status).not.toBe(0)
    expect(readFileSync(sandbox.conflictSite, 'utf8')).toBe(before)
    expect(existsSync(sandbox.targetSite)).toBe(false)
    expect(reloaded(sandbox)).toBe(false)
  })

  it('refuses when several vhosts serve the same domain', () => {
    const sandbox = makeNginxSandbox()
    const second = join(sandbox.sitesDir, 'confidentscan-copy.conf')
    writeFileSync(second, generatedVhost(domain, 8080))
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'true'])

    expect(result.status).not.toBe(0)
    expect(existsSync(sandbox.conflictSite)).toBe(true)
    expect(existsSync(second)).toBe(true)
    expect(existsSync(sandbox.targetSite)).toBe(false)
    expect(reloaded(sandbox)).toBe(false)
  })

  it('restores files and links when nginx -t fails', () => {
    const sandbox = makeNginxSandbox()
    const conflictBefore = readFileSync(sandbox.conflictSite, 'utf8')
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'true'], { FAKE_NGINX_FAIL: '1' })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('восстанавливаю исходные файлы')
    expect(readFileSync(sandbox.conflictSite, 'utf8')).toBe(conflictBefore)
    expect(existsSync(sandbox.conflictLink)).toBe(true)
    expect(existsSync(sandbox.targetSite)).toBe(false)
  })

  it('restores files and links when the reload fails', () => {
    const sandbox = makeNginxSandbox()
    const conflictBefore = readFileSync(sandbox.conflictSite, 'utf8')
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'true'], { FAKE_RELOAD_FAIL: '1' })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('восстанавливаю исходные файлы')
    expect(readFileSync(sandbox.conflictSite, 'utf8')).toBe(conflictBefore)
    expect(existsSync(sandbox.conflictLink)).toBe(true)
    expect(existsSync(sandbox.targetSite)).toBe(false)
  })

  it('is idempotent: a second run does not duplicate or break the vhost', () => {
    const sandbox = makeNginxSandbox()
    const first = runNginx(sandbox, ['--replace-nginx-vhost', 'true'])
    expect(first.status).toBe(0)
    const afterFirst = readFileSync(sandbox.targetSite, 'utf8')

    rmSync(sandbox.reloadMark, { force: true })
    const second = runNginx(sandbox, ['--replace-nginx-vhost', 'true'])
    expect(second.status).toBe(0)
    expect(readFileSync(sandbox.targetSite, 'utf8')).toBe(afterFirst)
    expect(existsSync(sandbox.conflictSite)).toBe(false)
    expect(readdirSync(sandbox.sitesDir).filter((name) => name.endsWith('.conf')).length).toBe(2)
  })

  it('rejects an invalid value for the flag', () => {
    const sandbox = makeNginxSandbox()
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'maybe'])

    expect(result.status).toBe(2)
    expect(result.stderr).toContain('неверное значение')
  })

  it('does not bypass Reader isolation checks even with the flag enabled', () => {
    const sandbox = makeNginxSandbox()
    const result = runNginx(sandbox, ['--replace-nginx-vhost', 'true'], {
      NGINX_SITE_NAME: 'confidentscan',
    })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('имя сайта Reader совпадает')
    expect(existsSync(sandbox.targetSite)).toBe(false)
    expect(reloaded(sandbox)).toBe(false)
  })

  it('does not turn the new flag into a FORCE_OVERWRITE of the deploy .env', () => {
    const sandbox = makeDeploydirSandbox()
    const first = runDeploydir(sandbox, ['--replace-nginx-vhost', 'true', '--image-tag', '1.2.3'])
    expect(first.status).toBe(0)
    const second = runDeploydir(sandbox, ['--replace-nginx-vhost', 'true', '--image-tag', '9.9.9'])
    expect(second.status).toBe(0)
    expect(readFileSync(join(sandbox.deployPath, '.env'), 'utf8')).toContain('IMAGE_TAG=1.2.3')
  })
})

interface DeploydirSandbox {
  dir: string
  deployPath: string
  composeSource: string
  envExample: string
}

function makeDeploydirSandbox(): DeploydirSandbox {
  const dir = mkdtempSync(join(tmpdir(), 'nginx-replace-deploydir-'))
  const composeSource = join(dir, 'compose.ocr-reader.yaml')
  const envExample = join(dir, '.env.ocr-reader.example')
  writeFileSync(composeSource, 'services:\n  web:\n    image: reader\n')
  writeFileSync(envExample, '# example\nIMAGE_NAME=cr.yandex/test/ocr-reader\nIMAGE_TAG=\n')
  return { dir, deployPath: join(dir, 'deploy'), composeSource, envExample }
}

function runDeploydir(
  sandbox: DeploydirSandbox,
  args: string[] = [],
): ReturnType<typeof spawnSync> {
  const currentUser = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()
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
