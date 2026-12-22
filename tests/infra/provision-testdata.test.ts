import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, statSync, symlinkSync } from 'node:fs'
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

const moduleTestdata = provisionScript.slice(
  provisionScript.indexOf('module_testdata()'),
  provisionScript.indexOf('# --- Шаг nginx'),
)

interface Sandbox {
  dir: string
  deployPath: string
  dataDir: string
  resultsDir: string
}

function makeSandbox(): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), 'testdata-behaviour-'))
  return {
    dir,
    deployPath: join(dir, 'deploy'),
    dataDir: join(dir, 'opt', 'test-data', 'ocr-regression'),
    resultsDir: join(dir, 'opt', 'test-results', 'ocr-regression'),
  }
}

function runTestdata(
  sandbox: Sandbox,
  args: string[] = [],
  env: Record<string, string> = {},
  deployUser = currentUser,
) {
  return spawnSync(
    'bash',
    [
      scriptPath,
      '--step',
      'testdata',
      '--deploy-user',
      deployUser,
      '--deploy-path',
      sandbox.deployPath,
      '--test-data-dir',
      sandbox.dataDir,
      '--test-results-dir',
      sandbox.resultsDir,
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        PROVISION_LOCK_DIR: join(sandbox.dir, 'lock'),
        ...env,
      },
    },
  )
}

const mode = (path: string) => statSync(path).mode & 0o777

describe('infra/provision/provision.sh testdata module', () => {
  it('declares a dedicated testdata step', () => {
    expect(normalizedScript).toContain('module_testdata()')
    expect(normalizedScript).toContain('testdata) module_testdata ;;')
    // The medical profile still runs every step, including testdata.
    expect(normalizedScript).toContain(
      "*) printf '%s\\n' docker registry deploydir testdata nginx tls logs ;;",
    )
    expect(normalizedScript).toContain('for step in $(profile_steps)')
  })

  it('creates both directories with restricted owner-only permissions', () => {
    expect(normalizedScript).toContain('ensure_testdata_dir()')
    expect(normalizedScript).toContain('umask 077 && mkdir -p "$path"')
    expect(normalizedScript).toContain('chmod "$TEST_DATA_MODE" "$path"')
    expect(normalizedScript).toContain('TEST_DATA_MODE="${TEST_DATA_MODE:-700}"')
  })

  it('refuses to place data inside a web-accessible path, dist or the deploy dir', () => {
    expect(normalizedScript).toContain('validate_testdata_placement()')
    expect(normalizedScript).toContain(
      'TESTDATA_FORBIDDEN_PREFIXES=("/var/www" "/usr/share/nginx" "/etc/nginx")',
    )
    expect(normalizedScript).toContain('*/dist | */dist/* | */public | */public/*')
    expect(normalizedScript).toContain('"$DEPLOY_PATH"')
  })

  it('compares canonical paths so `..` and symlinks cannot bypass the guard', () => {
    expect(normalizedScript).toContain('canonicalize_path()')
    expect(normalizedScript).toContain('realpath -m')
    expect(normalizedScript).toContain('readlink -m')
    expect(normalizedScript).toContain('resolved="$(canonicalize_path "$path")"')
    expect(normalizedScript).toContain('forbidden_resolved="$(canonicalize_path "$forbidden")"')
  })

  it('requires root only when the target owner differs from the current user', () => {
    expect(normalizedScript).toContain('if [ "$user" != "$(id -un)" ]; then')
    expect(moduleTestdata.replace(/\s+/g, ' ')).toContain('require_root || return 1')
  })

  it('does not read or print the directory contents', () => {
    // The module works only with the directories themselves: no `ls` of their
    // contents and no reads of files that could carry medical values.
    expect(moduleTestdata).not.toContain('ls ')
    expect(moduleTestdata).not.toContain('cat ')
    expect(moduleTestdata).not.toContain('find ')
  })

  it('parses the test data directory options', () => {
    expect(normalizedScript).toContain('--test-data-dir) TEST_DATA_DIR="$2"')
    expect(normalizedScript).toContain('--test-results-dir) TEST_RESULTS_DIR="$2"')
  })

  it('stays non-destructive in dry-run mode', () => {
    expect(moduleTestdata.replace(/\s+/g, ' ')).toContain('[dry-run]')
    const dryRunIndex = moduleTestdata.indexOf('is_dry_run')
    const createIndex = moduleTestdata.indexOf('ensure_testdata_dir')
    expect(dryRunIndex).toBeGreaterThan(-1)
    expect(createIndex).toBeGreaterThan(dryRunIndex)
  })
})

describe('infra/provision/remote-provision.sh testdata wiring', () => {
  it('passes the test data directories to the provisioning script', () => {
    expect(normalizedRunner).toContain("--test-data-dir '$TEST_DATA_DIR'")
    expect(normalizedRunner).toContain("--test-results-dir '$TEST_RESULTS_DIR'")
  })

  it('collects only paths and permissions, never directory contents', () => {
    expect(normalizedRunner).toContain('collect testdata "stat -c')
    // The collected command must not recurse into the dataset.
    expect(normalizedRunner).not.toContain("ls -la '$TEST_DATA_DIR'")
    expect(normalizedRunner).not.toContain("find '$TEST_DATA_DIR'")
  })
})

describe('.sourcecraft/ci.yaml testdata wiring', () => {
  it('declares the testdata step', () => {
    expect(ci).toContain('- testdata')
  })
})

describe.skipIf(!hasBash)('testdata module behaviour', () => {
  it('creates both directories with 700 permissions on the first run', () => {
    const sandbox = makeSandbox()
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(mode(sandbox.dataDir)).toBe(0o700)
    expect(mode(sandbox.resultsDir)).toBe(0o700)
  })

  it('honours a custom 750 mode', () => {
    const sandbox = makeSandbox()
    const result = runTestdata(sandbox, ['--dry-run', 'false'], { TEST_DATA_MODE: '750' })
    expect(result.status).toBe(0)
    expect(mode(sandbox.dataDir)).toBe(0o750)
  })

  it('is idempotent on a second run', () => {
    const sandbox = makeSandbox()
    runTestdata(sandbox, ['--dry-run', 'false'])
    const second = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(second.status).toBe(0)
    expect(mode(sandbox.dataDir)).toBe(0o700)
  })

  it('rejects a dataset inside a web-accessible path', () => {
    const sandbox = makeSandbox()
    sandbox.dataDir = '/var/www/medical/test-data'
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('доступного из интернета каталога')
    expect(existsSync(sandbox.dataDir)).toBe(false)
  })

  it('rejects a dataset inside dist', () => {
    const sandbox = makeSandbox()
    sandbox.dataDir = join(sandbox.dir, 'dist', 'test-data')
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("web root/'dist'/'public'")
  })

  it('rejects a dataset inside public', () => {
    const sandbox = makeSandbox()
    sandbox.dataDir = join(sandbox.dir, 'public', 'test-data')
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("web root/'dist'/'public'")
    expect(existsSync(sandbox.dataDir)).toBe(false)
  })

  it('rejects a dataset that reaches dist through a `..` component', () => {
    const sandbox = makeSandbox()
    // Canonicalizes to `/var/www/test-data`; the raw string does not start with
    // `/var/www`, so only canonicalization can catch it. Built as a raw string
    // because `path.join` would normalize `..` lexically.
    sandbox.dataDir = `${sandbox.dir}/../../var/www/test-data`
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('доступного из интернета каталога')
    expect(existsSync(sandbox.dataDir)).toBe(false)
  })

  it('rejects a dataset that reaches public through a symlink', () => {
    const sandbox = makeSandbox()
    const publicDir = join(sandbox.dir, 'public')
    mkdirSync(publicDir, { recursive: true })
    const link = join(sandbox.dir, 'link')
    symlinkSync(publicDir, link)
    sandbox.dataDir = join(link, 'test-data')
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("web root/'dist'/'public'")
  })

  it('rejects a dataset inside the deploy directory', () => {
    const sandbox = makeSandbox()
    sandbox.dataDir = join(sandbox.deployPath, 'test-data')
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('доступного из интернета каталога')
  })

  it('rejects an invalid permissions mode', () => {
    const sandbox = makeSandbox()
    const result = runTestdata(sandbox, ['--dry-run', 'false'], { TEST_DATA_MODE: '777' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('недопустимые права каталога тестовых данных')
    expect(existsSync(sandbox.dataDir)).toBe(false)
  })

  it('rejects identical data and results directories', () => {
    const sandbox = makeSandbox()
    sandbox.resultsDir = sandbox.dataDir
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('должны различаться')
  })

  it('rejects identical directories with a trailing slash', () => {
    const sandbox = makeSandbox()
    sandbox.resultsDir = `${sandbox.dataDir}/`
    const result = runTestdata(sandbox, ['--dry-run', 'false'])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('должны различаться')
  })

  it.skipIf(currentUser === 'root')('fails clearly when a foreign owner needs root', () => {
    const sandbox = makeSandbox()
    const result = runTestdata(sandbox, ['--dry-run', 'false'], {}, 'root')
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('нужны права root')
    expect(existsSync(sandbox.dataDir)).toBe(false)
  })

  it('does not create anything during a dry run', () => {
    const sandbox = makeSandbox()
    const result = runTestdata(sandbox, ['--dry-run', 'true'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('[dry-run]')
    expect(existsSync(sandbox.dataDir)).toBe(false)
    expect(existsSync(sandbox.resultsDir)).toBe(false)
  })
})
