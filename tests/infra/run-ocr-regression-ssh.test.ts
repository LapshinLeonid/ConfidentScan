import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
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

const script = join(repoRoot, 'scripts/run-ocr-regression-ssh.sh')
const localLauncher = join(repoRoot, 'scripts/run-ocr-regression.sh')
const toolingHelper = join(repoRoot, 'scripts/ocr-tooling-build.sh')

// `ssh` stub. By default it records its arguments and exits with
// `SSH_STUB_EXIT`, which lets a test inject the exit code that OpenSSH would
// return for a given remote outcome. When `SSH_STUB_EXEC` is `1` it instead
// executes the remote command locally, so the whole chain
// `wrapper -> ssh -> run-ocr-regression.sh -> runner` is exercised end to end.
const SSH_STUB = `#!/bin/sh
printf '%s\\n' "$@" > "$SSH_ARGS_FILE"
if [ "\${SSH_STUB_EXEC:-0}" = "1" ]; then
  last=
  for arg in "$@"; do last="$arg"; done
  exec sh -c "$last"
fi
exit "\${SSH_STUB_EXIT:-0}"
`

// Stub runner for the remote launcher: records nothing and exits with the code
// requested through `STUB_EXIT`, standing in for the Playwright regression
// runner so the exit code chain can be observed without a browser.
const RUNNER_STUB = `process.exit(Number(process.env.STUB_EXIT ?? '0'))
`

interface Sandbox {
  root: string
  binDir: string
  remoteDir: string
  dataDir: string
  reportDir: string
  runner: string
  argsFile: string
}

const sandboxes: string[] = []

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'run-ocr-regression-ssh-'))
  sandboxes.push(root)

  const binDir = join(root, 'bin')
  const remoteDir = join(root, 'remote')
  const dataDir = join(root, 'data')
  const reportDir = join(root, 'reports')
  mkdirSync(binDir)
  mkdirSync(join(remoteDir, 'scripts'), { recursive: true })
  mkdirSync(dataDir)
  mkdirSync(reportDir)

  // The remote checkout mirrors the repository layout: the SSH launcher runs
  // the real `run-ocr-regression.sh` from there.
  copyFileSync(localLauncher, join(remoteDir, 'scripts', 'run-ocr-regression.sh'))
  copyFileSync(toolingHelper, join(remoteDir, 'scripts', 'ocr-tooling-build.sh'))
  const runner = join(root, 'runner.mjs')
  writeFileSync(runner, RUNNER_STUB)

  writeExecutable(join(binDir, 'ssh'), SSH_STUB)

  return {
    root,
    binDir,
    remoteDir,
    dataDir,
    reportDir,
    runner,
    argsFile: join(root, 'ssh-args'),
  }
}

// Run the SSH launcher with a clean OCR_REGRESSION_* environment so values
// inherited from the CI process cannot leak into the assertions.
const run = (sb: Sandbox, args: string[] = [], extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(env)) {
    if (key.startsWith('OCR_REGRESSION_') || key.startsWith('SSH_')) delete env[key]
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
      OCR_REGRESSION_REMOTE_DIR: sb.remoteDir,
      ...extra,
    },
  })
}

const sshArgs = (sb: Sandbox) => readFileSync(sb.argsFile, 'utf8')
const remoteCommand = (sb: Sandbox) => {
  const lines = sshArgs(sb).split('\n').filter(Boolean)
  return lines[lines.length - 1]
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts/run-ocr-regression-ssh.sh', () => {
  it('prints help and exits with code 0', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--help'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Usage: run-ocr-regression-ssh.sh')
    expect(result.stdout).toContain('--app-url')
    expect(result.stdout).toContain('--data-dir')
    expect(result.stdout).toContain('--processing-timeout-ms')
    expect(result.stdout).toContain('--engines')
    expect(result.stdout).toContain('--remote-dir')
    expect(result.stdout).toContain('--ssh-port')
    expect(result.stdout).toContain('SSH_HOST')
    expect(result.stdout).toContain('SSH_PRIVATE_KEY')
    expect(result.stdout).toContain('0 success, 1 regression mismatch, 2 invalid configuration')
    // The help must not embed a concrete application URL.
    expect(result.stdout).not.toMatch(/https?:\/\/[A-Za-z0-9]/)
  })

  it('passes the remote exit code through unchanged', () => {
    const sb = makeSandbox()
    for (const code of [0, 1, 2, 3]) {
      const result = run(sb, ['--app-url', 'https://app.test'], { SSH_STUB_EXIT: String(code) })
      expect(result.status).toBe(code)
    }
  })

  it('normalises an SSH transport failure (255) to code 3', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], { SSH_STUB_EXIT: '255' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('SSH connection')
    // The remote script never ran, so this is an infrastructure failure.
    expect(result.stderr).toContain('the remote script did not run')
  })

  it('runs the remote launcher inside the configured checkout', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], { SSH_STUB_EXIT: '0' })
    expect(result.status).toBe(0)
    const command = remoteCommand(sb)
    expect(command).toContain(`cd '${sb.remoteDir}'`)
    expect(command).toContain("sh 'scripts/run-ocr-regression.sh'")
  })

  it('creates the remote checkout directory before entering it', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], { SSH_STUB_EXIT: '0' })
    expect(result.status).toBe(0)
    const command = remoteCommand(sb) ?? ''
    expect(command).toContain(`mkdir -p '${sb.remoteDir}'`)
    // The directory must be created before the launcher tries to enter it.
    expect(command.indexOf(`mkdir -p '${sb.remoteDir}'`)).toBeLessThan(
      command.indexOf(`cd '${sb.remoteDir}'`),
    )
  })

  it('creates a missing remote directory instead of failing on it', () => {
    const sb = makeSandbox()
    const missing = join(sb.root, 'created-on-demand')
    const result = run(sb, ['--app-url', 'https://app.test'], {
      SSH_STUB_EXEC: '1',
      OCR_REGRESSION_REMOTE_DIR: missing,
      OCR_REGRESSION_RUNNER: sb.runner,
      STUB_EXIT: '0',
    })
    // The launcher itself creates the path, so its absence is not fatal.
    expect(existsSync(missing)).toBe(true)
    // The freshly created directory holds no checkout, so the run still fails
    // as an infrastructure error rather than reporting a false success.
    expect(result.status).toBe(3)
    // The failure must not be silent: the missing checkout is reported.
    expect(result.stderr).toContain('remote script')
    expect(result.stderr).toContain('not found')
  })

  it('forwards the application URL and data directory to the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, [], {
      OCR_REGRESSION_APP_URL: 'https://app.test',
      OCR_REGRESSION_DATA_DIR: sb.dataDir,
      SSH_STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
    const command = remoteCommand(sb)
    expect(command).toContain(`OCR_REGRESSION_APP_URL='https://app.test'`)
    expect(command).toContain(`OCR_REGRESSION_DATA_DIR='${sb.dataDir}'`)
  })

  it('lets a command-line option override the forwarded environment', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://cli.test'], {
      OCR_REGRESSION_APP_URL: 'https://env.test',
      SSH_STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
    const command = remoteCommand(sb)
    expect(command).toContain("OCR_REGRESSION_APP_URL='https://cli.test'")
    expect(command).not.toContain('https://env.test')
  })

  it('forwards the engine list to the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--engines', 'tesseract,paddleocr'], {
      SSH_STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_REGRESSION_ENGINES='tesseract,paddleocr'")
  })

  it('forwards the engines environment variable to the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], {
      OCR_REGRESSION_ENGINES: 'paddleocr',
      SSH_STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_REGRESSION_ENGINES='paddleocr'")
  })

  it('forwards the preprocessing modes to the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], {
      OCR_REGRESSION_PREPROCESSING_MODES: 'on,off',
      SSH_STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_REGRESSION_PREPROCESSING_MODES='on,off'")
  })

  it('forwards the engine-init timeout option to the remote script', () => {
    const sb = makeSandbox()
    const result = run(
      sb,
      ['--app-url', 'https://app.test', '--engine-init-timeout-ms', '123456'],
      { SSH_STUB_EXIT: '0' },
    )
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS='123456'")
  })

  it('forwards the engine-init-timeout environment variable to the remote script', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], {
      OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS: '654321',
      SSH_STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
    expect(remoteCommand(sb)).toContain("OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS='654321'")
  })

  it('quotes values with shell metacharacters for the remote shell', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], {
      OCR_REGRESSION_DATA_DIR: "/data'; touch /tmp/pwned; #",
      SSH_STUB_EXIT: '0',
    })
    expect(result.status).toBe(0)
    const command = remoteCommand(sb)
    // The value must be a single safely quoted word, not a command sequence.
    expect(command).toContain(`'/data'\\''; touch /tmp/pwned; #'`)
  })

  it('does not print the private key', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--verbose'], { SSH_STUB_EXIT: '0' })
    expect(result.status).toBe(0)
    expect(`${result.stdout}${result.stderr}`).not.toContain('SUPERSECRETKEY')
  })

  it('fails with code 2 when a required connection variable is missing', () => {
    const sb = makeSandbox()
    const missingHost = run(sb, ['--app-url', 'https://app.test'], { SSH_HOST: '' })
    expect(missingHost.status).toBe(2)
    expect(missingHost.stderr).toContain('SSH_HOST is required')

    const missingUser = run(sb, ['--app-url', 'https://app.test'], { SSH_USER: '' })
    expect(missingUser.status).toBe(2)
    expect(missingUser.stderr).toContain('SSH_USER is required')

    const missingKey = run(sb, ['--app-url', 'https://app.test'], { SSH_PRIVATE_KEY: '' })
    expect(missingKey.status).toBe(2)
    expect(missingKey.stderr).toContain('SSH_PRIVATE_KEY is required')
  })

  it('fails with code 2 on an invalid SSH port', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--ssh-port', 'not-a-port'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('SSH port must be a positive integer')
  })

  it('fails with code 2 on a relative remote directory', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test', '--remote-dir', 'relative/dir'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('remote directory must be an absolute path')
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
    const missing = run(sb, ['--app-url'])
    expect(missing.status).toBe(2)
    expect(missing.stderr).toContain('--app-url requires a value')

    const empty = run(sb, ['--app-url='])
    expect(empty.status).toBe(2)
    expect(empty.stderr).toContain('--app-url requires a non-empty value')
  })
})

describe('scripts/run-ocr-regression-ssh.sh exit code chain', () => {
  // End-to-end: the wrapper calls the stubbed `ssh`, which executes the remote
  // command locally, which runs the real `run-ocr-regression.sh` with a stub
  // runner. The exit code of the runner must reach the caller unchanged.
  const runChain = (sb: Sandbox, code: number) =>
    run(sb, ['--app-url', 'https://app.test'], {
      SSH_STUB_EXEC: '1',
      OCR_REGRESSION_DATA_DIR: sb.dataDir,
      OCR_REGRESSION_REPORT_DIR: sb.reportDir,
      OCR_REGRESSION_RUNNER: sb.runner,
      STUB_EXIT: String(code),
    })

  it('propagates a successful run (0) end to end', () => {
    const sb = makeSandbox()
    expect(runChain(sb, 0).status).toBe(0)
  })

  it('propagates a regression mismatch (1) end to end', () => {
    const sb = makeSandbox()
    expect(runChain(sb, 1).status).toBe(1)
  })

  it('propagates an invalid configuration (2) end to end', () => {
    const sb = makeSandbox()
    expect(runChain(sb, 2).status).toBe(2)
  })

  it('propagates an infrastructure error (3) end to end', () => {
    const sb = makeSandbox()
    expect(runChain(sb, 3).status).toBe(3)
  })

  it('does not mask a remote failure as success when the connection succeeds', () => {
    const sb = makeSandbox()
    const result = runChain(sb, 1)
    expect(result.status).not.toBe(0)
  })

  it('reports a missing remote checkout as code 3, never as success', () => {
    const sb = makeSandbox()
    const result = run(sb, ['--app-url', 'https://app.test'], {
      SSH_STUB_EXEC: '1',
      OCR_REGRESSION_REMOTE_DIR: join(sb.root, 'does-not-exist'),
      OCR_REGRESSION_RUNNER: sb.runner,
      STUB_EXIT: '0',
    })
    expect(result.status).toBe(3)
    // A bare exit code is not enough: the CI log must explain that the remote
    // checkout (and therefore the remote script) is missing.
    expect(result.stderr).toContain('scripts/run-ocr-regression.sh')
    expect(result.stderr).toContain('checkout is missing')
  })

  it('delivers the requested preprocessing modes to the remote runner', () => {
    // The remote launcher must not silently drop the requested modes: the runner
    // has to observe exactly the value the caller set.
    const sb = makeSandbox()
    const runner = join(sb.root, 'recording-runner.mjs')
    writeFileSync(
      runner,
      `import { writeFileSync } from 'node:fs'\n` +
        `writeFileSync(process.env.MODES_OUT, process.env.OCR_REGRESSION_PREPROCESSING_MODES ?? '')\n`,
    )
    const modesOut = join(sb.root, 'modes.out')
    const result = run(sb, ['--app-url', 'https://app.test', '--engines', 'tesseract'], {
      SSH_STUB_EXEC: '1',
      OCR_REGRESSION_DATA_DIR: sb.dataDir,
      OCR_REGRESSION_REPORT_DIR: sb.reportDir,
      OCR_REGRESSION_RUNNER: runner,
      OCR_REGRESSION_PREPROCESSING_MODES: 'on,off',
      // The research path needs the tooling bundle; build it through a stub so
      // the test does not run a real Vite build.
      OCR_REGRESSION_TOOLING_DIR: '',
      OCR_TOOLING_APP_COMMIT: 'test-commit',
      OCR_TOOLING_BUILD_DIR: join(sb.root, 'tooling-build'),
      OCR_TOOLING_BUILD_CMD:
        'mkdir -p "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump" && ' +
        ': > "$OCR_TOOLING_OUTPUT_DIR/scripts/ocr-dump/recognition-probe.html"',
      MODES_OUT: modesOut,
    })
    expect(result.status).toBe(0)
    expect(readFileSync(modesOut, 'utf8')).toBe('on,off')
  })
})
