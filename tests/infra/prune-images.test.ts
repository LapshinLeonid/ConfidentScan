import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const pruneScript = join(repoRoot, 'scripts/prune-images.sh')
const wrapperScript = join(repoRoot, 'scripts/prune-production.sh')

// Synthetic registry so the suite never depends on the production Container
// Registry id. Switching the real registry must not require touching these
// expectations: the scripts derive both repositories from `REGISTRY_ID`, and
// the helpers below pin that variable to this value.
const TEST_REGISTRY_ID = 'test-registry'
const MEDICAL_REPO = `cr.yandex/${TEST_REGISTRY_ID}/confidentscan-ocr`
const READER_REPO = `cr.yandex/${TEST_REGISTRY_ID}/ocr-reader`
// A second, unrelated registry id used to prove the default repository tracks
// `REGISTRY_ID` instead of the compiled-in production value.
const SWITCHED_REGISTRY_ID = 'switched-registry'

// `docker` stub: lists the tags from FAKE_TAGS, resolves creation times from
// the SIM_CREATED map file ("<tag> <rfc3339>" per line) and records every call.
const DOCKER_STUB = `#!/bin/sh
echo "docker $*" >> "$SIM_LOG"
if [ "$1" = "image" ] && [ "$2" = "ls" ]; then
  printf '%s\\n' \${FAKE_TAGS:-}
  exit 0
fi
if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  tag=""
  for arg in "$@"; do
    case "$arg" in *:*) tag="\${arg##*:}" ;; esac
  done
  line="$(grep "^$tag " "$SIM_CREATED" 2>/dev/null | head -n 1)"
  [ -n "$line" ] && printf '%s\\n' "\${line#* }"
  exit 0
fi
if [ "$1" = "image" ] && [ "$2" = "rm" ]; then
  case "$3" in *:"\${FAKE_RM_FAIL_TAG:-__none__}") exit 1 ;; esac
  exit 0
fi
exit 0
`

const SSH_STUB = `#!/bin/sh
printf '%s\\n' "$@" > "$SSH_ARGS_FILE"
cat > "$SSH_STDIN_FILE"
exit 0
`

interface Sandbox {
  root: string
  deployDir: string
  binDir: string
  log: string
  created: string
}

const sandboxes: string[] = []

const writeExecutable = (path: string, contents: string) => {
  writeFileSync(path, contents)
  chmodSync(path, 0o755)
}

const makeSandbox = (): Sandbox => {
  const root = mkdtempSync(join(tmpdir(), 'prune-images-'))
  sandboxes.push(root)
  const deployDir = join(root, 'deploy')
  const binDir = join(root, 'bin')
  mkdirSync(deployDir)
  mkdirSync(binDir)
  writeFileSync(join(deployDir, '.env'), 'IMAGE_NAME=repo/img\nIMAGE_TAG=sha-current\n')
  writeFileSync(join(deployDir, '.deploy.previous'), 'sha-previous\n')
  const log = join(root, 'docker.log')
  const created = join(root, 'created')
  writeFileSync(log, '')
  writeFileSync(created, '')
  writeExecutable(join(binDir, 'docker'), DOCKER_STUB)
  writeExecutable(join(binDir, 'ssh'), SSH_STUB)
  return { root, deployDir, binDir, log, created }
}

const oldDate = '2000-01-01T00:00:00Z'
const recentDate = new Date(Date.now() - 60 * 1000).toISOString()

// Deterministic child environment: inherit the parent, then pin every variable
// that could steer profile selection, repository resolution or the deployment
// directories. Explicit `extra` overrides still win.
const deterministicEnv = (sb: Sandbox, extra: Record<string, string>) => ({
  ...process.env,
  PATH: `${sb.binDir}:${process.env.PATH}`,
  DEPLOY_APP: 'medical',
  REGISTRY_ID: TEST_REGISTRY_ID,
  MEDICAL_IMAGE_NAME: '',
  READER_IMAGE_NAME: '',
  OCR_READER_IMAGE_NAME: '',
  IMAGE_NAME: 'repo/img',
  MEDICAL_DEPLOY_PATH: '',
  READER_DEPLOY_PATH: '',
  ...extra,
})

const runPrune = (sb: Sandbox, extra: Record<string, string> = {}) =>
  spawnSync('sh', [pruneScript], {
    encoding: 'utf8',
    env: deterministicEnv(sb, {
      DEPLOY_PATH: sb.deployDir,
      SIM_LOG: sb.log,
      SIM_CREATED: sb.created,
      ...extra,
    }),
  })

const runWrapper = (sb: Sandbox, extra: Record<string, string> = {}) =>
  spawnSync('sh', [wrapperScript], {
    encoding: 'utf8',
    env: deterministicEnv(sb, {
      SSH_HOST: 'vds.example',
      SSH_USER: 'deploy',
      SSH_PORT: '22',
      SSH_PRIVATE_KEY: '-----BEGIN KEY-----\nSUPERSECRETKEY\n-----END KEY-----',
      DEPLOY_PATH: sb.deployDir,
      SSH_ARGS_FILE: join(sb.root, 'ssh-args'),
      SSH_STDIN_FILE: join(sb.root, 'ssh-stdin'),
      ...extra,
    }),
  })

// Reads the environment assignments the wrapper embedded into the remote
// command line (the single SSH argument) so the remote branch can be exercised
// locally without a real host.
const readRemoteEnv = (sb: Sandbox): Record<string, string> => {
  const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
  const env: Record<string, string> = {}
  for (const match of args.matchAll(/([A-Z_][A-Z0-9_]*)='([^']*)'/g)) {
    const key = match[1]
    const value = match[2]
    if (key === undefined || value === undefined) continue
    env[key] = value
  }
  return env
}

// Runs the prune script the way the remote host would: only the variables the
// wrapper sent over SSH (plus the sandbox stubs), with no inherited CI config.
const runRemotePrune = (sb: Sandbox, extra: Record<string, string> = {}) =>
  spawnSync('sh', [pruneScript], {
    encoding: 'utf8',
    env: {
      PATH: `${sb.binDir}:${process.env.PATH}`,
      SIM_LOG: sb.log,
      SIM_CREATED: sb.created,
      ...readRemoteEnv(sb),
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

describe('prune-images.sh behaviour', () => {
  it('never removes the current or the previous tag, even when old', () => {
    const sb = makeSandbox()
    writeFileSync(
      sb.created,
      `sha-current ${oldDate}\nsha-previous ${oldDate}\nsha-ancient ${oldDate}\n`,
    )
    const result = runPrune(sb, { FAKE_TAGS: 'sha-current sha-previous sha-ancient latest' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('keep repo/img:sha-current (rollback anchor)')
    expect(result.stdout).toContain('keep repo/img:sha-previous (rollback anchor)')
    const log = readFileSync(sb.log, 'utf8')
    expect(log).not.toContain('image rm repo/img:sha-current')
    expect(log).not.toContain('image rm repo/img:sha-previous')
  })

  it('removes an old tag that is neither current nor previous', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, `sha-ancient ${oldDate}\n`)
    const result = runPrune(sb, { FAKE_TAGS: 'sha-ancient' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('remove repo/img:sha-ancient')
    expect(readFileSync(sb.log, 'utf8')).toContain('image rm repo/img:sha-ancient')
  })

  it('keeps a non-anchor tag that is still inside the retention window', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, `sha-fresh ${recentDate}\n`)
    const result = runPrune(sb, { FAKE_TAGS: 'sha-fresh' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('keep repo/img:sha-fresh (within retention window)')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('image rm repo/img:sha-fresh')
  })

  it('honours a custom retention window', () => {
    const sb = makeSandbox()
    // Two days old: removed with RETENTION_DAYS=1, kept with RETENTION_DAYS=30.
    const twoDaysAgo = new Date(Date.now() - 2 * 86400 * 1000).toISOString()
    writeFileSync(sb.created, `sha-two-days ${twoDaysAgo}\n`)
    const removed = runPrune(sb, { FAKE_TAGS: 'sha-two-days', RETENTION_DAYS: '1' })
    expect(removed.stdout).toContain('remove repo/img:sha-two-days')
    writeFileSync(sb.log, '')
    const kept = runPrune(sb, { FAKE_TAGS: 'sha-two-days', RETENTION_DAYS: '30' })
    expect(kept.stdout).toContain('keep repo/img:sha-two-days (within retention window)')
  })

  it('does not delete anything in dry-run mode', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, `sha-ancient ${oldDate}\n`)
    const result = runPrune(sb, { FAKE_TAGS: 'sha-ancient', PRUNE_DRY_RUN: '1' })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('remove repo/img:sha-ancient')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('image rm')
  })

  it('accepts the boolean dry-run spelling used by the CI input', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, `sha-ancient ${oldDate}\n`)
    const result = runPrune(sb, { FAKE_TAGS: 'sha-ancient', PRUNE_DRY_RUN: 'true' })
    expect(result.status).toBe(0)
    expect(readFileSync(sb.log, 'utf8')).not.toContain('image rm')
  })

  it('keeps pruning other images when one image cannot be removed', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, `sha-ancient ${oldDate}\nsha-stuck ${oldDate}\n`)
    const result = runPrune(sb, {
      FAKE_TAGS: 'sha-ancient sha-stuck',
      FAKE_RM_FAIL_TAG: 'sha-stuck',
    })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('Could not remove repo/img:sha-stuck')
    expect(readFileSync(sb.log, 'utf8')).toContain('image rm repo/img:sha-ancient')
    expect(result.stdout).toContain('Prune finished: removed 1 image(s)')
  })

  it('skips an image whose timestamp is not in UTC instead of mis-reading it', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, 'sha-offset 2000-01-01T00:00:00+03:00\n')
    const result = runPrune(sb, { FAKE_TAGS: 'sha-offset' })
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('Unexpected image timestamp')
    expect(result.stdout).not.toContain('remove repo/img:sha-offset')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('image rm repo/img:sha-offset')
  })

  it('rejects a non-numeric retention window', () => {
    const sb = makeSandbox()
    const result = runPrune(sb, { RETENTION_DAYS: 'soon' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid RETENTION_DAYS')
  })

  it('defaults IMAGE_NAME to the selected profile repository', () => {
    const sb = makeSandbox()
    const result = runPrune(sb, { IMAGE_NAME: '' })
    expect(result.status).toBe(0)
    expect(readFileSync(sb.log, 'utf8')).toContain(`image ls ${MEDICAL_REPO}`)
  })

  it('derives the default repository from REGISTRY_ID', () => {
    const sb = makeSandbox()
    const result = runPrune(sb, { IMAGE_NAME: '', REGISTRY_ID: SWITCHED_REGISTRY_ID })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain(`image ls cr.yandex/${SWITCHED_REGISTRY_ID}/confidentscan-ocr`)
    expect(log).not.toContain(`image ls ${MEDICAL_REPO}`)
  })

  it('prunes only the selected repository, never the sibling', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, `sha-ancient ${oldDate}\n`)
    const result = runPrune(sb, { FAKE_TAGS: 'sha-ancient' })
    expect(result.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain('image ls repo/img')
    expect(log).not.toContain(READER_REPO)
  })

  it('rejects the other application repository', () => {
    const sb = makeSandbox()
    const result = runPrune(sb, {
      IMAGE_NAME: READER_REPO,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(readFileSync(sb.log, 'utf8')).toBe('')
  })

  it('rejects the sibling repository of a switched registry before touching docker', () => {
    const sb = makeSandbox()
    const result = runPrune(sb, {
      REGISTRY_ID: SWITCHED_REGISTRY_ID,
      IMAGE_NAME: `cr.yandex/${SWITCHED_REGISTRY_ID}/ocr-reader`,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(readFileSync(sb.log, 'utf8')).toBe('')
  })

  it('uses explicit repository overrides for the cross-application guard', () => {
    const sb = makeSandbox()
    const result = runPrune(sb, {
      MEDICAL_IMAGE_NAME: 'cr.yandex/custom/confidentscan-ocr',
      READER_IMAGE_NAME: 'cr.yandex/custom/ocr-reader',
      IMAGE_NAME: 'cr.yandex/custom/ocr-reader',
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(readFileSync(sb.log, 'utf8')).toBe('')
  })

  it('ignores a conflicting production environment inherited from the parent', () => {
    const sb = makeSandbox()
    const saved = { ...process.env }
    process.env.DEPLOY_APP = 'reader'
    process.env.REGISTRY_ID = 'production-registry'
    process.env.IMAGE_NAME = 'cr.yandex/production-registry/ocr-reader'
    process.env.MEDICAL_IMAGE_NAME = 'cr.yandex/production-registry/confidentscan-ocr'
    process.env.READER_IMAGE_NAME = 'cr.yandex/production-registry/ocr-reader'
    process.env.OCR_READER_IMAGE_NAME = 'cr.yandex/production-registry/ocr-reader'
    try {
      const result = runPrune(sb, { IMAGE_NAME: '' })
      expect(result.status).toBe(0)
      const log = readFileSync(sb.log, 'utf8')
      expect(log).toContain(`image ls ${MEDICAL_REPO}`)
      expect(log).not.toContain('production-registry')
    } finally {
      process.env = saved
    }
  })

  it('skips the cleanup while a deploy holds the lock', () => {
    const sb = makeSandbox()
    writeFileSync(sb.created, `sha-ancient ${oldDate}\n`)
    const lock = join(sb.deployDir, '.deploy.lock')
    const holder = spawn('flock', [lock, 'sleep', '20'])
    sleep(1)
    try {
      const result = runPrune(sb, { FAKE_TAGS: 'sha-ancient', PRUNE_LOCK_WAIT: '1' })
      expect(result.status).toBe(0)
      expect(result.stderr).toContain('skipping image cleanup')
      expect(readFileSync(sb.log, 'utf8')).not.toContain('image rm')
    } finally {
      holder.kill()
    }
  })

  it('cleans the reader repository under the reader profile', () => {
    const sb = makeSandbox()
    writeFileSync(join(sb.deployDir, '.env'), 'IMAGE_NAME=repo/img-reader\nIMAGE_TAG=sha-current\n')
    writeFileSync(sb.created, `sha-current ${oldDate}\nsha-ancient ${oldDate}\n`)
    const result = runPrune(sb, {
      DEPLOY_APP: 'reader',
      IMAGE_NAME: 'repo/img-reader',
      FAKE_TAGS: 'sha-current sha-ancient',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('keep repo/img-reader:sha-current (rollback anchor)')
    expect(result.stdout).toContain('remove repo/img-reader:sha-ancient')
  })

  it('skips the cleanup before the deployment directory exists', () => {
    const sb = makeSandbox()
    const result = runPrune(sb, {
      DEPLOY_PATH: join(sb.root, 'not-provisioned'),
      FAKE_TAGS: 'sha-ancient',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('skipping image cleanup')
    expect(readFileSync(sb.log, 'utf8')).not.toContain('image rm')
  })
})

describe('prune-production.sh behaviour', () => {
  it('runs the prune script on the host with the configured window', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { RETENTION_DAYS: '14' })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("DEPLOY_PATH='")
    expect(args).toContain("IMAGE_NAME='repo/img'")
    // The remote script must receive the full effective repository pair so its
    // cross-application guard cannot fall back to a stale registry default.
    expect(args).toContain(`MEDICAL_IMAGE_NAME='repo/img'`)
    expect(args).toContain(`READER_IMAGE_NAME='${READER_REPO}'`)
    expect(args).toContain("RETENTION_DAYS='14'")
    expect(args).toContain('bash -s')
    const stdin = readFileSync(join(sb.root, 'ssh-stdin'), 'utf8')
    expect(stdin).toBe(readFileSync(pruneScript, 'utf8'))
  })

  it('rejects a non-numeric retention window before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { RETENTION_DAYS: 'forever' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid RETENTION_DAYS')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('normalises the dry-run flag before sending it to the host', () => {
    const sb = makeSandbox()
    const dry = runWrapper(sb, { PRUNE_DRY_RUN: 'true' })
    expect(dry.status).toBe(0)
    expect(readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toContain("PRUNE_DRY_RUN='1'")

    const live = runWrapper(sb)
    expect(live.status).toBe(0)
    expect(readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toContain("PRUNE_DRY_RUN='0'")
  })

  it('rejects a DEPLOY_PATH that could break out of the remote quotes', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { DEPLOY_PATH: "/srv/it's" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid DEPLOY_PATH')
  })

  it('selects the reader repository and directory for the reader profile', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      DEPLOY_APP: 'reader',
      DEPLOY_PATH: '',
      IMAGE_NAME: '',
    })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("DEPLOY_APP='reader'")
    expect(args).toContain("DEPLOY_PATH='/opt/ocr-reader'")
    expect(args).toContain(`IMAGE_NAME='${READER_REPO}'`)
  })

  it('derives the reader repository from OCR_READER_IMAGE_NAME, ignoring the global IMAGE_NAME', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      DEPLOY_APP: 'reader',
      DEPLOY_PATH: '',
      IMAGE_NAME: MEDICAL_REPO,
      OCR_READER_IMAGE_NAME: 'cr.yandex/example/ocr-reader-alt',
    })
    expect(result.status).toBe(0)
    const args = readFileSync(join(sb.root, 'ssh-args'), 'utf8')
    expect(args).toContain("IMAGE_NAME='cr.yandex/example/ocr-reader-alt'")
  })

  it('rejects the other application repository before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      IMAGE_NAME: READER_REPO,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects the sibling repository of a switched registry before calling ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      REGISTRY_ID: SWITCHED_REGISTRY_ID,
      IMAGE_NAME: `cr.yandex/${SWITCHED_REGISTRY_ID}/ocr-reader`,
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("other application's image")
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('rejects an image name that could break out of the remote command before ssh', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { READER_IMAGE_NAME: "cr.yandex/x/it's" })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid IMAGE_NAME')
    expect(() => readFileSync(join(sb.root, 'ssh-args'), 'utf8')).toThrow()
  })

  it('sends the switched registry pair and the remote side prunes the same repository', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, {
      REGISTRY_ID: SWITCHED_REGISTRY_ID,
      IMAGE_NAME: '',
    })
    expect(result.status).toBe(0)
    const remoteEnv = readRemoteEnv(sb)
    expect(remoteEnv.IMAGE_NAME).toBe(`cr.yandex/${SWITCHED_REGISTRY_ID}/confidentscan-ocr`)
    expect(remoteEnv.MEDICAL_IMAGE_NAME).toBe(remoteEnv.IMAGE_NAME)
    expect(remoteEnv.READER_IMAGE_NAME).toBe(`cr.yandex/${SWITCHED_REGISTRY_ID}/ocr-reader`)

    // Run the remote branch locally with only the sent environment: it must
    // select the switched repository without any inherited CI configuration.
    writeFileSync(sb.created, `sha-ancient ${oldDate}\n`)
    const remote = runRemotePrune(sb, { FAKE_TAGS: 'sha-ancient' })
    expect(remote.status).toBe(0)
    const log = readFileSync(sb.log, 'utf8')
    expect(log).toContain(`image ls cr.yandex/${SWITCHED_REGISTRY_ID}/confidentscan-ocr`)
    expect(log).not.toContain(MEDICAL_REPO)
  })

  it('carries the reader override to the remote side so both select the same repository', () => {
    const sb = makeSandbox()
    const readerOverride = 'cr.yandex/example/ocr-reader-alt'
    const result = runWrapper(sb, {
      DEPLOY_APP: 'reader',
      IMAGE_NAME: MEDICAL_REPO,
      OCR_READER_IMAGE_NAME: readerOverride,
    })
    expect(result.status).toBe(0)
    const remoteEnv = readRemoteEnv(sb)
    expect(remoteEnv.IMAGE_NAME).toBe(readerOverride)
    expect(remoteEnv.READER_IMAGE_NAME).toBe(readerOverride)
    expect(remoteEnv.MEDICAL_IMAGE_NAME).toBe(MEDICAL_REPO)

    writeFileSync(sb.created, `sha-ancient ${oldDate}\n`)
    const remote = runRemotePrune(sb, { FAKE_TAGS: 'sha-ancient' })
    expect(remote.status).toBe(0)
    expect(readFileSync(sb.log, 'utf8')).toContain(`image ls ${readerOverride}`)
  })

  it('lets the remote side reject the sibling repository using the sent pair', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb, { IMAGE_NAME: '' })
    expect(result.status).toBe(0)
    // The remote branch receives the pair; pointing IMAGE_NAME at the sibling
    // must be rejected there even though the local wrapper allowed the pair.
    const remote = runRemotePrune(sb, { IMAGE_NAME: READER_REPO })
    expect(remote.status).toBe(1)
    expect(remote.stderr).toContain("other application's image")
    expect(readFileSync(sb.log, 'utf8')).toBe('')
  })

  it('does not print secret values', () => {
    const sb = makeSandbox()
    const result = runWrapper(sb)
    expect(`${result.stdout}${result.stderr}`).not.toContain('SUPERSECRETKEY')
  })
})
