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

// The provisioning script is bash-only, so the behavioural test runs it only
// where bash is available (the CI test cube uses node:22-alpine without bash).
const hasBash = spawnSync('bash', ['--version']).status === 0

const scriptPath = join(repoRoot, 'infra/provision/provision.sh')

interface Sandbox {
  dir: string
  bin: string
  home: string
  state: string
  units: string
  calls: string
  certbotStub: string
  letsencrypt: string
  webroot: string
  renewHook: string
  siteAvailable: string
  siteEnabled: string
}

const writeExecutable = (path: string, content: string) => {
  writeFileSync(path, content)
  chmodSync(path, 0o755)
}

const certbotStub = `#!/bin/sh
echo "certbot $*" >> "$CALLS"
case "$1" in
  certonly)
    domain=""
    prev=""
    for a in "$@"; do
      [ "$prev" = "-d" ] && domain="$a"
      prev="$a"
    done
    dir="$LETSENCRYPT_LIVE_DIR/$domain"
    mkdir -p "$dir"
    printf 'certificate' > "$dir/fullchain.pem"
    printf 'key' > "$dir/privkey.pem"
    exit 0 ;;
esac
exit 0
`

// Builds an isolated sandbox with fake system tools on PATH and every managed
// path redirected under the sandbox directory, so the real /etc is never touched.
function makeSandbox(options: { certbotMissing?: boolean; nginxMissing?: boolean } = {}): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'tls-behaviour-'))
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  const state = join(dir, 'state')
  const units = join(dir, 'units')
  const letsencrypt = join(dir, 'letsencrypt')
  const webroot = join(dir, 'webroot')
  for (const path of [bin, home, state, units, letsencrypt, webroot]) {
    mkdirSync(path, { recursive: true })
  }
  const calls = join(dir, 'calls')
  writeFileSync(calls, '')

  const certbotStubPath = join(dir, 'certbot.stub')
  writeExecutable(certbotStubPath, certbotStub)
  if (!options.certbotMissing) {
    writeExecutable(join(bin, 'certbot'), certbotStub)
  }

  writeExecutable(
    join(bin, 'apt-get'),
    `#!/bin/sh
echo "apt-get $*" >> "$CALLS"
case "$*" in
  *certbot*) cp "$CERTBOT_STUB" "$FAKE_BIN/certbot"; chmod +x "$FAKE_BIN/certbot" ;;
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
  cat)
    case "$1" in
      certbot.timer|nginx.service|docker.service) exit 0 ;;
    esac
    [ -f "$SYSTEMD_UNIT_DIR/$1" ] && exit 0 || exit 1 ;;
  is-enabled) [ -f "$SYSTEMCTL_STATE/$1.enabled" ] && exit 0 || exit 1 ;;
  is-active) [ -f "$SYSTEMCTL_STATE/$1.active" ] && exit 0 || exit 1 ;;
  enable)
    [ "$1" = "--now" ] && shift
    : > "$SYSTEMCTL_STATE/$1.enabled"
    : > "$SYSTEMCTL_STATE/$1.active"
    exit 0 ;;
  reload) : > "$SYSTEMCTL_STATE/$1.active"; exit 0 ;;
  *) exit 0 ;;
esac
`,
  )

  writeExecutable(
    join(bin, 'getent'),
    `#!/bin/sh
echo "getent $*" >> "$CALLS"
[ -n "\${FAKE_GETENT_EMPTY:-}" ] && exit 2
case "$1" in
  ahostsv4) echo "203.0.113.10 STREAM $2"; exit 0 ;;
esac
exit 2
`,
  )

  writeExecutable(
    join(bin, 'hostname'),
    `#!/bin/sh
[ "$1" = "-I" ] && { echo "203.0.113.10"; exit 0; }
echo sandbox
exit 0
`,
  )

  writeExecutable(join(bin, 'ip'), '#!/bin/sh\nexit 0\n')

  writeExecutable(
    join(bin, 'openssl'),
    `#!/bin/sh
echo "openssl $*" >> "$CALLS"
file=""
prev=""
for a in "$@"; do
  [ "$prev" = "-in" ] && file="$a"
  prev="$a"
done
[ -n "$file" ] && [ -s "$file" ] && exit 0
exit 1
`,
  )

  writeExecutable(
    join(bin, 'curl'),
    `#!/bin/sh
echo "curl $*" >> "$CALLS"
for a in "$@"; do
  case "$a" in
    http://*) [ -n "\${FAKE_CURL_FAIL_HTTP:-}" ] && exit 7 ;;
    https://*) [ -n "\${FAKE_CURL_FAIL_HTTPS:-}" ] && exit 7 ;;
  esac
done
exit 0
`,
  )

  if (!options.nginxMissing) {
    writeExecutable(join(bin, 'nginx'), '#!/bin/sh\nexit 0\n')
  }
  // require_root checks `id -u`; the sandbox pretends to be root.
  writeExecutable(join(bin, 'id'), `#!/bin/sh\n[ "$1" = "-u" ] && { echo 0; exit 0; }\nexit 0\n`)

  return {
    dir,
    bin,
    home,
    state,
    units,
    calls,
    certbotStub: certbotStubPath,
    letsencrypt,
    webroot,
    renewHook: join(dir, 'renew-hook.sh'),
    siteAvailable: join(dir, 'site-available.conf'),
    siteEnabled: join(dir, 'site-enabled.conf'),
  }
}

function runProvision(sandbox: Sandbox, step: string, extraEnv: Record<string, string> = {}) {
  return spawnSync(
    'bash',
    [scriptPath, '--step', step, '--dry-run', 'false', '--domain', 'app.example.com'],
    {
      encoding: 'utf8',
      env: {
        PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
        HOME: sandbox.home,
        CALLS: sandbox.calls,
        SYSTEMCTL_STATE: sandbox.state,
        SYSTEMD_UNIT_DIR: sandbox.units,
        FAKE_BIN: sandbox.bin,
        CERTBOT_STUB: sandbox.certbotStub,
        LETSENCRYPT_LIVE_DIR: sandbox.letsencrypt,
        TLS_WEBROOT: sandbox.webroot,
        CERTBOT_RENEW_HOOK: sandbox.renewHook,
        NGINX_SITE_AVAILABLE: sandbox.siteAvailable,
        NGINX_SITE_ENABLED: sandbox.siteEnabled,
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        ...extraEnv,
      },
    },
  )
}

const runTls = (sandbox: Sandbox, extraEnv: Record<string, string> = {}) =>
  runProvision(sandbox, 'tls', extraEnv)

const callCount = (sandbox: Sandbox, prefix: string) =>
  readFileSync(sandbox.calls, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith(prefix)).length

const certPath = (sandbox: Sandbox, file: string) =>
  join(sandbox.letsencrypt, 'app.example.com', file)

describe.skipIf(!hasBash)('tls module behaviour', () => {
  it('issues the certificate and enables HTTPS with HSTS on the first run', () => {
    const sandbox = makeSandbox()
    const result = runTls(sandbox)

    expect(result.status).toBe(0)
    expect(existsSync(certPath(sandbox, 'fullchain.pem'))).toBe(true)
    expect(existsSync(certPath(sandbox, 'privkey.pem'))).toBe(true)

    const site = readFileSync(sandbox.siteAvailable, 'utf8')
    expect(site).toContain('listen 443 ssl;')
    expect(site).toContain('return 301 https://$host$request_uri;')
    expect(site).toContain('Strict-Transport-Security')
    expect(site).toContain('location /.well-known/acme-challenge/')

    expect(existsSync(sandbox.renewHook)).toBe(true)
    expect(statSync(sandbox.renewHook).mode & 0o777).toBe(0o755)
    expect(readFileSync(sandbox.renewHook, 'utf8')).toContain('systemctl reload nginx')

    expect(existsSync(join(sandbox.state, 'certbot.timer.enabled'))).toBe(true)
    expect(existsSync(join(sandbox.state, 'certbot.timer.active'))).toBe(true)
    expect(result.stdout).toContain('настроены')
  })

  it('is a no-op on the second run and never reissues the certificate', () => {
    const sandbox = makeSandbox()
    expect(runTls(sandbox).status).toBe(0)
    const siteBefore = readFileSync(sandbox.siteAvailable, 'utf8')

    const second = runTls(sandbox)
    expect(second.status).toBe(0)
    expect(second.stdout).toContain('уже действителен')
    expect(second.stdout).toContain('HSTS уже включён')
    // The certificate must be issued exactly once across both runs.
    expect(callCount(sandbox, 'certbot certonly')).toBe(1)
    expect(readFileSync(sandbox.siteAvailable, 'utf8')).toBe(siteBefore)
  })

  it('fails the precheck without mutating when DNS does not resolve', () => {
    const sandbox = makeSandbox()
    const result = runTls(sandbox, { FAKE_GETENT_EMPTY: '1' })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('не разрешается')
    expect(existsSync(sandbox.siteAvailable)).toBe(false)
    expect(existsSync(certPath(sandbox, 'fullchain.pem'))).toBe(false)
    expect(callCount(sandbox, 'certbot certonly')).toBe(0)
  })

  it('fails when port 80 is unreachable for ACME HTTP-01', () => {
    const sandbox = makeSandbox()
    const result = runTls(sandbox, { FAKE_CURL_FAIL_HTTP: '1' })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('порт 80')
    expect(existsSync(certPath(sandbox, 'fullchain.pem'))).toBe(false)
    expect(callCount(sandbox, 'certbot certonly')).toBe(0)
  })

  it('does not enable HSTS when HTTPS cannot be verified', () => {
    const sandbox = makeSandbox()
    const result = runTls(sandbox, { FAKE_CURL_FAIL_HTTPS: '1' })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('HSTS не включается')
    expect(existsSync(certPath(sandbox, 'fullchain.pem'))).toBe(true)
    expect(readFileSync(sandbox.siteAvailable, 'utf8')).not.toContain('Strict-Transport-Security')
  })

  it('does not write HSTS before verifying HTTPS when the certificate is already valid', () => {
    const sandbox = makeSandbox()
    // Pre-seed a valid certificate and a site without HSTS.
    const certDir = join(sandbox.letsencrypt, 'app.example.com')
    mkdirSync(certDir, { recursive: true })
    writeFileSync(join(certDir, 'fullchain.pem'), 'certificate')
    writeFileSync(join(certDir, 'privkey.pem'), 'key')
    writeFileSync(sandbox.siteAvailable, 'server { listen 80; server_name app.example.com; }\n')

    const result = runTls(sandbox, { FAKE_CURL_FAIL_HTTPS: '1' })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('HSTS не включается')
    // The certificate already exists, so it must not be reissued.
    expect(callCount(sandbox, 'certbot certonly')).toBe(0)
    // The site must not gain the HSTS header before HTTPS is verified.
    expect(readFileSync(sandbox.siteAvailable, 'utf8')).not.toContain('Strict-Transport-Security')
  })

  it('installs certbot when it is missing', () => {
    const sandbox = makeSandbox({ certbotMissing: true })
    const result = runTls(sandbox)

    expect(result.status).toBe(0)
    expect(readFileSync(sandbox.calls, 'utf8')).toContain('apt-get install -y certbot')
    expect(existsSync(certPath(sandbox, 'fullchain.pem'))).toBe(true)
  })

  it('fails with a clear error when the nginx step has not been run', () => {
    const sandbox = makeSandbox({ nginxMissing: true })
    const result = runTls(sandbox)

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('нужен системный Nginx')
    expect(existsSync(sandbox.siteAvailable)).toBe(false)
    expect(existsSync(certPath(sandbox, 'fullchain.pem'))).toBe(false)
    expect(callCount(sandbox, 'certbot certonly')).toBe(0)
  })

  it('rejects an invalid domain without touching the server', () => {
    const sandbox = makeSandbox()
    const result = spawnSync(
      'bash',
      [scriptPath, '--step', 'tls', '--dry-run', 'false', '--domain', 'bad domain'],
      {
        encoding: 'utf8',
        env: {
          PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
          CALLS: sandbox.calls,
          NGINX_SITE_AVAILABLE: sandbox.siteAvailable,
          NGINX_SITE_ENABLED: sandbox.siteEnabled,
          PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        },
      },
    )

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('недопустимый домен')
    expect(existsSync(sandbox.siteAvailable)).toBe(false)
  })
})

describe.skipIf(!hasBash)('nginx module does not enable HSTS on its own', () => {
  const seedCertificate = (sandbox: Sandbox) => {
    const certDir = join(sandbox.letsencrypt, 'app.example.com')
    mkdirSync(certDir, { recursive: true })
    writeFileSync(join(certDir, 'fullchain.pem'), 'certificate')
    writeFileSync(join(certDir, 'privkey.pem'), 'key')
  }

  it('renders the TLS block without HSTS when the certificate is valid but HSTS is absent', () => {
    const sandbox = makeSandbox()
    seedCertificate(sandbox)

    const result = runProvision(sandbox, 'nginx')

    expect(result.status).toBe(0)
    const site = readFileSync(sandbox.siteAvailable, 'utf8')
    expect(site).toContain('listen 443 ssl;')
    // HSTS is added only by the tls step after it verifies HTTPS.
    expect(site).not.toContain('Strict-Transport-Security')
  })

  it('preserves an HSTS header that is already in the config', () => {
    const sandbox = makeSandbox()
    seedCertificate(sandbox)
    writeFileSync(
      sandbox.siteAvailable,
      [
        'server {',
        '    listen 443 ssl;',
        '    server_name app.example.com;',
        '    add_header Strict-Transport-Security "max-age=31536000" always;',
        '}',
      ].join('\n'),
    )

    const result = runProvision(sandbox, 'nginx')

    expect(result.status).toBe(0)
    expect(readFileSync(sandbox.siteAvailable, 'utf8')).toContain('Strict-Transport-Security')
  })
})
