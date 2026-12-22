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

import { readRepoFile as read, repoRoot } from '../helpers/paths.ts'

const ci = read('.sourcecraft/ci.yaml')
const provisionScript = read('infra/provision/provision.sh')
const provisionRunner = read('infra/provision/remote-provision.sh')

// Collapse whitespace so assertions do not depend on indentation or line breaks.
const normalizedScript = provisionScript.replace(/\s+/g, ' ')
const normalizedRunner = provisionRunner.replace(/\s+/g, ' ')

// The provisioning script is bash-only (arrays, `set -o pipefail`), so the
// behavioural test runs it only where bash is available (for example on a
// developer machine). The CI test cube uses `node:22-alpine`, which has no
// bash, so the test is skipped there instead of failing.
const hasBash = spawnSync('bash', ['--version']).status === 0

const scriptPath = join(repoRoot, 'infra/provision/provision.sh')
const currentUser = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim()

const moduleDeploydir = provisionScript.slice(
  provisionScript.indexOf('module_deploydir()'),
  provisionScript.indexOf('module_nginx()'),
)

interface Sandbox {
  dir: string
  bin: string
  deployPath: string
  composeSource: string
  envExample: string
}

// Builds an isolated sandbox with a fake `ssh-keyscan` on PATH so the module
// collects host keys without a real SSH server.
function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'deploydir-behaviour-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'ssh-keyscan'),
    `#!/bin/sh
printf '%s ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITESTKEY test\\n' localhost
`,
  )
  chmodSync(join(bin, 'ssh-keyscan'), 0o755)

  const deployPath = join(dir, 'deploy')
  const composeSource = join(dir, 'compose.yaml')
  const envExample = join(dir, '.env.example')
  writeFileSync(composeSource, 'services:\n  web:\n    image: test\n')
  writeFileSync(envExample, '# example\nIMAGE_NAME=cr.yandex/test/confidentscan-ocr\nIMAGE_TAG=\n')
  return { dir, bin, deployPath, composeSource, envExample }
}

function runDeploydir(sandbox: Sandbox, args: string[] = []) {
  return spawnSync(
    'bash',
    [
      scriptPath,
      '--step',
      'deploydir',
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
        PATH: `${sandbox.bin}:${process.env.PATH ?? ''}`,
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
      },
    },
  )
}

const mode = (path: string) => statSync(path).mode & 0o777

describe('infra/provision/provision.sh deploydir module', () => {
  it('creates the deploy directory with 750 permissions', () => {
    expect(normalizedScript).toContain('ensure_deploy_dir()')
    expect(normalizedScript).toContain('mkdir -p "$DEPLOY_PATH"')
    expect(normalizedScript).toContain('chmod 750 "$DEPLOY_PATH"')
  })

  it('places compose.yaml from an external source without duplicating it', () => {
    expect(normalizedScript).toContain('install_compose_file()')
    expect(normalizedScript).toContain('COMPOSE_SOURCE')
    expect(normalizedScript).toContain('chmod 644 "$target"')
    // The compose definition stays a single source of truth in the repository
    // and is not copied into the provisioning script.
    expect(provisionScript).not.toContain('container_name: ocr-web')
    expect(provisionScript).not.toContain('127.0.0.1:8080:80')
  })

  it('places .env from the example and fills IMAGE_NAME/IMAGE_TAG', () => {
    expect(normalizedScript).toContain('install_env_file()')
    expect(normalizedScript).toContain('ENV_EXAMPLE')
    expect(normalizedScript).toContain('chmod 600 "$target"')
    expect(normalizedScript).toContain('IMAGE_NAME=${image_name}')
    expect(normalizedScript).toContain('IMAGE_TAG=${IMAGE_TAG}')
  })

  it('places known_hosts with 600 permissions for StrictHostKeyChecking=yes', () => {
    expect(normalizedScript).toContain('ensure_known_hosts()')
    expect(normalizedScript).toContain('ssh-keyscan')
    expect(normalizedScript).toContain('ssh_host_*_key.pub')
    expect(normalizedScript).toContain('StrictHostKeyChecking=yes')
  })

  it('makes the deploy user the owner of the directory and files', () => {
    expect(normalizedScript).toContain('set_deploydir_owner()')
    expect(normalizedScript).toContain('chown "$user:$group"')
    expect(normalizedScript).toContain('deploydir_user()')
    expect(normalizedScript).toContain('DEPLOY_USER')
  })

  it('does not overwrite a working .env or known_hosts without --force', () => {
    expect(normalizedScript).toContain('.env уже существует — обновление пропущено')
    expect(normalizedScript).toContain('known_hosts уже существует — обновление пропущено')
    expect(normalizedScript).toContain('FORCE_OVERWRITE')
    expect(normalizedScript).toContain('--force')
  })

  it('updates compose.yaml only when it differs from the source', () => {
    expect(normalizedScript).toContain('cmp -s "$COMPOSE_SOURCE" "$target"')
    expect(normalizedScript).toContain('compose.yaml уже актуален')
  })

  it('parses the deploydir options', () => {
    expect(normalizedScript).toContain('--compose-source) COMPOSE_SOURCE="$2"')
    expect(normalizedScript).toContain('--env-example) ENV_EXAMPLE="$2"')
    expect(normalizedScript).toContain('--force) FORCE_OVERWRITE="$2"')
  })

  it('selects the profile before computing paths and vhost names', () => {
    expect(normalizedScript).toContain('--profile) PROFILE="$2"')
    expect(normalizedScript).toContain('select_profile()')
    expect(normalizedScript).toContain('DEPLOY_PATH="${DEPLOY_PATH:-/opt/ocr-reader}"')
    expect(normalizedScript).toContain('NGINX_UPSTREAM="${NGINX_UPSTREAM:-http://127.0.0.1:8081}"')
    // select_profile runs before the deploy-path log and the modules.
    const selectIndex = normalizedScript.indexOf('select_profile')
    const logIndex = normalizedScript.indexOf('deploy-path=$DEPLOY_PATH')
    expect(selectIndex).toBeGreaterThan(-1)
    expect(logIndex).toBeGreaterThan(selectIndex)
  })

  it('refuses Reader provisioning that collides with the Medical Parser install', () => {
    expect(normalizedScript).toContain('validate_profile_isolation()')
    expect(normalizedScript).toContain('MEDICAL_DEPLOY_PATH')
    expect(normalizedScript).toContain('MEDICAL_SITE_NAME')
    expect(normalizedScript).toContain('MEDICAL_UPSTREAM_PORT')
    expect(normalizedScript).toContain('отказ до записи')
    expect(normalizedScript).toContain('validate_domain_not_used()')
  })

  it('does not create a known_hosts file for the Reader profile', () => {
    expect(normalizedScript).toContain('if [ "$PROFILE" != "reader" ]; then')
    expect(normalizedScript).toContain('ensure_known_hosts "$user" "$group"')
  })

  it('stays non-destructive in dry-run mode', () => {
    expect(moduleDeploydir.replace(/\s+/g, ' ')).toContain('[dry-run]')
    const dryRunIndex = moduleDeploydir.indexOf('is_dry_run')
    const createIndex = moduleDeploydir.indexOf('ensure_deploy_dir')
    expect(dryRunIndex).toBeGreaterThan(-1)
    expect(createIndex).toBeGreaterThan(dryRunIndex)
  })
})

describe('infra/provision/remote-provision.sh deploydir wiring', () => {
  it('transfers the deployment templates to the server', () => {
    expect(normalizedRunner).toContain('compose.yaml')
    expect(normalizedRunner).toContain('.env.example')
    expect(normalizedRunner).toContain('TEMPLATE_DIR')
  })

  it('installs git so the ignore check can run locally', () => {
    expect(normalizedRunner).toContain('apk_retry openssh-client curl git')
  })

  it('passes the compose source, env example and force flag to the script', () => {
    expect(normalizedRunner).toContain("--compose-source '$TEMPLATE_DIR/compose.yaml'")
    expect(normalizedRunner).toContain("--env-example '$TEMPLATE_DIR/.env.example'")
    expect(normalizedRunner).toContain("--force '${FORCE_OVERWRITE:-false}'")
  })

  it('passes the selected profile and its templates to the script', () => {
    expect(normalizedRunner).toContain('--profile')
    expect(normalizedRunner).toContain('PROFILE="${PROFILE:-medical}"')
    // The Reader profile transfers its own compose/env templates.
    expect(normalizedRunner).toContain('COMPOSE_TEMPLATE="compose.ocr-reader.yaml"')
    expect(normalizedRunner).toContain('ENV_TEMPLATE=".env.ocr-reader.example"')
    expect(normalizedRunner).toContain('< "$COMPOSE_TEMPLATE"')
    expect(normalizedRunner).toContain('< "$ENV_TEMPLATE"')
  })

  it('only passes the medical test-data directories for the medical profile', () => {
    expect(normalizedRunner).toContain('if [ "$PROFILE" = "medical" ]; then')
    expect(normalizedRunner).toContain("--test-data-dir '$TEST_DATA_DIR'")
  })

  it('collects ls, compose config and the git ignore check into deploydir.txt', () => {
    expect(normalizedRunner).toContain('collect deploydir "ls -la')
    expect(normalizedRunner).toContain('docker compose config')
    expect(normalizedRunner).toContain('collect_local deploydir "git check-ignore')
  })
})

describe('.sourcecraft/ci.yaml deploydir wiring', () => {
  it('declares the FORCE_OVERWRITE input', () => {
    expect(ci).toContain('FORCE_OVERWRITE:')
    expect(ci).toContain('FORCE_OVERWRITE: ${{ inputs.FORCE_OVERWRITE }}')
  })
})

describe.skipIf(!hasBash)('deploydir module behaviour', () => {
  it('creates the directory, files and permissions on the first run', () => {
    const sandbox = makeSandbox()
    const result = runDeploydir(sandbox, ['--dry-run', 'false', '--image-tag', '1.2.3'])
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)

    expect(mode(sandbox.deployPath)).toBe(0o750)
    expect(readFileSync(join(sandbox.deployPath, 'compose.yaml'), 'utf8')).toBe(
      readFileSync(sandbox.composeSource, 'utf8'),
    )
    expect(mode(join(sandbox.deployPath, 'compose.yaml'))).toBe(0o644)

    const env = readFileSync(join(sandbox.deployPath, '.env'), 'utf8')
    expect(env).toContain('IMAGE_NAME=cr.yandex/test/confidentscan-ocr')
    expect(env).toContain('IMAGE_TAG=1.2.3')
    expect(mode(join(sandbox.deployPath, '.env'))).toBe(0o600)

    expect(existsSync(join(sandbox.deployPath, 'known_hosts'))).toBe(true)
    expect(mode(join(sandbox.deployPath, 'known_hosts'))).toBe(0o600)
  })

  it('keeps the existing .env and known_hosts on a second run (no-op)', () => {
    const sandbox = makeSandbox()
    runDeploydir(sandbox, ['--dry-run', 'false', '--image-tag', '1.2.3'])
    writeFileSync(join(sandbox.deployPath, 'known_hosts'), 'pinned ssh-ed25519 AAAA pinned\n')

    const second = runDeploydir(sandbox, ['--dry-run', 'false', '--image-tag', '9.9.9'])
    expect(second.status).toBe(0)
    expect(readFileSync(join(sandbox.deployPath, '.env'), 'utf8')).toContain('IMAGE_TAG=1.2.3')
    expect(readFileSync(join(sandbox.deployPath, 'known_hosts'), 'utf8')).toBe(
      'pinned ssh-ed25519 AAAA pinned\n',
    )
  })

  it('overwrites .env and known_hosts with --force', () => {
    const sandbox = makeSandbox()
    runDeploydir(sandbox, ['--dry-run', 'false', '--image-tag', '1.2.3'])
    const forced = runDeploydir(sandbox, [
      '--dry-run',
      'false',
      '--image-tag',
      '9.9.9',
      '--force',
      'true',
    ])
    expect(forced.status).toBe(0)
    expect(readFileSync(join(sandbox.deployPath, '.env'), 'utf8')).toContain('IMAGE_TAG=9.9.9')
    expect(readFileSync(join(sandbox.deployPath, 'known_hosts'), 'utf8')).toContain('localhost')
  })

  it('leaves IMAGE_TAG empty so docker compose fails loudly', () => {
    const sandbox = makeSandbox()
    const result = runDeploydir(sandbox, ['--dry-run', 'false'])
    expect(result.status).toBe(0)
    const env = readFileSync(join(sandbox.deployPath, '.env'), 'utf8')
    expect(env).toMatch(/^IMAGE_TAG=\s*$/m)
  })

  it('fails clearly when the compose source is missing', () => {
    const sandbox = makeSandbox()
    const result = runDeploydir(sandbox, [
      '--dry-run',
      'false',
      '--compose-source',
      join(sandbox.dir, 'missing.yaml'),
    ])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('не найден источник compose.yaml')
  })

  it('does not create anything during a dry run', () => {
    const sandbox = makeSandbox()
    const result = runDeploydir(sandbox, ['--dry-run', 'true'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('[dry-run]')
    expect(existsSync(sandbox.deployPath)).toBe(false)
  })
})
