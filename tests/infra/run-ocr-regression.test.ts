import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const script = join(repoRoot, 'scripts/run-ocr-regression.sh')

// Stub runner: records the resolved configuration it received through the
// environment and exits with a configurable code. It stands in for the Node
// regression runner implemented by the follow-up work, so the launcher can be
// exercised end to end without a browser or the test set.
const RUNNER_STUB = `import { writeFileSync } from 'node:fs'
const lines = [
  'DATA_DIR=' + (process.env.OCR_REGRESSION_DATA_DIR ?? ''),
  'REPORT_DIR=' + (process.env.OCR_REGRESSION_REPORT_DIR ?? ''),
  'APP_URL=' + (process.env.OCR_REGRESSION_APP_URL ?? ''),
  'PROCESSING_TIMEOUT_MS=' + (process.env.OCR_REGRESSION_PROCESSING_TIMEOUT_MS ?? ''),
  'ENGINE_INIT_TIMEOUT_MS=' + (process.env.OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS ?? ''),
  'ENGINES=' + (process.env.OCR_REGRESSION_ENGINES ?? ''),
  'DETAILED_REPORT=' + (process.env.OCR_REGRESSION_DETAILED_REPORT ?? ''),
  'DIAGNOSTICS=' + (process.env.OCR_REGRESSION_DIAGNOSTICS ?? ''),
  'PROTECTED_REPORT_DIR=' + (process.env.OCR_REGRESSION_PROTECTED_REPORT_DIR ?? ''),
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

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

// Create a prebuilt tooling bundle with a matching provenance marker, so a
// research run can be exercised without a real Vite build.
const createToolingBundle = (root: string): string => {
  const dir = join(root, 'tooling')
  mkdirSync(join(dir, 'scripts', 'ocr-dump'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'ocr-dump', 'recognition-probe.html'), '<!doctype html>')
  writeFileSync(join(dir, 'scripts', 'ocr-dump', 'detector-probe.html'), '<!doctype html>')
  writeFileSync(join(dir, '.ocr-tooling-commit'), `${TOOLING_COMMIT}\n`)
  return dir
}

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'run-ocr-regression-'))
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

// Run the launcher with a clean OCR_REGRESSION_* environment so that values
// inherited from the CI process cannot leak into the assertions.
const run = (sb: Sandbox, args: string[] = [], extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(env)) {
    if (key.startsWith('OCR_REGRESSION_')) delete env[key]
  }
  return spawnSync('sh', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...env,
      OCR_REGRESSION_RUNNER: sb.runner,
      OCR_REGRESSION_REPORT_DIR: sb.reportDir,
      OCR_REGRESSION_TOOLING_DIR: sb.toolingDir,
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

describe('scripts/run-ocr-regression.sh', () => {
  it('prints help and exits with code 0', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage: run-ocr-regression.sh')
    expect(result.stdout).toContain('--data-dir')
    expect(result.stdout).toContain('--app-url')
    expect(result.stdout).toContain('--processing-timeout-ms')
    expect(result.stdout).toContain('--engine-init-timeout-ms')
    expect(result.stdout).toContain('--engines')
    expect(result.stdout).toContain('--diagnostics')
    expect(result.stdout).toContain('--detailed-report')
    expect(result.stdout).toContain('--protected-report-dir')
    expect(result.stdout).toContain('--verbose')
    expect(result.stdout).toContain('OCR_REGRESSION_DATA_DIR')
    expect(result.stdout).toContain('OCR_REGRESSION_REPORT_DIR')
    expect(result.stdout).toContain('OCR_REGRESSION_APP_URL')
    expect(result.stdout).toContain('OCR_REGRESSION_PROCESSING_TIMEOUT_MS')
    expect(result.stdout).toContain('OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS')
    expect(result.stdout).toContain('OCR_REGRESSION_ENGINES')
    expect(result.stdout).toContain('OCR_REGRESSION_DIAGNOSTICS')
    expect(result.stdout).toContain('OCR_REGRESSION_PROTECTED_REPORT_DIR')
    expect(result.stdout).toContain('OCR_REGRESSION_APP_VERSION')
    expect(result.stdout).toContain('/opt/medical-ocr/test-data/ocr-regression')
    expect(result.stdout).toContain('/opt/medical-ocr/test-results/ocr-regression')
    expect(result.stdout).toContain('300000')
    // Precedence must be documented for the option/env combination.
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
    expect(result.stderr).toContain('OCR_REGRESSION_APP_URL')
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

  it('fails with code 2 when the report directory cannot be created', () => {
    const sb = makeSandbox()
    const blocker = join(sb.root, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_REPORT_DIR: join(blocker, 'reports'),
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('cannot create report directory')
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

  it('fails with code 2 when an option value is missing or empty', () => {
    const sb = makeSandbox()
    const missing = run(sb, ['--data-dir'])
    expect(missing.status).toBe(2)
    expect(missing.stderr).toContain('--data-dir')
    const empty = run(sb, ['--app-url='])
    expect(empty.status).toBe(2)
    expect(empty.stderr).toContain('--app-url')
  })

  it('prefers the --data-dir option over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_DATA_DIR: join(sb.root, 'env-does-not-exist'),
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).DATA_DIR).toBe(sb.dataDir)
  })

  it('uses the environment variable over the built-in default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], {
      OCR_REGRESSION_DATA_DIR: sb.dataDir,
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).DATA_DIR).toBe(sb.dataDir)
  })

  it('prefers the --app-url option over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://option.test'], {
      OCR_REGRESSION_APP_URL: 'ftp://env.test',
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).APP_URL).toBe('https://option.test')
  })

  it('creates the report directory and passes it to the runner', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_REPORT_DIR: sb.reportDir,
    })
    expect(result.status).toBe(0)
    expect(existsSync(sb.reportDir)).toBe(true)
    expect(runnerEnv(sb).REPORT_DIR).toBe(sb.reportDir)
  })

  it('passes the built-in processing timeout to the runner by default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).PROCESSING_TIMEOUT_MS).toBe('300000')
  })

  it('uses the processing-timeout environment variable over the default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_PROCESSING_TIMEOUT_MS: '123456',
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).PROCESSING_TIMEOUT_MS).toBe('123456')
  })

  it('prefers the --processing-timeout-ms option over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      [
        '--data-dir',
        sb.dataDir,
        '--app-url',
        'https://app.test',
        '--processing-timeout-ms',
        '98765',
      ],
      { OCR_REGRESSION_PROCESSING_TIMEOUT_MS: '123456' },
    )
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).PROCESSING_TIMEOUT_MS).toBe('98765')
  })

  it('rejects a non-positive processing timeout with code 2', () => {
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

  it('rejects an empty processing timeout option value with code 2', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--processing-timeout-ms='])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--processing-timeout-ms')
  })

  it('passes the built-in engine-init timeout to the runner by default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINE_INIT_TIMEOUT_MS).toBe('300000')
  })

  it('uses the engine-init-timeout environment variable over the default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS: '123456',
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINE_INIT_TIMEOUT_MS).toBe('123456')
  })

  it('prefers the --engine-init-timeout-ms option over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      [
        '--data-dir',
        sb.dataDir,
        '--app-url',
        'https://app.test',
        '--engine-init-timeout-ms',
        '98765',
      ],
      { OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS: '123456' },
    )
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINE_INIT_TIMEOUT_MS).toBe('98765')
  })

  it('rejects a non-positive engine-init timeout with code 2', () => {
    const sb = makeSandbox()
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--engine-init-timeout-ms',
      'soon',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('engine initialization timeout')
  })

  it('rejects an empty engine-init-timeout option value with code 2', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--engine-init-timeout-ms='])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--engine-init-timeout-ms')
  })

  it('passes the fixed product engine to the runner by default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINES).toBe('paddleocr')
  })

  it('uses the engines environment variable over the default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_ENGINES: 'tesseract',
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).ENGINES).toBe('tesseract')
  })

  it('prefers the --engines option over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--engines', 'paddleocr'],
      { OCR_REGRESSION_ENGINES: 'tesseract' },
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

  it('fails with code 2 when --diagnostics has no protected directory', () => {
    const sb = makeSandbox()
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--diagnostics',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--diagnostics')
    expect(result.stderr).toContain('protected report directory')
  })

  it('enables diagnostics and passes the protected directory to the runner', () => {
    const sb = makeSandbox()
    const protectedDir = join(sb.root, 'protected')
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--diagnostics',
      '--protected-report-dir',
      protectedDir,
    ])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).DIAGNOSTICS).toBe('1')
    expect(runnerEnv(sb).PROTECTED_REPORT_DIR).toBe(protectedDir)
  })

  it('does not build the tooling bundle for the fixed product regression', () => {
    // The product policy is exercised through the real interface, so the run
    // must not depend on the tooling bundle at all: a failing build command is
    // never invoked and the run still succeeds.
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_TOOLING_DIR: '',
      OCR_TOOLING_BUILD_CMD: 'exit 1',
    })
    expect(result.status).toBe(0)
  })

  it('rebuilds the tooling bundle from the current checkout for a research run', () => {
    // A research run rebuilds the bundle once per run even when a bundle left by
    // a previous checkout already exists, so stale code can never be reused.
    const sb = makeSandbox()
    const buildDir = join(sb.root, 'rebuilt')
    mkdirSync(join(buildDir, 'scripts', 'ocr-dump'), { recursive: true })
    writeFileSync(join(buildDir, 'scripts', 'ocr-dump', 'recognition-probe.html'), 'stale')
    writeFileSync(join(buildDir, '.ocr-tooling-commit'), 'old-commit\n')
    const buildLog = join(sb.root, 'build.log')

    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--engines', 'tesseract'],
      {
        OCR_REGRESSION_TOOLING_DIR: '',
        OCR_TOOLING_BUILD_DIR: buildDir,
        BUILD_LOG: buildLog,
        OCR_TOOLING_BUILD_CMD:
          'mkdir -p "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump" && ' +
          ': > "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump/recognition-probe.html" && ' +
          'printf "%s\\n" "$VITE_APP_COMMIT" >> "$BUILD_LOG"',
      },
    )
    expect(result.status).toBe(0)
    expect(existsSync(buildLog)).toBe(true)
    expect(readFileSync(buildLog, 'utf8')).toContain(TOOLING_COMMIT)
    // The provenance marker records the commit the bundle was actually built
    // from, not the stale one.
    expect(readFileSync(join(buildDir, '.ocr-tooling-commit'), 'utf8').trim()).toBe(TOOLING_COMMIT)
  })

  it('aborts a research run when the tooling bundle cannot be rebuilt', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--engines', 'tesseract'],
      {
        OCR_REGRESSION_TOOLING_DIR: '',
        OCR_TOOLING_BUILD_CMD: 'exit 1',
      },
    )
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

    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--engines', 'tesseract'],
      { OCR_REGRESSION_TOOLING_DIR: staleDir },
    )
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('refusing to use a stale bundle')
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

    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--engines', 'tesseract'],
      { OCR_REGRESSION_TOOLING_DIR: partialDir },
    )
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

    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--engines', 'tesseract'],
      { OCR_REGRESSION_TOOLING_DIR: emptyDir },
    )
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('detector-probe.html')
    expect(existsSync(sb.out)).toBe(false)
  })

  it('propagates the runner exit code unchanged', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      STUB_EXIT: '1',
    })
    expect(result.status).toBe(1)
  })

  it('fails with code 3 when the runner is missing', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_RUNNER: join(sb.root, 'missing.mjs'),
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('runner not found')
  })

  it('prints the resolved configuration under --verbose', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--verbose'],
      { OCR_REGRESSION_REPORT_DIR: sb.reportDir },
    )
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`data dir:   ${sb.dataDir}`)
    expect(result.stdout).toContain(`report dir: ${sb.reportDir}`)
    expect(result.stdout).toContain('app url:    https://app.test')
    expect(result.stdout).toContain('processing timeout: 300000 ms')
  })

  it('does not enable the detailed report under --verbose alone', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      ['--data-dir', sb.dataDir, '--app-url', 'https://app.test', '--verbose'],
      { OCR_REGRESSION_REPORT_DIR: sb.reportDir },
    )
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).DETAILED_REPORT).toBe('0')
    expect(runnerEnv(sb).PROTECTED_REPORT_DIR).toBe('')
  })

  it('disables the detailed report by default', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).DETAILED_REPORT).toBe('0')
  })

  it('fails with code 2 when --detailed-report has no protected directory', () => {
    const sb = makeSandbox()
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--detailed-report',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--detailed-report')
    expect(result.stderr).toContain('protected report directory')
  })

  it('enables the detailed report and passes the protected directory to the runner', () => {
    const sb = makeSandbox()
    const protectedDir = join(sb.root, 'protected')
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--detailed-report',
      '--protected-report-dir',
      protectedDir,
    ])
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).DETAILED_REPORT).toBe('1')
    expect(runnerEnv(sb).PROTECTED_REPORT_DIR).toBe(protectedDir)
    expect(existsSync(protectedDir)).toBe(true)
  })

  it('creates the protected report directory owner-only', () => {
    const sb = makeSandbox()
    const protectedDir = join(sb.root, 'protected-mode')
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--detailed-report',
      '--protected-report-dir',
      protectedDir,
    ])
    expect(result.status).toBe(0)
    expect(statSync(protectedDir).mode & 0o777).toBe(0o700)
  })

  it('accepts the protected directory through the environment variable', () => {
    const sb = makeSandbox()
    const protectedDir = join(sb.root, 'protected-env')
    const result = run(sb, ['--data-dir', sb.dataDir, '--app-url', 'https://app.test'], {
      OCR_REGRESSION_DETAILED_REPORT: '1',
      OCR_REGRESSION_PROTECTED_REPORT_DIR: protectedDir,
    })
    expect(result.status).toBe(0)
    expect(runnerEnv(sb).DETAILED_REPORT).toBe('1')
    expect(runnerEnv(sb).PROTECTED_REPORT_DIR).toBe(protectedDir)
  })

  it('fails with code 2 when the protected report directory cannot be created', () => {
    const sb = makeSandbox()
    const blocker = join(sb.root, 'protected-blocker')
    writeFileSync(blocker, 'not a directory')
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--detailed-report',
      '--protected-report-dir',
      join(blocker, 'protected'),
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('protected report directory')
  })

  it('rejects a relative protected report directory', () => {
    const sb = makeSandbox()
    const result = run(sb, [
      '--data-dir',
      sb.dataDir,
      '--app-url',
      'https://app.test',
      '--detailed-report',
      '--protected-report-dir',
      'relative/protected',
    ])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('absolute path')
  })
})
