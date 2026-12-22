import { spawnSync } from 'node:child_process'
import {
  chmodSync,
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

const script = join(repoRoot, 'scripts/run-ocr-dump.sh')

// Stub runner: records the resolved configuration it received through the
// environment and exits with a configurable code, so the launcher can be
// exercised end to end without a browser or the test set.
const RUNNER_STUB = `import { writeFileSync } from 'node:fs'
const lines = [
  'DATA_DIR=' + (process.env.OCR_DUMP_DATA_DIR ?? ''),
  'REPORT_DIR=' + (process.env.OCR_DUMP_REPORT_DIR ?? ''),
  'APP_URL=' + (process.env.OCR_DUMP_APP_URL ?? ''),
  'PROCESSING_TIMEOUT_MS=' + (process.env.OCR_DUMP_PROCESSING_TIMEOUT_MS ?? ''),
  'ENGINE_INIT_TIMEOUT_MS=' + (process.env.OCR_DUMP_ENGINE_INIT_TIMEOUT_MS ?? ''),
  'ENGINES=' + (process.env.OCR_DUMP_ENGINES ?? ''),
]
writeFileSync(process.env.STUB_OUT ?? '/dev/null', lines.join('\\n') + '\\n')
process.exit(Number(process.env.STUB_EXIT ?? '0'))
`

interface Sandbox {
  root: string
  dataDir: string
  reportDir: string
  runner: string
  out: string
  toolingDir: string
}

const sandboxes: string[] = []

// Fixed commit stamped into the tooling fixtures, so the launcher never has to
// fall back to the Git checkout of the test environment.
const TOOLING_COMMIT = 'test-commit'

// The Git checkout fallback test needs both a `.git` directory and the `git`
// binary, which the CI test image does not guarantee. It is skipped when either
// is unavailable so the suite never depends on a tool the image may lack.
const gitAvailable = !spawnSync('git', ['--version']).error
const gitCheckoutAvailable = gitAvailable && existsSync(join(repoRoot, '.git'))

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

// Create a prebuilt tooling bundle with a matching provenance marker, so the
// launcher can be exercised without a real Vite build.
const createToolingBundle = (root: string): string => {
  const dir = join(root, 'tooling')
  mkdirSync(join(dir, 'scripts', 'ocr-dump'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'ocr-dump', 'recognition-probe.html'), '<!doctype html>')
  writeFileSync(join(dir, 'scripts', 'ocr-dump', 'detector-probe.html'), '<!doctype html>')
  writeFileSync(join(dir, '.ocr-tooling-commit'), `${TOOLING_COMMIT}\n`)
  return dir
}

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'run-ocr-dump-'))
  sandboxes.push(root)
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  const reportDir = join(root, 'reports')
  const runner = join(root, 'runner.mjs')
  writeExecutable(runner, RUNNER_STUB)
  const out = join(root, 'runner.env')
  const toolingDir = createToolingBundle(root)
  return { root, dataDir, reportDir, runner, out, toolingDir }
}

// Run the launcher with a clean OCR_DUMP_* environment so that values inherited
// from the CI process cannot leak into the assertions.
const run = (sb: Sandbox, args: string[] = [], extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(env)) {
    if (key.startsWith('OCR_DUMP_')) delete env[key]
  }
  return spawnSync('sh', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...env,
      OCR_DUMP_RUNNER: sb.runner,
      OCR_DUMP_REPORT_DIR: sb.reportDir,
      OCR_DUMP_TOOLING_DIR: sb.toolingDir,
      OCR_TOOLING_APP_COMMIT: TOOLING_COMMIT,
      STUB_OUT: sb.out,
      ...extra,
    },
  })
}

const runnerEnv = (sb: Sandbox) => {
  const raw = existsSync(sb.out) ? readFileSync(sb.out, 'utf8') : ''
  return Object.fromEntries(
    raw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const index = line.indexOf('=')
        return [line.slice(0, index), line.slice(index + 1)]
      }),
  )
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/run-ocr-dump.sh', () => {
  it('prints help and exits with code 0', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage: run-ocr-dump.sh')
    expect(result.stdout).toContain('--data-dir')
    expect(result.stdout).toContain('--app-url')
    expect(result.stdout).toContain('--processing-timeout-ms')
    expect(result.stdout).toContain('--engine-init-timeout-ms')
    expect(result.stdout).toContain('--engines')
    expect(result.stdout).toContain('--verbose')
    expect(result.stdout).toContain('OCR_DUMP_DATA_DIR')
    expect(result.stdout).toContain('OCR_DUMP_REPORT_DIR')
    expect(result.stdout).toContain('OCR_DUMP_APP_URL')
    expect(result.stdout).toContain('OCR_DUMP_PROCESSING_TIMEOUT_MS')
    expect(result.stdout).toContain('OCR_DUMP_ENGINE_INIT_TIMEOUT_MS')
    expect(result.stdout).toContain('OCR_DUMP_ENGINES')
    expect(result.stdout).toContain('tesseract,paddleocr')
    expect(result.stdout).toContain('/opt/medical-ocr/test-data/ocr-regression')
    expect(result.stdout).toContain('/opt/medical-ocr/test-results/ocr-dump')
    expect(result.stdout).toContain('300000')
    expect(result.stdout).toContain('command-line option > environment variable')
    // The help must not embed a concrete application URL.
    expect(result.stdout).not.toMatch(/https?:\/\/[A-Za-z0-9]/)
  })

  it('does not hardcode an application URL', () => {
    const contents = readFileSync(script, 'utf8')
    expect(contents).not.toMatch(/https?:\/\/[A-Za-z0-9]/)
  })

  it('fails with code 2 when no application URL is provided', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_DUMP_APP_URL')
    expect(result.stderr).toContain('--app-url')
  })

  it('rejects an application URL without an http(s) scheme', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'ftp://app.test'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('invalid application URL')
  })

  it('fails with code 2 when the default data directory is missing', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('/opt/medical-ocr/test-data/ocr-regression')
  })

  it('rejects a relative data directory', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', 'relative/path', '--app-url', 'https://app.test'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('absolute path')
  })

  it('rejects a nonexistent data directory', () => {
    const sb = makeSandbox()
    const result = run(sb, [
      '--data-dir',
      join(sb.root, 'does-not-exist'),
      '--app-url',
      'https://app.test',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('test data directory not found')
  })

  it('refuses a test set inside a web-accessible path', () => {
    const sb = makeSandbox()
    const distDir = join(sb.root, 'dist', 'data')
    mkdirSync(distDir, { recursive: true })
    const result = run(sb, ['--data-dir', distDir, '--app-url', 'https://app.test'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain("must not live inside 'dist'/'public'")
  })

  it('fails with code 2 when the report directory cannot be created', () => {
    const sb = makeSandbox()
    const blocker = join(sb.root, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_REPORT_DIR: join(blocker, 'reports'),
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('cannot create report directory')
  })

  it('rejects non-integer timeouts', () => {
    const sb = makeSandbox()
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--processing-timeout-ms',
      'soon',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('processing timeout')
  })

  it('fails with code 2 on unknown options and unexpected arguments', () => {
    const sb = makeSandbox()
    const unknown = run(sb, ['--nope'])
    expect(unknown.status).toBe(2)
    expect(unknown.stderr).toContain('unknown option')

    const extra = run(sb, ['--app-url', 'https://app.test', 'leftover'])
    expect(extra.status).toBe(2)
    expect(extra.stderr).toContain('unexpected argument')
  })

  it('resolves the configuration and forwards it to the runner', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb)).toEqual({
      DATA_DIR: sb.dataDir,
      REPORT_DIR: sb.reportDir,
      APP_URL: 'https://app.test',
      PROCESSING_TIMEOUT_MS: '300000',
      ENGINE_INIT_TIMEOUT_MS: '300000',
      ENGINES: 'tesseract,paddleocr',
    })
  })

  it('runs on both engines by default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINES).toBe('tesseract,paddleocr')
  })

  it('uses the engines environment variable over the default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_ENGINES: 'tesseract',
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINES).toBe('tesseract')
  })

  it('prefers the --engines option over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--engines', 'paddleocr'],
      { OCR_DUMP_ENGINES: 'tesseract' },
    )
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINES).toBe('paddleocr')
  })

  it('rejects an empty --engines value with code 2', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--engines='])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--engines')
  })

  it('lets an explicit option win over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://flag.test'], {
      OCR_DUMP_APP_URL: 'https://env.test',
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).APP_URL).toBe('https://flag.test')
  })

  it('rebuilds the tooling bundle from the current checkout even when one exists', () => {
    const sb = makeSandbox()
    const buildDir = join(sb.root, 'rebuilt')
    mkdirSync(join(buildDir, 'scripts', 'ocr-dump'), { recursive: true })
    writeFileSync(join(buildDir, 'scripts', 'ocr-dump', 'recognition-probe.html'), 'stale')
    writeFileSync(join(buildDir, '.ocr-tooling-commit'), 'old-commit\n')
    const buildLog = join(sb.root, 'build.log')

    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_TOOLING_DIR: '',
      OCR_TOOLING_BUILD_DIR: buildDir,
      BUILD_LOG: buildLog,
      OCR_TOOLING_BUILD_CMD:
        'mkdir -p "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump" && ' +
        ': > "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump/recognition-probe.html" && ' +
        'printf "%s\\n" "$VITE_APP_COMMIT" >> "$BUILD_LOG"',
    })
    expect(result.status).toBe(0)
    expect(readFileSync(buildLog, 'utf8')).toContain(TOOLING_COMMIT)
    expect(readFileSync(join(buildDir, '.ocr-tooling-commit'), 'utf8').trim()).toBe(TOOLING_COMMIT)
  })

  it('aborts when the tooling bundle cannot be rebuilt', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_TOOLING_DIR: '',
      OCR_TOOLING_BUILD_CMD: 'exit 1',
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('failed to build the OCR tooling bundle')
    // The runner must not start on a stale artifact.
    expect(existsSync(sb.out)).toBe(false)
  })

  it('rejects an external tooling bundle built from other sources', () => {
    const sb = makeSandbox()
    const staleDir = join(sb.root, 'stale-tooling')
    mkdirSync(join(staleDir, 'scripts', 'ocr-dump'), { recursive: true })
    writeFileSync(
      join(staleDir, 'scripts', 'ocr-dump', 'recognition-probe.html'),
      '<!doctype html>',
    )
    writeFileSync(join(staleDir, 'scripts', 'ocr-dump', 'detector-probe.html'), '<!doctype html>')
    writeFileSync(join(staleDir, '.ocr-tooling-commit'), 'other-commit\n')

    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_TOOLING_DIR: staleDir,
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('refusing to use a stale bundle')
  })

  it('rejects an external tooling bundle without a provenance marker', () => {
    const sb = makeSandbox()
    const unmarkedDir = join(sb.root, 'unmarked-tooling')
    mkdirSync(join(unmarkedDir, 'scripts', 'ocr-dump'), { recursive: true })
    writeFileSync(
      join(unmarkedDir, 'scripts', 'ocr-dump', 'recognition-probe.html'),
      '<!doctype html>',
    )
    writeFileSync(
      join(unmarkedDir, 'scripts', 'ocr-dump', 'detector-probe.html'),
      '<!doctype html>',
    )

    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_TOOLING_DIR: unmarkedDir,
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('no provenance marker')
  })

  it('rejects an external tooling bundle missing the detector-probe page', () => {
    // A bundle with only the recognition page is incomplete: the failure must be
    // reported before OCR runs instead of when the detector probe is requested.
    const sb = makeSandbox()
    const partialDir = join(sb.root, 'partial-tooling')
    mkdirSync(join(partialDir, 'scripts', 'ocr-dump'), { recursive: true })
    writeFileSync(
      join(partialDir, 'scripts', 'ocr-dump', 'recognition-probe.html'),
      '<!doctype html>',
    )
    writeFileSync(join(partialDir, '.ocr-tooling-commit'), `${TOOLING_COMMIT}\n`)

    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_TOOLING_DIR: partialDir,
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('detector-probe.html')
    expect(existsSync(sb.out)).toBe(false)
  })

  it('rejects an external tooling bundle with an empty diagnostic page', () => {
    const sb = makeSandbox()
    const emptyDir = join(sb.root, 'empty-tooling')
    mkdirSync(join(emptyDir, 'scripts', 'ocr-dump'), { recursive: true })
    writeFileSync(
      join(emptyDir, 'scripts', 'ocr-dump', 'recognition-probe.html'),
      '<!doctype html>',
    )
    writeFileSync(join(emptyDir, 'scripts', 'ocr-dump', 'detector-probe.html'), '')
    writeFileSync(join(emptyDir, '.ocr-tooling-commit'), `${TOOLING_COMMIT}\n`)

    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_TOOLING_DIR: emptyDir,
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('detector-probe.html')
    expect(existsSync(sb.out)).toBe(false)
  })

  it.skipIf(!gitCheckoutAvailable)(
    'stamps the tooling build with the Git checkout commit when none is given',
    () => {
      const sb = makeSandbox()
      const buildDir = join(sb.root, 'git-build')
      const buildLog = join(sb.root, 'git-build.log')
      const expected = (
        spawnSync('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD'], {
          encoding: 'utf8',
        }).stdout ?? ''
      ).trim()
      expect(expected).not.toBe('')

      const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
        OCR_DUMP_TOOLING_DIR: '',
        OCR_TOOLING_APP_COMMIT: '',
        OCR_TOOLING_BUILD_DIR: buildDir,
        BUILD_LOG: buildLog,
        OCR_TOOLING_BUILD_CMD:
          'mkdir -p "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump" && ' +
          ': > "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump/recognition-probe.html" && ' +
          'printf "%s\\n" "$VITE_APP_COMMIT" >> "$BUILD_LOG"',
      })
      expect(result.status).toBe(0)
      expect(readFileSync(buildLog, 'utf8').trim()).toBe(expected)
    },
  )

  it('propagates the exit code of the runner', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      STUB_EXIT: '1',
    })
    expect(result.status).toBe(1)
  })

  it('fails with code 3 when the runner is missing', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_DUMP_RUNNER: join(sb.root, 'missing-runner.mjs'),
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('OCR dump runner not found')
  })
})
