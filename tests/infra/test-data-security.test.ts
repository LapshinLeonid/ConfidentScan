import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { readRepoFile as read, repoRoot } from '../helpers/paths.ts'

const gitignore = read('.gitignore')
const dockerignore = read('.dockerignore')
const ci = read('.sourcecraft/ci.yaml')
const launcher = read('scripts/run-ocr-regression.sh')
const normalizedLauncher = launcher.replace(/\s+/g, ' ')

const script = join(repoRoot, 'scripts/run-ocr-regression.sh')

// Stub runner: the launcher hands control to it only when the pre-flight
// checks pass. It records the resolved configuration and exits successfully.
const RUNNER_STUB = `import { writeFileSync } from 'node:fs'
writeFileSync(process.env.STUB_OUT ?? '/dev/null', 'ran\\n')
`

const sandboxes: string[] = []

const makeRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'test-data-security-'))
  sandboxes.push(root)
  return root
}

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

const runLauncher = (dataDir: string, reportDir?: string) => {
  const root = makeRoot()
  const runner = join(root, 'runner.mjs')
  writeExecutable(runner, RUNNER_STUB)
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(env)) {
    if (key.startsWith('OCR_REGRESSION_')) delete env[key]
  }
  return spawnSync('sh', [script, '--data-dir', dataDir, '--app-url', 'https://example.test'], {
    encoding: 'utf8',
    env: {
      ...env,
      OCR_REGRESSION_RUNNER: runner,
      OCR_REGRESSION_REPORT_DIR: reportDir ?? join(root, 'reports'),
      STUB_OUT: join(root, 'out'),
    },
  })
}

afterEach(() => {
  for (const dir of sandboxes.splice(0)) {
    // Best-effort cleanup; the sandboxes live under the OS temp directory.
    spawnSync('rm', ['-rf', dir])
  }
})

describe('.gitignore test data exclusions', () => {
  it('ignores the OCR regression test data and workbook', () => {
    expect(gitignore).toMatch(/^test-data\/$/m)
    expect(gitignore).toMatch(/^test-results\/$/m)
    expect(gitignore).toMatch(/^expected\.xlsx$/m)
    expect(gitignore).toMatch(/^actual-\*\.xlsx$/m)
  })
})

describe('.dockerignore test data exclusions', () => {
  it('keeps medical data out of the build context', () => {
    expect(dockerignore).toMatch(/^test-data$/m)
    expect(dockerignore).toMatch(/^test-results$/m)
    expect(dockerignore).toMatch(/^expected\.xlsx$/m)
    expect(dockerignore).toMatch(/^actual-\*\.xlsx$/m)
  })
})

describe('.sourcecraft/ci.yaml artifact safety', () => {
  it('publishes only the bundle, the provisioning report and the OCR dump artifacts', () => {
    const artifactBlocks = [...ci.matchAll(/artifacts:\s*\n\s*paths:\s*\n((?:\s*-\s*\S+\n?)+)/g)]
    const artifactPaths = artifactBlocks.flatMap((block) =>
      [...(block[1] ?? '').matchAll(/-\s*(\S+)/g)].map((m) => m[1] ?? ''),
    )
    expect(artifactPaths.length).toBeGreaterThan(0)
    for (const path of artifactPaths) {
      // `ocr-dump-artifacts/` is the one intentional exception: the `ocr-dump`
      // scenario exists to publish recognised values and diagnostics for OCR
      // quality analysis, so its artifact carries medical data by design. Every
      // other artifact must stay free of medical data.
      expect(['dist/', 'provision-report/', 'ocr-dump-artifacts/']).toContain(path)
    }
  })

  it('never references a dataset path in an artifact', () => {
    expect(ci).not.toContain('test-data')
    expect(ci).not.toContain('test-results')
    expect(ci).not.toContain('expected.xlsx')
  })
})

describe('run-ocr-regression.sh dataset placement guard', () => {
  it('rejects a dataset inside a web root, dist or public', () => {
    expect(normalizedLauncher).toContain('must not live inside a web-accessible path')
    expect(normalizedLauncher).toContain("must not live inside 'dist'/'public'")
    expect(normalizedLauncher).toContain('/var/www')
    expect(normalizedLauncher).toContain('/etc/nginx')
  })

  it('compares canonical paths so `..` and symlinks cannot bypass the guard', () => {
    expect(normalizedLauncher).toContain('canonicalize_path()')
    expect(normalizedLauncher).toContain('realpath -m')
    expect(normalizedLauncher).toContain('readlink -m')
  })

  it('guards the report directory that receives the extracted workbook', () => {
    expect(normalizedLauncher).toContain(
      'reject_web_accessible_path "$REPORT_DIR" "report directory"',
    )
    expect(normalizedLauncher).toContain(
      'reject_web_accessible_path "$PROTECTED_REPORT_DIR" "protected report directory"',
    )
  })

  it('refuses to start when the dataset lives inside dist', () => {
    const root = makeRoot()
    const dataDir = join(root, 'dist', 'dataset')
    mkdirSync(dataDir, { recursive: true })
    const result = runLauncher(dataDir)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("must not live inside 'dist'/'public'")
    expect(existsSync(join(root, 'out'))).toBe(false)
  })

  it('refuses to start when the dataset lives inside public', () => {
    const root = makeRoot()
    const dataDir = join(root, 'public', 'dataset')
    mkdirSync(dataDir, { recursive: true })
    const result = runLauncher(dataDir)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("must not live inside 'dist'/'public'")
    expect(existsSync(join(root, 'out'))).toBe(false)
  })

  it('refuses to start when the dataset reaches dist through a symlink', () => {
    const root = makeRoot()
    const dataDir = join(root, 'dist', 'dataset')
    mkdirSync(dataDir, { recursive: true })
    const link = join(root, 'link')
    symlinkSync(join(root, 'dist'), link)
    const result = runLauncher(join(link, 'dataset'))
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("must not live inside 'dist'/'public'")
    expect(existsSync(join(root, 'out'))).toBe(false)
  })

  it('refuses to start when the report directory is web-accessible', () => {
    const root = makeRoot()
    const dataDir = join(root, 'data')
    mkdirSync(dataDir, { recursive: true })
    const reportDir = join(root, 'public', 'reports')
    const result = runLauncher(dataDir, reportDir)
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('report directory must not live inside')
    expect(existsSync(join(root, 'out'))).toBe(false)
  })
})
