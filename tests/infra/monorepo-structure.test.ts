import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { appPath, repoPath } from '../helpers/paths.ts'

interface RootManifest {
  name?: string
  private?: boolean
  workspaces?: string[]
  scripts?: Record<string, string>
}

interface AppManifest {
  name?: string
  private?: boolean
}

interface LockFile {
  lockfileVersion?: number
  name?: string
  packages?: Record<string, { name?: string; workspaces?: string[] }>
}

const APP_WORKSPACE = '@confidentscan/medical-parser'
const APP_WORKSPACE_DIR = join('apps', 'medical-parser')
const READER_WORKSPACE = '@confidentscan/ocr-reader'
const READER_WORKSPACE_DIR = join('apps', 'ocr-reader')

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

const rootManifest = readJson<RootManifest>(repoPath('package.json'))
const appManifest = readJson<AppManifest>(appPath('package.json'))
const readerManifest = readJson<AppManifest>(repoPath(READER_WORKSPACE_DIR, 'package.json'))
const imageProcessingManifest = readJson<AppManifest>(
  repoPath('packages', 'image-processing', 'package.json'),
)
const textLayoutManifest = readJson<AppManifest>(
  repoPath('packages', 'text-layout', 'package.json'),
)
const rootLock = readJson<LockFile>(repoPath('package-lock.json'))

// Directories that never hold committed workspace metadata: dependency trees
// and build/test output. Everything else is walked when looking for stray lock
// files so a per-workspace lock file cannot hide in a nested directory.
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', '.cache', 'coverage'])

/** Recursively collect files matching `matches`, relative to the repository root. */
const collectFiles = (dir: string, matches: (name: string) => boolean): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) {
        continue
      }
      found.push(...collectFiles(join(dir, entry.name), matches))
      continue
    }
    if (matches(entry.name)) {
      found.push(relative(repoPath(), join(dir, entry.name)))
    }
  }
  return found
}

const LOCK_FILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
])

describe('workspace configuration', () => {
  it('declares the repository root as a private, non-published package', () => {
    expect(rootManifest.private).toBe(true)
    expect(rootManifest.name).toBeDefined()
  })

  it('registers the application and future shared packages as workspaces', () => {
    expect(rootManifest.workspaces).toContain('apps/*')
    expect(rootManifest.workspaces).toContain('packages/*')
  })

  it('names and locates the medical application workspace', () => {
    expect(appManifest.name).toBe(APP_WORKSPACE)
    expect(appManifest.private).toBe(true)
    // Guard against a vacuous check: the workspace manifest must actually exist
    // at the canonical location before asserting its contents.
    expect(existsSync(appPath('package.json'))).toBe(true)
    expect(existsSync(repoPath(APP_WORKSPACE_DIR))).toBe(true)
  })

  it('names and locates the OCR Reader workspace', () => {
    expect(readerManifest.name).toBe(READER_WORKSPACE)
    expect(readerManifest.private).toBe(true)
    expect(existsSync(repoPath(READER_WORKSPACE_DIR, 'package.json'))).toBe(true)
    expect(existsSync(repoPath(READER_WORKSPACE_DIR))).toBe(true)
  })

  it('keeps exactly one lock file, owned by the repository root', () => {
    const lockFiles = collectFiles(repoPath(), (name) => LOCK_FILE_NAMES.has(name)).sort()

    expect(lockFiles).toEqual(['package-lock.json'])
    expect(existsSync(repoPath('package-lock.json'))).toBe(true)
    expect(existsSync(appPath('package-lock.json'))).toBe(false)
  })

  it('records the root and the application workspace in the single lock file', () => {
    expect(rootLock.lockfileVersion).toBe(3)
    expect(rootLock.packages?.['']?.name).toBe(rootManifest.name)
    expect(rootLock.packages?.['']?.workspaces).toEqual(rootManifest.workspaces)
    expect(rootLock.packages?.['apps/medical-parser']?.name).toBe(APP_WORKSPACE)
    expect(rootLock.packages?.['apps/ocr-reader']?.name).toBe(READER_WORKSPACE)
  })

  it('registers the shared image-processing package as a private workspace', () => {
    expect(imageProcessingManifest.name).toBe('@confidentscan/image-processing')
    expect(imageProcessingManifest.private).toBe(true)
    expect(rootLock.packages?.['packages/image-processing']?.name).toBe(
      '@confidentscan/image-processing',
    )
  })

  it('registers the shared text-layout package as a private workspace', () => {
    expect(textLayoutManifest.name).toBe('@confidentscan/text-layout')
    expect(textLayoutManifest.private).toBe(true)
    expect(rootLock.packages?.['packages/text-layout']?.name).toBe('@confidentscan/text-layout')
  })
})

describe('application source location', () => {
  // The entry point is the positive control: if the workspace source tree were
  // missing, the legacy-copy assertions below would pass vacuously, so it is
  // asserted to exist first.
  it('keeps the application entry point inside the workspace', () => {
    expect(existsSync(appPath('src', 'main.tsx'))).toBe(true)
    expect(existsSync(appPath('src', 'app', 'App.tsx'))).toBe(true)
  })

  it('has no stale duplicate copy of the application at the repository root', () => {
    for (const legacy of ['src', 'public', 'index.html', 'vite.config.js']) {
      expect(existsSync(repoPath(legacy)), `root ${legacy} must not exist`).toBe(false)
    }
    // A nested workspace would duplicate the application under the workspace.
    expect(existsSync(appPath('apps'))).toBe(false)
    expect(existsSync(appPath('src', 'src'))).toBe(false)
  })
})

describe('root delegation and mandatory configuration', () => {
  it('delegates the application lifecycle commands to the workspace', () => {
    for (const command of ['dev', 'build', 'preview']) {
      expect(rootManifest.scripts?.[command]).toBe(
        `npm run ${command} --workspace ${APP_WORKSPACE}`,
      )
    }
  })

  it('keeps the root Vite configuration a thin delegation without a second config', () => {
    const rootVite = readFileSync(repoPath('vite.config.ts'), 'utf8')

    expect(rootVite).toContain("from './apps/medical-parser/vite.config.ts'")
    // The root file must not define its own Vite configuration.
    expect(rootVite).not.toContain('defineConfig')
  })

  it('keeps every mandatory root and application configuration file in place', () => {
    for (const path of [
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'tsconfig.node.json',
      'eslint.config.js',
      'vite.config.ts',
    ]) {
      expect(existsSync(repoPath(path)), `root ${path} must exist`).toBe(true)
    }

    for (const path of [
      'package.json',
      'tsconfig.json',
      'tsconfig.node.json',
      'vite.config.ts',
      'index.html',
    ]) {
      expect(existsSync(appPath(path)), `application ${path} must exist`).toBe(true)
    }
  })

  it('keeps the OCR Reader workspace configuration and entry points in place', () => {
    for (const path of [
      'package.json',
      'tsconfig.json',
      'tsconfig.node.json',
      'vite.config.ts',
      'index.html',
    ]) {
      expect(existsSync(repoPath(READER_WORKSPACE_DIR, path)), `reader ${path} must exist`).toBe(
        true,
      )
    }

    const indexHtml = readFileSync(repoPath(READER_WORKSPACE_DIR, 'index.html'), 'utf8')
    expect(indexHtml).toContain('src="/src/main.tsx"')
    expect(existsSync(repoPath(READER_WORKSPACE_DIR, 'src', 'main.tsx'))).toBe(true)
    expect(existsSync(repoPath(READER_WORKSPACE_DIR, 'src', 'app', 'App.tsx'))).toBe(true)
  })
})

describe('application entry points', () => {
  // The emitted production entry points are already asserted by the existing
  // build suite (`tests/infra/ocr-worker-chunk.test.ts`); here only the
  // committed source entry points are checked so no second production build is
  // required.
  it('wires the SPA entry point through the workspace HTML', () => {
    const indexHtml = readFileSync(appPath('index.html'), 'utf8')

    expect(indexHtml).toContain('src="/src/main.tsx"')
    expect(existsSync(appPath('src', 'main.tsx'))).toBe(true)
  })

  it('wires the detector probe entry point through its own HTML', () => {
    const probeHtml = readFileSync(appPath('scripts', 'ocr-dump', 'detector-probe.html'), 'utf8')

    expect(probeHtml).toContain('src="/scripts/ocr-dump/detector-probe-entry.ts"')
    expect(existsSync(appPath('scripts', 'ocr-dump', 'detector-probe-entry.ts'))).toBe(true)
  })
})
