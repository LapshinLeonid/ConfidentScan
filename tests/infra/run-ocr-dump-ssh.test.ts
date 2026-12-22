import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const script = join(repoRoot, 'scripts/run-ocr-dump-ssh.sh')
const localLauncher = join(repoRoot, 'scripts/run-ocr-dump.sh')
const toolingHelper = join(repoRoot, 'scripts/ocr-tooling-build.sh')

// `ssh` stub. By default it records its arguments and exits with
// `SSH_STUB_EXIT`, which lets a test inject the exit code that OpenSSH would
// return for a given remote outcome. When `SSH_STUB_EXEC` is `1` it instead
// executes the remote command locally, so the whole chain
// `wrapper -> ssh -> run-ocr-dump.sh -> runner` is exercised end to end.
// A fetch invocation (the one carrying `tar -C`) exits with
// `SSH_STUB_FETCH_EXIT` so the artifact retrieval can be exercised separately.
const SSH_STUB = `#!/bin/sh
last=
for arg in "$@"; do last="$arg"; done
printf '%s\\n' "$@" > "$SSH_ARGS_FILE"
if [ "\${SSH_STUB_EXEC:-0}" = "1" ]; then
  exec sh -c "$last"
fi
case "$last" in
  *"tar -C"*) exit "\${SSH_STUB_FETCH_EXIT:-0}" ;;
esac
exit "\${SSH_STUB_EXIT:-0}"
`

// Stub runner for the remote launcher: records nothing and exits with the code
// requested through `STUB_EXIT`, standing in for the Playwright dump runner so
// the exit code chain can be observed without a browser.
const RUNNER_STUB = `process.exit(Number(process.env.STUB_EXIT ?? '0'))
`

interface Sandbox {
  root: string
  binDir: string
  remoteDir: string
  dataDir: string
  reportDir: string
  localReportDir: string
  runner: string
  argsFile: string
  toolingDir: string
}

const sandboxes: string[] = []

// Fixed commit stamped into the tooling fixture, so the remote dump launcher
// never has to fall back to the Git checkout of the test environment.
const TOOLING_COMMIT = 'test-commit'

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

// Create a prebuilt tooling bundle with a matching provenance marker so the
// dump launcher does not run a real Vite build.
const createToolingBundle = (root: string): string => {
  const dir = join(root, 'tooling')
  mkdirSync(join(dir, 'scripts', 'ocr-dump'), { recursive: true })
  writeFileSync(join(dir, 'scripts', 'ocr-dump', 'recognition-probe.html'), '<!doctype html>')
  writeFileSync(join(dir, 'scripts', 'ocr-dump', 'detector-probe.html'), '<!doctype html>')
  writeFileSync(join(dir, '.ocr-tooling-commit'), `${TOOLING_COMMIT}\n`)
  return dir
}

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'run-ocr-dump-ssh-'))
  sandboxes.push(root)

  const binDir = join(root, 'bin')
  const remoteDir = join(root, 'remote')
  const dataDir = join(root, 'data')
  const reportDir = join(root, 'reports')
  const localReportDir = join(root, 'fetched')
  mkdirSync(binDir)
  mkdirSync(join(remoteDir, 'scripts'), { recursive: true })
  mkdirSync(dataDir)
  mkdirSync(reportDir)

  // The remote checkout mirrors the repository layout: the SSH launcher runs
  // the real `run-ocr-dump.sh` from there.
  copyFileSync(localLauncher, join(remoteDir, 'scripts', 'run-ocr-dump.sh'))
  copyFileSync(toolingHelper, join(remoteDir, 'scripts', 'ocr-tooling-build.sh'))
  const runner = join(root, 'runner.mjs')
  writeFileSync(runner, RUNNER_STUB)

  writeExecutable(join(binDir, 'ssh'), SSH_STUB)

  const toolingDir = createToolingBundle(root)

  return {
    root,
    binDir,
    remoteDir,
    dataDir,
    reportDir,
    localReportDir,
    runner,
    argsFile: join(root, 'ssh-args'),
    toolingDir,
  }
}

// Run the SSH launcher with a clean OCR_DUMP_*/SSH_* environment so values
// inherited from the CI process cannot leak into the assertions.
const run = (sb: Sandbox, args: string[] = [], extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(env)) {
    if (key.startsWith('OCR_DUMP_') || key.startsWith('SSH_')) delete env[key]
  }
  return spawnSync('sh', [script, ...args], {
    encoding: 'utf8',
    env: {
      ...env,
      PATH: `${sb.binDir}:${process.env.PATH}`,
      SSH_ARGS_FILE: sb.argsFile,
      SSH_HOST: 'vds.example',
      SSH_USER: 'deploy',
      SSH_PRIVATE_KEY: '-----BEGIN KEY-----\nSUPERSECRETKEY\n-----END KEY-----',
      OCR_DUMP_REMOTE_DIR: sb.remoteDir,
      OCR_DUMP_TOOLING_DIR: sb.toolingDir,
      OCR_TOOLING_APP_COMMIT: TOOLING_COMMIT,
      ...extra,
    },
  })
}

const sshArgs = (sb: Sandbox) => readFileSync(sb.argsFile, 'utf8')
const remoteCommand = (sb: Sandbox) => {
  const lines = sshArgs(sb).split('\n').filter(Boolean)
  return lines[lines.length - 1] ?? ''
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/run-ocr-dump-ssh.sh', () => {
  it('prints help and exits with code 0', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage: run-ocr-dump-ssh.sh')
    expect(result.stdout).toContain('--app-url')
    expect(result.stdout).toContain('--data-dir')
    expect(result.stdout).toContain('--processing-timeout-ms')
    expect(result.stdout).toContain('--engine-init-timeout-ms')
    expect(result.stdout).toContain('--engines')
    expect(result.stdout).toContain('--remote-dir')
    expect(result.stdout).toContain('--local-report-dir')
    expect(result.stdout).toContain('--ssh-port')
    expect(result.stdout).toContain('SSH_HOST')
    expect(result.stdout).toContain('SSH_PRIVATE_KEY')
    expect(result.stdout).toContain('OCR_DUMP_APP_URL')
    expect(result.stdout).toContain('OCR_DUMP_ENGINES')
    expect(result.stdout).toContain('OCR_DUMP_LOCAL_REPORT_DIR')
    expect(result.stdout).toContain('/opt/medical-ocr/app')
  })

  it('requires the SSH connection variables', () => {
    const sb = makeSandbox()
    const result = run(sb, [], { SSH_HOST: '', SSH_USER: '', SSH_PRIVATE_KEY: '' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('SSH_HOST is required')
  })

  it('rejects a relative remote directory', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--remote-dir', 'relative/path'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('remote directory must be an absolute path')
  })

  it('rejects a non-numeric SSH port', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--ssh-port', 'abc'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('SSH port must be a positive integer')
  })

  it('runs the dump launcher from the checkout and forwards the configuration', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--data-dir', sb.dataDir], {
      OCR_DUMP_PROCESSING_TIMEOUT_MS: '120000',
    })
    expect(result.status).toBe(0)

    const command = remoteCommand(sb)
    expect(command).toContain(`mkdir -p '${sb.remoteDir}'`)
    expect(command).toContain(`cd '${sb.remoteDir}'`)
    expect(command).toContain("'scripts/run-ocr-dump.sh'")
    expect(command).toContain("OCR_DUMP_APP_URL='https://app.test'")
    expect(command).toContain(`OCR_DUMP_DATA_DIR='${sb.dataDir}'`)
    expect(command).toContain("OCR_DUMP_PROCESSING_TIMEOUT_MS='120000'")
  })

  it('lets an explicit option win over the environment variable', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://flag.test'], {
      OCR_DUMP_APP_URL: 'https://env.test',
    })
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_DUMP_APP_URL='https://flag.test'")
    expect(remoteCommand(sb)).not.toContain('env.test')
  })

  it('forwards the --engines option to the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--engines', 'tesseract,paddleocr'])
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_DUMP_ENGINES='tesseract,paddleocr'")
  })

  it('forwards the engines environment variable to the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], {
      OCR_DUMP_ENGINES: 'paddleocr',
    })
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_DUMP_ENGINES='paddleocr'")
  })

  it('never forwards an unrelated variable', () => {
    const sb = makeSandbox()
    const result = run(sb, [], { OCR_DUMP_EVIL: 'leak' })
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).not.toContain('OCR_DUMP_EVIL')
    expect(remoteCommand(sb)).not.toContain('leak')
  })

  it('propagates the exit code of the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, [], { SSH_STUB_EXIT: '1' })
    expect(result.status).toBe(1)
  })

  it('normalises an SSH transport failure (255) to code 3', () => {
    const sb = makeSandbox()
    const result = run(sb, [], { SSH_STUB_EXIT: '255' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('SSH connection')
  })

  it('runs the whole chain end to end and returns the remote exit code', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--data-dir', sb.dataDir], {
      SSH_STUB_EXEC: '1',
      OCR_DUMP_RUNNER: sb.runner,
      OCR_DUMP_REPORT_DIR: sb.reportDir,
      STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
  })

  it('returns the remote failure code end to end', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--data-dir', sb.dataDir], {
      SSH_STUB_EXEC: '1',
      OCR_DUMP_RUNNER: sb.runner,
      OCR_DUMP_REPORT_DIR: sb.reportDir,
      STUB_EXIT: '2',
    })
    expect(result.status).toBe(2)
  })

  it('fetches the artifacts of the newest run into the local report directory', () => {
    const sb = makeSandbox()
    // The remote runner isolates every run in its own directory; simulate the
    // directory the dump would have produced and check that it is fetched back.
    const engineDir = join(sb.reportDir, 'run-20200101-000000', 'tesseract')
    mkdirSync(engineDir, { recursive: true })
    writeFileSync(join(engineDir, 'recognition-tesseract-20200101-000000.txt'), 'ФИО: тест\n')
    writeFileSync(join(engineDir, 'tesseract-diagnostics-20200101-000000.txt'), 'diagnostics\n')

    const result = run(
      sb,
      [
        '--app-url',
        'https://app.test',
        '--data-dir',
        sb.dataDir,
        '--local-report-dir',
        sb.localReportDir,
      ],
      {
        SSH_STUB_EXEC: '1',
        OCR_DUMP_RUNNER: sb.runner,
        OCR_DUMP_REPORT_DIR: sb.reportDir,
        STUB_EXIT: '0',
      },
    )

    expect(result.status).toBe(0)
    const fetchedEngineDir = join(sb.localReportDir, 'tesseract')
    expect(
      readFileSync(join(fetchedEngineDir, 'recognition-tesseract-20200101-000000.txt'), 'utf8'),
    ).toContain('тест')
    expect(
      readFileSync(join(fetchedEngineDir, 'tesseract-diagnostics-20200101-000000.txt'), 'utf8'),
    ).toContain('diagnostics')
  })

  it('creates the local report directory even when there is nothing to fetch', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      [
        '--app-url',
        'https://app.test',
        '--data-dir',
        sb.dataDir,
        '--local-report-dir',
        sb.localReportDir,
      ],
      {
        SSH_STUB_EXEC: '1',
        OCR_DUMP_RUNNER: sb.runner,
        OCR_DUMP_REPORT_DIR: sb.reportDir,
        STUB_EXIT: '0',
      },
    )
    expect(result.status).toBe(0)
    expect(existsSync(sb.localReportDir)).toBe(true)
    expect(readdirSync(sb.localReportDir)).toEqual([])
    expect(result.stderr).toContain('no OCR dump run directory found')
  })

  it('creates the local report directory before the dump, even when SSH fails', () => {
    const sb = makeSandbox()
    // A transport failure aborts the launcher before the fetch step; the
    // artifact path of the workflow must still exist so artifact analysis does
    // not depend on the dump outcome.
    const result = run(sb, ['--local-report-dir', sb.localReportDir], { SSH_STUB_EXIT: '255' })
    expect(result.status).toBe(3)
    expect(existsSync(sb.localReportDir)).toBe(true)
    expect(readdirSync(sb.localReportDir)).toEqual([])
  })

  it('creates the local report directory before the dump, even when the dump fails', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--local-report-dir', sb.localReportDir], {
      SSH_STUB_EXIT: '1',
      SSH_STUB_FETCH_EXIT: '3',
    })
    expect(result.status).toBe(1)
    expect(existsSync(sb.localReportDir)).toBe(true)
  })

  it('fails with code 3 when the artifact fetch fails after a successful dump', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      [
        '--app-url',
        'https://app.test',
        '--data-dir',
        sb.dataDir,
        '--local-report-dir',
        sb.localReportDir,
      ],
      { SSH_STUB_EXIT: '0', SSH_STUB_FETCH_EXIT: '3' },
    )
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('cannot fetch the OCR dump artifacts')
  })

  it('keeps the dump failure code when the artifact fetch also fails', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      [
        '--app-url',
        'https://app.test',
        '--data-dir',
        sb.dataDir,
        '--local-report-dir',
        sb.localReportDir,
      ],
      { SSH_STUB_EXIT: '1', SSH_STUB_FETCH_EXIT: '3' },
    )
    expect(result.status).toBe(1)
  })

  it('never prints the private key', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--verbose'])
    expect(result.stdout).not.toContain('SUPERSECRETKEY')
    expect(result.stderr).not.toContain('SUPERSECRETKEY')
  })
})
