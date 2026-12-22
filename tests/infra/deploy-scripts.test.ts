import { spawn, spawnSync } from 'node:child_process'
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

const remoteScript = join(repoRoot, 'scripts/deploy-remote.sh')
const wrapperScript = join(repoRoot, 'scripts/deploy-production.sh')

// The two production repositories. The tests use the real values so the
// cross-profile guards are exercised against what the scripts actually deploy.
const MEDICAL_REPO = 'cr.yandex/crpkcqhgeamudki4i7cc/confidentscan-ocr'
const READER_REPO = 'cr.yandex/crpkcqhgeamudki4i7cc/ocr-reader'

// A compose manifest that follows the production `${IMAGE_NAME:-<repo>}`
// pattern, so the remote script can read the repository baked into the
// installed manifest.
const composeSample = (repo: string) =>
  `services:\n  web:\n    image: '\${IMAGE_NAME:-${repo}}:\${IMAGE_TAG:?x}'\n`

// A compose manifest whose default image derives from the Container Registry
// ID, mirroring the production `compose.yaml` / `compose.ocr-reader.yaml`.
const nestedComposeSample = (repo: string, registryId = 'crpkcqhgeamudki4i7cc') =>
  `services:\n  web:\n    image: '\${IMAGE_NAME:-cr.yandex/\${REGISTRY_ID:-${registryId}}/${repo}}:\${IMAGE_TAG:?x}'\n`

const COMPOSE_SAMPLE = composeSample('pkg.sourcecraft.tech/cr/team/app')
const COMPOSE_SAMPLE_READER = composeSample('pkg.sourcecraft.tech/cr/team/app-reader')

// Stubs emulate the parts of the VDS toolchain the remote script depends on.
// `docker` records every call and can be told to fail pull/up for a given tag;
// `curl` reports the running tag as healthy unless it is marked unhealthy.
const DOCKER_STUB = `#!/bin/sh
if [ "$1" = "login" ]; then cat > "\${SIM_LOGIN_STDIN:-/dev/null}"; fi
echo "docker $*" >> "$SIM_LOG"
if [ "$1" = "login" ] && [ "$2" = "\${FAKE_LOGIN_FAIL_HOST:-}" ]; then exit 1; fi
if [ "$1" = "pull" ] && [ "$2" = "\${FAKE_DOCKER_PULL_FAIL_REF:-}" ]; then exit 1; fi
if [ "$1" = "compose" ] && [ "$2" = "config" ] && [ "$3" = "--images" ]; then echo "\${FAKE_COMPOSE_IMAGE:-}"; exit 0; fi
if [ "$1" = "compose" ] && [ "$2" = "ps" ] && [ "$3" = "-q" ]; then printf '%s' "\${FAKE_CONTAINER_ID-cid-123}"; exit 0; fi
if [ "$1" = "inspect" ]; then printf '%s' "\${FAKE_CONTAINER_HEALTH:-}"; exit 0; fi
# Identity probe (docker run ... grep ... index.html): succeed by default so a
# normal deploy passes, and fail for the image reference a test marks as wrong.
if [ "$1" = "run" ]; then
  if [ "$5" = "\${FAKE_IDENTITY_FAIL_REF:-__none__}" ]; then exit 1; fi
  exit 0
fi
if [ "$1" = "compose" ] && [ "$2" = "pull" ] && [ "$IMAGE_TAG" = "\${FAKE_PULL_FAIL_TAG:-}" ]; then exit 1; fi
if [ "$1" = "compose" ] && [ "$2" = "up" ] && [ "$IMAGE_TAG" = "\${FAKE_UP_FAIL_TAG:-}" ]; then exit 1; fi
if [ "$1" = "compose" ] && [ "$2" = "up" ]; then echo "$IMAGE_TAG" > "$SIM_RUNNING"; fi
if [ "$1" = "compose" ] && [ "$2" = "pull" ]; then echo "docker compose pull \${IMAGE_NAME}:\${IMAGE_TAG}" >> "$SIM_LOG"; fi
exit 0
`

const CURL_STUB = `#!/bin/sh
echo "curl $*" >> "$SIM_LOG"
case "$*" in
  *computeMetadata*|*metadata*)
    printf '%s' "\${FAKE_METADATA_RESPONSE:-}"
    exit 0
    ;;
esac
running="$(cat "$SIM_RUNNING" 2>/dev/null || true)"
[ "$running" = "\${FAKE_UNHEALTHY_TAG:-}" ] && exit 1
exit 0
`

const SSH_STUB = `#!/bin/sh
printf '%s\\n' "$@" > "$SSH_ARGS_FILE"
cat > "$SSH_STDIN_FILE"
exit 0
`

type Profile = 'medical' | 'reader'

interface Sandbox {
  root: string
  deployDir: string
  binDir: string
  log: string
  running: string
}

const sandboxes: string[] = []

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

const makeSandbox = (profile: Profile = 'medical'): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-scripts-'))
  sandboxes.push(root)
  const deployDir = join(root, 'deploy')
  const binDir = join(root, 'bin')
  mkdirSync(deployDir)
  mkdirSync(binDir)
  const env =
    profile === 'reader'
      ? 'IMAGE_NAME=pkg.sourcecraft.tech/cr/team/app-reader\nIMAGE_TAG=sha-old\n'
      : 'IMAGE_NAME=pkg.sourcecraft.tech/cr/team/app\nIMAGE_TAG=sha-old\n'
  writeFileSync(join(deployDir, '.env'), env)
  writeFileSync(
    join(deployDir, 'compose.yaml'),
    profile === 'reader' ? COMPOSE_SAMPLE_READER : COMPOSE_SAMPLE,
  )
  const log = join(root, 'docker.log')
  const running = join(root, 'running')
  writeFileSync(log, '')
  writeExecutable(join(binDir, 'docker'), DOCKER_STUB)
  writeExecutable(join(binDir, 'curl'), CURL_STUB)
  writeExecutable(join(binDir, 'ssh'), SSH_STUB)
  return { root, deployDir, binDir, log, running }
}

const envTag = (sb: Sandbox) =>
  /^IMAGE_TAG=(.*)$/m.exec(readFileSync(join(sb.deployDir, '.env'), 'utf8'))?.[1] ?? ''

const runningTag = (sb: Sandbox) => {
  try {
    return readFileSync(sb.running, 'utf8').trim()
  } catch {
    return ''
  }
}

// Variables the deploy scripts read. The CI workflow exports `IMAGE_NAME` and
// `OCR_READER_IMAGE_NAME` at the workflow level, so a raw `...process.env` would
// leak the Medical Parser image into the remote script and make the reader
// profile tests depend on the ambient environment. Strip every deploy variable
// so each test controls its own profile explicitly.
const DEPLOY_ENV_KEYS = [
  'IMAGE_NAME',
  'IMAGE_TAG',
  'OCR_READER_IMAGE_NAME',
  'MEDICAL_IMAGE_NAME',
  'READER_IMAGE_NAME',
  'REGISTRY_ID',
  'MEDICAL_DEPLOY_PATH',
  'READER_DEPLOY_PATH',
  'MEDICAL_APP_PORT',
  'READER_APP_PORT',
  'DEPLOY_APP',
  'DEPLOY_PATH',
  'APP_PORT',
  'TARGET_TAG',
  'ROLLBACK',
  'RESTORE',
  'EXPECTED_TAG',
  'COMPOSE_B64',
]

const cleanEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env }
  for (const key of DEPLOY_ENV_KEYS) {
    delete env[key]
  }
  return env
}

const runRemote = (sb: Sandbox, extra: Record<string, string> = {}) =>
  spawnSync('sh', [remoteScript], {
    encoding: 'utf8',
    env: {
      ...cleanEnv(),
      PATH: `${sb.binDir}:${process.env.PATH}`,
      DEPLOY_PATH: sb.deployDir,
      SIM_LOG: sb.log,
      SIM_RUNNING: sb.running,
      DEPLOY_HEALTH_RETRIES: '1',
      DEPLOY_HEALTH_DELAY: '0',
      COMPOSE_B64: Buffer.from(COMPOSE_SAMPLE).toString('base64'),
      // A metadata IAM token is available by default so the registry access
      // step succeeds; individual tests override it to exercise the failure
      // paths.
      FAKE_METADATA_RESPONSE: JSON.stringify({ access_token: 'IAMTOKEN', expires_in: 3600 }),
      ...extra,
    },
  })

const runWrapper = (sb: Sandbox, extra: Record<string, string> = {}, args: string[] = []) =>
  spawnSync('sh', [wrapperScript, ...args], {
    encoding: 'utf8',
    env: {
      ...cleanEnv(),
      PATH: `${sb.binDir}:${process.env.PATH}`,
      SSH_HOST: 'vds.example',
      SSH_USER: 'deploy',
      SSH_PORT: '22',
      SSH_PRIVATE_KEY: '-----BEGIN KEY-----\nSUPERSECRETKEY\n-----END KEY-----',
      IMAGE_NAME: 'pkg.sourcecraft.tech/cr/team/app',
      DEPLOY_PATH: sb.deployDir,
      SSH_ARGS_FILE: join(sb.root, 'ssh-args'),
      SSH_STDIN_FILE: join(sb.root, 'ssh-stdin'),
      ...extra,
    },
  })

const sleep = (seconds: number) => spawnSync('sleep', [String(seconds)])

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('deploy-remote.sh behaviour', () => {
  it('updates .env and the running tag on a successful deploy', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new' })
    expect(result.status).toBe(0)
    expect(envTag(sb)).toBe('sha-new')
    expect(runningTag(sb)).toBe('sha-new')
  })

  it('logs in to the registry with a metadata IAM token before pulling', () => {
    const sb = makeSandbox()
    const loginStdin = join(sb.root, 'login-stdin')
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: 'pkg.sourcecraft.tech/cr/team/app',
      FAKE_METADATA_RESPONSE: JSON.stringify({ access_token: 'IAMTOKEN', expires_in: 3600 }),
      SIM_LOGIN_STDIN: loginStdin,
    })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain('docker login pkg.sourcecraft.tech --username iam --password-stdin')
    expect(readFileSync(loginStdin, 'utf8')).toBe('IAMTOKEN')
    // The token is passed through stdin, never on the command line.
    expect(log).not.toContain('IAMTOKEN')
  })

  it('aborts with a clear message when the image to deploy cannot be determined', () => {
    const sb = makeSandbox()
    // Remove IMAGE_NAME from .env and do not provide it in the environment, so
    // neither the deploy directory nor compose resolves an image.
    writeFileSync(join(sb.deployDir, '.env'), 'IMAGE_TAG=sha-old\n')
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', IMAGE_NAME: '' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Cannot determine the image to deploy')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('resolves the image from docker compose config when IMAGE_NAME and .env are absent', () => {
    const sb = makeSandbox()
    rmSync(join(sb.deployDir, '.env'), { force: true })
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: '',
      FAKE_COMPOSE_IMAGE: 'pkg.sourcecraft.tech/cr/team/app:sha-new',
    })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain('docker login pkg.sourcecraft.tech --username iam --password-stdin')
    expect(log).toContain('docker pull pkg.sourcecraft.tech/cr/team/app:sha-new')
  })

  it('resolves the registry host from .env when IMAGE_NAME is not in the environment', () => {
    const sb = makeSandbox()
    const loginStdin = join(sb.root, 'login-stdin')
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: '',
      SIM_LOGIN_STDIN: loginStdin,
    })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain('docker login pkg.sourcecraft.tech --username iam --password-stdin')
    expect(log).toContain('docker pull pkg.sourcecraft.tech/cr/team/app:sha-new')
    expect(readFileSync(loginStdin, 'utf8')).toBe('IAMTOKEN')
  })

  it('resolves a ${REGISTRY_ID} reference from .env when compose cannot resolve the image', () => {
    const sb = makeSandbox()
    writeFileSync(
      join(sb.deployDir, '.env'),
      'REGISTRY_ID=exampleid\nIMAGE_NAME=cr.yandex/${REGISTRY_ID}/confidentscan-ocr\nIMAGE_TAG=sha-old\n',
    )
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', IMAGE_NAME: '' })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain('docker login cr.yandex --username iam --password-stdin')
    expect(log).toContain('docker pull cr.yandex/exampleid/confidentscan-ocr:sha-new')
  })

  it('verifies the target image with a trial pull before switching the tag', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: 'pkg.sourcecraft.tech/cr/team/app',
    })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    const trial = log.indexOf('docker pull pkg.sourcecraft.tech/cr/team/app:sha-new')
    const pull = log.indexOf('docker compose pull')
    expect(trial).toBeGreaterThanOrEqual(0)
    expect(pull).toBeGreaterThan(trial)
    // The trial-pull reference equals what compose pulls.
    expect(log).toContain('docker compose pull pkg.sourcecraft.tech/cr/team/app:sha-new')
  })

  it('aborts with a clear message when the metadata IAM token is unavailable', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: 'pkg.sourcecraft.tech/cr/team/app',
      FAKE_METADATA_RESPONSE: '',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('no IAM token from the metadata service')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('aborts with a clear message when docker login fails', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: 'pkg.sourcecraft.tech/cr/team/app',
      FAKE_LOGIN_FAIL_HOST: 'pkg.sourcecraft.tech',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('docker login failed')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('aborts with a clear message when the trial pull fails', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: 'pkg.sourcecraft.tech/cr/team/app',
      FAKE_DOCKER_PULL_FAIL_REF: 'pkg.sourcecraft.tech/cr/team/app:sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('pulling pkg.sourcecraft.tech/cr/team/app:sha-new failed')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('creates the deployment directory when it is missing', () => {
    const sb = makeSandbox()
    rmSync(sb.deployDir, { recursive: true, force: true })
    expect(existsSync(sb.deployDir)).toBe(false)
    // On a fresh host there is no `.env`; the image comes from the default
    // baked into compose.yaml, which `docker compose config` resolves.
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      FAKE_COMPOSE_IMAGE: 'cr.yandex/crpkcqhgeamudki4i7cc/confidentscan-ocr:sha-new',
    })
    expect(result.status).toBe(0)
    expect(existsSync(sb.deployDir)).toBe(true)
    expect(readFileSync(join(sb.deployDir, 'compose.yaml'), 'utf8')).toBe(COMPOSE_SAMPLE)
  })

  it('installs compose.yaml on the first deploy from the provided manifest', () => {
    const sb = makeSandbox()
    rmSync(join(sb.deployDir, 'compose.yaml'), { force: true })
    const result = runRemote(sb, { TARGET_TAG: 'sha-new' })
    expect(result.status).toBe(0)
    expect(readFileSync(join(sb.deployDir, 'compose.yaml'), 'utf8')).toBe(COMPOSE_SAMPLE)
  })

  it('does not overwrite an existing compose.yaml', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      COMPOSE_B64: Buffer.from('services:\n  other: {}\n').toString('base64'),
    })
    expect(result.status).toBe(0)
    expect(readFileSync(join(sb.deployDir, 'compose.yaml'), 'utf8')).toBe(COMPOSE_SAMPLE)
  })

  it('fails when compose.yaml is missing and no manifest is provided', () => {
    const sb = makeSandbox()
    rmSync(join(sb.deployDir, 'compose.yaml'), { force: true })
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', COMPOSE_B64: '' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('no compose manifest was provided')
  })

  it('rejects a tag with shell metacharacters before touching .env', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: "sha'; touch /tmp/pwned; #" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid TARGET_TAG')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).toBe('')
  })

  it('rejects a tag containing a newline (line-based validation bypass)', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-ok\nrm -rf /' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid TARGET_TAG')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).toBe('')
  })

  it('rejects the floating latest tag before touching .env', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'latest' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('latest')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).toBe('')
  })

  it('rolls back to the previous tag when docker compose pull fails', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', FAKE_PULL_FAIL_TAG: 'sha-new' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Rolling back to previous tag sha-old')
    expect(envTag(sb)).toBe('sha-old')
    expect(runningTag(sb)).toBe('sha-old')
  })

  it('rolls back to the previous tag when docker compose up fails', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', FAKE_UP_FAIL_TAG: 'sha-new' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Rolling back to previous tag sha-old')
    expect(envTag(sb)).toBe('sha-old')
  })

  it('skips the automatic rollback when the previous tag is not in the registry', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      FAKE_UP_FAIL_TAG: 'sha-new',
      FAKE_DOCKER_PULL_FAIL_REF: 'pkg.sourcecraft.tech/cr/team/app:sha-old',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Previous tag sha-old is not available in the registry')
    expect(result.stderr).not.toContain('Rolling back to previous tag sha-old')
  })

  it('rolls back to the previous tag when the health check fails', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', FAKE_UNHEALTHY_TAG: 'sha-new' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Health check failed for tag sha-new')
    expect(result.stderr).toContain('Rolling back to previous tag sha-old')
    expect(envTag(sb)).toBe('sha-old')
    expect(runningTag(sb)).toBe('sha-old')
  })

  it('rolls back when the container health status is not healthy', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', FAKE_CONTAINER_HEALTH: 'unhealthy' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Health check failed for tag sha-new')
    expect(result.stderr).toContain('Rolling back to previous tag sha-old')
    expect(envTag(sb)).toBe('sha-old')
    expect(runningTag(sb)).toBe('sha-old')
  })

  it('accepts a container without a configured health check', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', FAKE_CONTAINER_HEALTH: '' })
    expect(result.status).toBe(0)
    expect(runningTag(sb)).toBe('sha-new')
  })

  it('resolves the container id through compose instead of a fixed name', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', FAKE_CONTAINER_ID: 'abc123' })
    expect(result.status).toBe(0)
    expect(readFileSync(sb.log, 'utf8')).toContain('docker compose ps -q')
    expect(readFileSync(sb.log, 'utf8')).toContain('docker inspect')
  })

  it('rolls back when compose reports no running container', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new', FAKE_CONTAINER_ID: '' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Rolling back to previous tag sha-old')
  })

  it('refuses to deploy an image that is not the requested application', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      // The identity probe fails for the target image, as it would for a stale
      // or foreign image published under the expected tag.
      FAKE_IDENTITY_FAIL_REF: 'pkg.sourcecraft.tech/cr/team/app:sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("is not the 'medical' application")
    // The running version is left untouched and the wrong image is not started.
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose up')
  })

  it('refuses to deploy a Reader image that is not the Reader application', () => {
    const sb = makeSandbox('reader')
    const result = runRemote(sb, {
      DEPLOY_APP: 'reader',
      APP_PORT: '8081',
      TARGET_TAG: 'sha-new',
      COMPOSE_B64: Buffer.from(COMPOSE_SAMPLE_READER).toString('base64'),
      FAKE_IDENTITY_FAIL_REF: 'pkg.sourcecraft.tech/cr/team/app-reader:sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("is not the 'reader' application")
    expect(envTag(sb)).toBe('sha-old')
  })

  it('records the previously deployed tag for a later rollback', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new' })
    expect(result.status).toBe(0)
    expect(readFileSync(join(sb.deployDir, '.deploy.previous'), 'utf8').trim()).toBe('sha-old')
  })

  it('does not record a rollback anchor for a tag that is not in the registry', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      FAKE_DOCKER_PULL_FAIL_REF: 'pkg.sourcecraft.tech/cr/team/app:sha-old',
    })
    expect(result.status).toBe(0)
    // The `.env` value was seeded by provisioning and never published; it must
    // not become a rollback anchor that points at a missing image.
    expect(existsSync(join(sb.deployDir, '.deploy.previous'))).toBe(false)
    expect(result.stderr).toContain('Previous tag sha-old is not available in the registry')
  })

  it('does not overwrite a valid anchor when the current previous tag is missing', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-anchor\n')
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-new',
      FAKE_DOCKER_PULL_FAIL_REF: 'pkg.sourcecraft.tech/cr/team/app:sha-old',
    })
    expect(result.status).toBe(0)
    expect(readFileSync(join(sb.deployDir, '.deploy.previous'), 'utf8').trim()).toBe('sha-anchor')
  })

  it('does not overwrite the rollback anchor when the same tag is re-applied', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-anchor\n')
    const result = runRemote(sb, { TARGET_TAG: 'sha-old' })
    expect(result.status).toBe(0)
    expect(readFileSync(join(sb.deployDir, '.deploy.previous'), 'utf8').trim()).toBe('sha-anchor')
  })

  it('fails the first deploy without an anchor with a clear diagnostic', () => {
    const sb = makeSandbox()
    rmSync(join(sb.deployDir, '.env'), { force: true })
    const result = runRemote(sb, {
      TARGET_TAG: 'sha-first',
      FAKE_UP_FAIL_TAG: 'sha-first',
      FAKE_COMPOSE_IMAGE: 'pkg.sourcecraft.tech/cr/team/app:sha-first',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("No previous tag recorded for the 'medical' stack")
    // It must not fall back to another product's tag.
    expect(result.stderr).not.toContain(READER_REPO)
  })

  it('re-applies the recorded previous tag in rollback mode', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-previous\n')
    const result = runRemote(sb, { ROLLBACK: '1' })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('Rolling back to previous tag sha-previous')
    expect(envTag(sb)).toBe('sha-previous')
    expect(runningTag(sb)).toBe('sha-previous')
  })

  it('fails cleanly in rollback mode when the recorded anchor is not in the registry', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-gone\n')
    const result = runRemote(sb, {
      ROLLBACK: '1',
      FAKE_DOCKER_PULL_FAIL_REF: 'pkg.sourcecraft.tech/cr/team/app:sha-gone',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Rollback anchor sha-gone is not available in the registry')
    // `.env` must not be switched to a missing tag.
    expect(envTag(sb)).toBe('sha-old')
  })

  it('skips a late rollback when a newer deploy superseded the failed tag', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-anchor\n')
    writeFileSync(
      join(sb.deployDir, '.env'),
      'IMAGE_NAME=pkg.sourcecraft.tech/cr/team/app\nIMAGE_TAG=sha-newer\n',
    )
    const result = runRemote(sb, { ROLLBACK: '1', EXPECTED_TAG: 'sha-failed' })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('a newer deploy superseded it')
    expect(envTag(sb)).toBe('sha-newer')
    expect(readFileSync(join(sb.deployDir, '.deploy.previous'), 'utf8').trim()).toBe('sha-anchor')
  })

  it('rolls back when the failed tag is still the running one', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-anchor\n')
    const result = runRemote(sb, { ROLLBACK: '1', EXPECTED_TAG: 'sha-old' })
    expect(result.status).toBe(0)
    expect(envTag(sb)).toBe('sha-anchor')
  })

  it('reports no previous working version when the anchor equals the failed tag', () => {
    const sb = makeSandbox()
    // The anchor points at the tag the stack is already running, so restoring it
    // would re-apply the very image whose smoke check just failed.
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-old\n')
    const result = runRemote(sb, { ROLLBACK: '1', EXPECTED_TAG: 'sha-old' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('there is no previous working version to restore')
    expect(envTag(sb)).toBe('sha-old')
  })

  it('fails the rollback when no previous tag was recorded', () => {
    const sb = makeSandbox()
    rmSync(join(sb.deployDir, '.deploy.previous'), { force: true })
    const result = runRemote(sb, { ROLLBACK: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('No previous tag recorded')
  })

  it('fails the rollback when the anchor cannot be started', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-anchor\n')
    const result = runRemote(sb, { ROLLBACK: '1', FAKE_UP_FAIL_TAG: 'sha-anchor' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Rolling back to previous tag sha-anchor')
    expect(envTag(sb)).toBe('sha-anchor')
  })

  it('rejects a latest tag recorded as a rollback anchor', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'latest\n')
    const result = runRemote(sb, { ROLLBACK: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('latest')
  })

  it('applies an explicit tag in restore mode and keeps the rollback anchor', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-anchor\n')
    const result = runRemote(sb, { RESTORE: '1', TARGET_TAG: 'sha-good' })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('Restoring tag sha-good')
    expect(envTag(sb)).toBe('sha-good')
    expect(runningTag(sb)).toBe('sha-good')
    // The anchor is left untouched, so it is not overwritten with the version
    // that is being rolled away from.
    expect(readFileSync(join(sb.deployDir, '.deploy.previous'), 'utf8').trim()).toBe('sha-anchor')
  })

  it('fails the restore when the requested tag cannot be started', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      RESTORE: '1',
      TARGET_TAG: 'sha-bad',
      FAKE_UP_FAIL_TAG: 'sha-bad',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Restoring tag sha-bad')
  })

  it('rejects an invalid tag in restore mode before touching .env', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { RESTORE: '1', TARGET_TAG: "sha'; touch /tmp/pwned; #" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid TARGET_TAG')
    expect(envTag(sb)).toBe('sha-old')
  })

  it('refuses to deploy while another deploy holds the lock', () => {
    const sb = makeSandbox()
    const lock = join(sb.deployDir, '.deploy.lock')
    const holder = spawn('flock', [lock, 'sleep', '20'])
    sleep(1)
    try {
      const result = runRemote(sb, { TARGET_TAG: 'sha-new', DEPLOY_LOCK_WAIT: '1' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Another deployment is in progress')
      expect(envTag(sb)).toBe('sha-old')
    } finally {
      holder.kill()
    }
  })
})

describe('deploy-remote.sh profile isolation', () => {
  it('deploys the reader profile in its own directory and port', () => {
    const sb = makeSandbox('reader')
    const result = runRemote(sb, {
      DEPLOY_APP: 'reader',
      APP_PORT: '8081',
      TARGET_TAG: 'sha-new',
      COMPOSE_B64: Buffer.from(COMPOSE_SAMPLE_READER).toString('base64'),
    })
    expect(result.status).toBe(0)
    expect(envTag(sb)).toBe('sha-new')
    expect(runningTag(sb)).toBe('sha-new')
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain('127.0.0.1:8081/healthz')
    expect(log).not.toContain('127.0.0.1:8080/healthz')
  })

  it('rolls the reader profile back inside its own directory', () => {
    const sb = makeSandbox('reader')
    const result = runRemote(sb, {
      DEPLOY_APP: 'reader',
      APP_PORT: '8081',
      TARGET_TAG: 'sha-new',
      FAKE_UNHEALTHY_TAG: 'sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Health check failed for tag sha-new')
    expect(result.stderr).toContain('Rolling back to previous tag sha-old')
    expect(envTag(sb)).toBe('sha-old')
    expect(runningTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).toContain('127.0.0.1:8081/healthz')
  })

  it('restores an explicit tag under the reader profile', () => {
    const sb = makeSandbox('reader')
    writeFileSync(join(sb.deployDir, '.deploy.previous'), 'sha-anchor\n')
    const result = runRemote(sb, {
      DEPLOY_APP: 'reader',
      APP_PORT: '8081',
      RESTORE: '1',
      TARGET_TAG: 'sha-good',
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('Restoring tag sha-good')
    expect(envTag(sb)).toBe('sha-good')
    expect(readFileSync(join(sb.deployDir, '.deploy.previous'), 'utf8').trim()).toBe('sha-anchor')
  })

  it('probes the medical profile on its own loopback port', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { TARGET_TAG: 'sha-new' })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain('127.0.0.1:8080/healthz')
    expect(log).not.toContain('127.0.0.1:8081/healthz')
  })

  it('rejects an unknown application profile', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, { DEPLOY_APP: 'bogus', TARGET_TAG: 'sha-new' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Invalid DEPLOY_APP')
    expect(envTag(sb)).toBe('sha-old')
  })

  it('rejects a loopback port that does not match the profile', () => {
    const sb = makeSandbox('reader')
    const result = runRemote(sb, {
      DEPLOY_APP: 'reader',
      APP_PORT: '8080',
      TARGET_TAG: 'sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("does not match the 'reader' profile")
    expect(envTag(sb)).toBe('sha-old')
  })

  it('rejects the other application image before touching .env', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      DEPLOY_APP: 'medical',
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: READER_REPO,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('rejects the medical image under the reader profile (symmetric)', () => {
    const sb = makeSandbox('reader')
    const result = runRemote(sb, {
      DEPLOY_APP: 'reader',
      APP_PORT: '8081',
      TARGET_TAG: 'sha-new',
      IMAGE_NAME: MEDICAL_REPO,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('rejects the other application compose manifest before touching .env', () => {
    const sb = makeSandbox('reader')
    // The installed manifest carries the real reader repository while the
    // deploy resolves a benign image, so the manifest guard is exercised on its
    // own.
    writeFileSync(join(sb.deployDir, 'compose.yaml'), composeSample(READER_REPO))
    const result = runRemote(sb, { DEPLOY_APP: 'medical', TARGET_TAG: 'sha-new' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('compose manifest belongs to the other application')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('resolves a nested REGISTRY_ID default in the installed manifest for the guard', () => {
    const sb = makeSandbox('reader')
    // The production manifests derive the default image from REGISTRY_ID; the
    // guard must resolve that nesting to still recognise the other product.
    writeFileSync(join(sb.deployDir, 'compose.yaml'), nestedComposeSample('ocr-reader'))
    const result = runRemote(sb, { DEPLOY_APP: 'medical', TARGET_TAG: 'sha-new' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('compose manifest belongs to the other application')
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('derives the profile repositories from REGISTRY_ID for the cross-profile guards', () => {
    const sb = makeSandbox()
    // With a custom registry ID the foreign repository is derived from it, so
    // the reader image under that registry is still recognised and refused.
    const result = runRemote(sb, {
      DEPLOY_APP: 'medical',
      TARGET_TAG: 'sha-new',
      REGISTRY_ID: 'exampleid',
      IMAGE_NAME: 'cr.yandex/exampleid/ocr-reader',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(envTag(sb)).toBe('sha-old')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('compose pull')
  })

  it('rejects the other application deploy path before touching .env', () => {
    const sb = makeSandbox()
    const result = runRemote(sb, {
      DEPLOY_APP: 'medical',
      DEPLOY_PATH: '/opt/ocr-reader',
      TARGET_TAG: 'sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('for the other application')
    expect(envTag(sb)).toBe('sha-old')
  })
})

describe('deploy-production.sh behaviour', () => {
  it('runs the remote script over ssh with the requested tag', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-new' })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("TARGET_TAG='sha-new'")
    expect(args).toContain("DEPLOY_APP='medical'")
    expect(args).toContain("APP_PORT='8080'")
    expect(args).toContain("IMAGE_NAME='pkg.sourcecraft.tech/cr/team/app'")
    const composeB64 = /COMPOSE_B64='([A-Za-z0-9+/=]+)'/.exec(args)?.[1] ?? ''
    expect(Buffer.from(composeB64, 'base64').toString('utf8')).toBe(
      readFileSync(join(repoRoot, 'compose.yaml'), 'utf8'),
    )
    const stdin = readFileSync(join(sb.root, 'ssh-stdin'), 'utf8')
    expect(stdin).toBe(readFileSync(remoteScript, 'utf8'))
  })

  it('selects the reader manifest, path and port for the reader profile', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { DEPLOY_APP: 'reader', DEPLOY_PATH: '', IMAGE_TAG: 'sha-new' })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("DEPLOY_APP='reader'")
    expect(args).toContain("DEPLOY_PATH='/opt/ocr-reader'")
    expect(args).toContain("APP_PORT='8081'")
    const composeB64 = /COMPOSE_B64='([A-Za-z0-9+/=]+)'/.exec(args)?.[1] ?? ''
    expect(Buffer.from(composeB64, 'base64').toString('utf8')).toBe(
      readFileSync(join(repoRoot, 'compose.ocr-reader.yaml'), 'utf8'),
    )
  })

  it('derives the reader repository from OCR_READER_IMAGE_NAME, never the global IMAGE_NAME', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      DEPLOY_APP: 'reader',
      DEPLOY_PATH: '',
      IMAGE_TAG: 'sha-new',
      // The shared workflow env would export the Medical Parser repository;
      // the reader profile must ignore it.
      IMAGE_NAME: 'cr.yandex/crpkcqhgeamudki4i7cc/confidentscan-ocr',
      OCR_READER_IMAGE_NAME: 'cr.yandex/example/ocr-reader-alt',
    })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("IMAGE_NAME='cr.yandex/example/ocr-reader-alt'")
  })

  it('falls back to the commit tag when IMAGE_TAG is empty', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: '', SOURCECRAFT_COMMIT_SHORT_SHA: 'abc1234' })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("TARGET_TAG='sha-abc1234'")
  })

  it('rejects an invalid tag before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: "sha'; touch /tmp/pwned; #" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid IMAGE_TAG')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects a tag containing a newline before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-ok\nrm -rf /' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid IMAGE_TAG')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects the floating latest tag before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'latest' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('latest')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects an unknown application profile', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { DEPLOY_APP: 'bogus', IMAGE_TAG: 'sha-new' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Invalid DEPLOY_APP')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects the other application image before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      DEPLOY_APP: 'medical',
      IMAGE_NAME: READER_REPO,
      IMAGE_TAG: 'sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects the other application deploy path before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      DEPLOY_APP: 'medical',
      DEPLOY_PATH: '/opt/ocr-reader',
      IMAGE_TAG: 'sha-new',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('for the other application')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects a DEPLOY_PATH containing a single quote', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-new', DEPLOY_PATH: "/srv/it's" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid DEPLOY_PATH')
  })

  it('rejects a DEPLOY_PATH containing a newline', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-new', DEPLOY_PATH: '/opt/x\nEVIL=1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid DEPLOY_PATH')
  })

  it('does not print secret values', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-new' })
    expect(`${result.stdout}${result.stderr}`).not.toContain('SUPERSECRETKEY')
  })

  it('marks the remote call as a deploy by default', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-new' })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("ROLLBACK='0'")
  })

  it('asks the server to roll back in rollback mode without requiring a tag', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: '' }, ['rollback'])
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("ROLLBACK='1'")
    expect(args).toContain("TARGET_TAG=''")
  })

  it('passes the failed tag to rollback mode so a late rollback can be skipped', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-failed' }, ['rollback'])
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("ROLLBACK='1'")
    expect(args).toContain("EXPECTED_TAG='sha-failed'")
  })

  it('passes the deployed branch tag to rollback mode so the guard matches the running tag', () => {
    const sb = makeSandbox()
    // The branch deploy runs from a different commit than the tag it deploys:
    // `branch-deploy.sh` prints `sha-<12-char branch-tip sha>`, so the workflow
    // commit fallback would never match the running tag and the remote guard
    // would skip the rollback. The deployed tag must be forwarded explicitly.
    const branchTag = 'sha-0123456789ab'
    const result = runWrapper(
      sb,
      { IMAGE_TAG: branchTag, SOURCECRAFT_COMMIT_SHORT_SHA: 'deadbee' },
      ['rollback'],
    )
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("ROLLBACK='1'")
    expect(args).toContain(`EXPECTED_TAG='${branchTag}'`)
    expect(args).not.toContain("EXPECTED_TAG='sha-deadbee'")
  })

  it('rejects an unknown mode', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-new' }, ['bogus'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Usage:')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('asks the server to restore an explicit tag in restore mode', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: 'sha-good' }, ['restore'])
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("RESTORE='1'")
    expect(args).toContain("ROLLBACK='0'")
    expect(args).toContain("TARGET_TAG='sha-good'")
  })

  it('requires an explicit tag in restore mode', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_TAG: '' }, ['restore'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('IMAGE_TAG is required for restore')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })
})
