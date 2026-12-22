import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const script = join(repoRoot, 'scripts/branch-deploy.sh')

const runTag = (branch: string) => spawnSync('sh', [script, 'tag', branch], { encoding: 'utf8' })

// A git stub records every invocation and returns a fixed commit so the `sha`
// and `checkout` modes can be asserted without touching the real repository.
const makeGitStub = () => {
  const root = mkdtempSync(join(tmpdir(), 'branch-deploy-'))
  const log = join(root, 'git.log')
  writeFileSync(log, '')
  writeFileSync(
    join(root, 'git'),
    '#!/bin/sh\necho "git $*" >> "$GIT_LOG"\ncase "$1" in rev-parse) printf "abc123456789\\n" ;; esac\n',
  )
  chmodSync(join(root, 'git'), 0o755)
  return { binDir: root, log }
}

const runMode = (mode: string, branch: string, stub: ReturnType<typeof makeGitStub>) =>
  spawnSync('sh', [script, mode, branch], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${stub.binDir}:${process.env.PATH}`, GIT_LOG: stub.log },
  })

describe('scripts/branch-deploy.sh tag mode', () => {
  it('derives a deterministic Docker tag from a simple branch', () => {
    expect(runTag('master').stdout.trim()).toBe('branch-master')
  })

  it('encodes slashes as `_-` and existing underscores as `__`', () => {
    expect(runTag('feature/foo-bar').stdout.trim()).toBe('branch-feature_-foo-bar')
    expect(runTag('release/v1.2.3').stdout.trim()).toBe('branch-release_-v1.2.3')
    expect(runTag('fix_1.0').stdout.trim()).toBe('branch-fix__1.0')
    expect(runTag('UPPER/Case').stdout.trim()).toBe('branch-UPPER_-Case')
  })

  it('is injective so different branches never collide on the same tag', () => {
    // The original bugs: `feature/foo`/`feature-foo` collapsed to
    // `branch-feature-foo`, and `a_/b`/`a/_b` collapsed because `/` -> `_` was
    // ambiguous next to an escaped `_`. The encoding must keep all of them
    // distinct.
    const branches = ['feature/foo', 'feature-foo', 'feature_foo', 'a_/b', 'a/_b']
    const tags = branches.map((branch) => runTag(branch).stdout.trim())
    expect(new Set(tags).size).toBe(tags.length)
    expect(tags).toEqual([
      'branch-feature_-foo',
      'branch-feature-foo',
      'branch-feature__foo',
      'branch-a___-b',
      'branch-a_-__b',
    ])
  })

  it('is stable across repeated invocations', () => {
    expect(runTag('feature/foo').stdout).toBe(runTag('feature/foo').stdout)
  })

  it('never produces a release tag', () => {
    expect(runTag('v1.2.3').stdout.trim()).toBe('branch-v1.2.3')
  })

  it('keeps a very long branch name inside the Docker tag limit without a trailing separator', () => {
    const longA = `${'a'.repeat(200)}`
    const longB = `${'a'.repeat(199)}b`
    const tagA = runTag(longA).stdout.trim()
    const tagB = runTag(longB).stdout.trim()
    for (const tag of [tagA, tagB]) {
      expect(tag.length).toBeLessThanOrEqual(128)
      expect(tag).toMatch(/^branch-[A-Za-z0-9._-]+$/)
      // The truncated tag ends with a hex hash digit, never `.`/`-`.
      expect(tag).not.toMatch(/[.-]$/)
    }
    // Deterministic and still distinct for different long branches.
    expect(runTag(longA).stdout.trim()).toBe(tagA)
    expect(tagA).not.toBe(tagB)
  })

  it('rejects branch names outside the git ref alphabet', () => {
    for (const branch of ['a b', 'a;b', 'a`b', "a'b", 'a$(b)']) {
      const result = runTag(branch)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Invalid branch name')
      expect(result.stdout).toBe('')
    }
  })

  it('rejects ref-like values that could be abused as options or traversals', () => {
    for (const branch of ['-x', '.hidden', 'a//b', 'a..b', 'a/', 'a.', 'a.lock']) {
      const result = runTag(branch)
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('Invalid branch name')
    }
  })

  it('rejects a branch name with an embedded newline (line-based validation bypass)', () => {
    const result = runTag('feature\nrm -rf /')
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid branch name')
    expect(result.stdout).toBe('')
  })

  it('requires a branch name', () => {
    const result = spawnSync('sh', [script, 'tag'], { encoding: 'utf8' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('branch name is required')
  })

  it('rejects an unknown mode', () => {
    const result = spawnSync('sh', [script, 'deploy', 'master'], { encoding: 'utf8' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('Usage')
  })
})

describe('scripts/branch-deploy.sh checkout mode', () => {
  it('fetches the branch, prints the commit tag and detaches at the tip', () => {
    const stub = makeGitStub()
    const result = runMode('checkout', 'feature/foo', stub)
    expect(result.status).toBe(0)
    // stdout carries only the commit tag so the caller can capture it verbatim.
    expect(result.stdout.trim()).toBe('sha-abc123456789')
    const log = readFileSync(stub.log, 'utf8')
    expect(log).toContain('git fetch --depth 1 origin feature/foo')
    expect(log).toContain('git checkout --detach FETCH_HEAD')
    // The commit tag is resolved before the working tree is replaced.
    expect(log.indexOf('rev-parse')).toBeLessThan(log.indexOf('checkout'))
  })

  it('does not run git for an invalid branch name', () => {
    const stub = makeGitStub()
    const result = runMode('checkout', 'a//b', stub)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Invalid branch name')
    expect(readFileSync(stub.log, 'utf8')).toBe('')
  })
})
