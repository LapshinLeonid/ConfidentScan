import { existsSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { readAppFile, readRepoFile, repoPath } from '../helpers/paths.ts'

interface Manifest {
  name?: string
  workspaces?: string[]
  scripts?: Record<string, string>
}

const rootManifest = JSON.parse(readRepoFile('package.json')) as Manifest
const appManifest = JSON.parse(readAppFile('package.json')) as Manifest
const readerManifest = JSON.parse(readRepoFile('apps/ocr-reader/package.json')) as Manifest

const rootScripts = rootManifest.scripts ?? {}
const appScripts = appManifest.scripts ?? {}
const readerScripts = readerManifest.scripts ?? {}

const APP_WORKSPACE = '@confidentscan/medical-parser'
const READER_WORKSPACE = '@confidentscan/ocr-reader'

// Root commands that must keep working exactly as before the workspace
// migration: repository infrastructure and repository-wide quality gates.
const PRESERVED_ROOT_SCRIPTS = [
  'sync:ocr',
  'verify:ocr-assets',
  'convert:paddleocr',
  'test',
  'lint',
  'lint:fix',
  'typecheck',
  'format',
  'format:check',
] as const

describe('workspace lifecycle scripts', () => {
  it('declares the medical application as a workspace package', () => {
    expect(rootManifest.workspaces).toContain('apps/*')
    expect(appManifest.name).toBe(APP_WORKSPACE)
  })

  it('delegates the root dev, build and preview commands to the workspace', () => {
    for (const command of ['dev', 'build', 'preview']) {
      expect(rootScripts[command]).toBe(`npm run ${command} --workspace ${APP_WORKSPACE}`)
    }
  })

  it('implements dev, build and preview in the application manifest', () => {
    expect(appScripts['dev']).toBe('vite')
    expect(appScripts['preview']).toBe('vite preview')
    // The build keeps the original pre-build check order: type check, then bundle.
    expect(appScripts['build']).toBe('npm run typecheck && vite build')
  })

  it('prepares OCR assets from both entry points without running twice', () => {
    // The lifecycle hooks live in the application workspace so a direct
    // workspace invocation and the delegating root CLI share them.
    expect(appScripts['predev']).toBe('npm run sync:ocr')
    expect(appScripts['prebuild']).toBe('npm run sync:ocr')
    // The root must not repeat the same sync, or delegation would run it twice.
    expect(rootScripts['predev']).toBeUndefined()
    expect(rootScripts['prebuild']).toBeUndefined()
  })

  it('reuses the shared OCR sync implementation from the workspace', () => {
    expect(rootScripts['sync:ocr']).toBe('node scripts/sync-ocr-assets.mjs')
    expect(appScripts['sync:ocr']).toBe(
      'node ../../scripts/sync-ocr-assets.mjs --app medical-parser',
    )
  })

  it('keeps the root quality and infrastructure commands', () => {
    for (const name of PRESERVED_ROOT_SCRIPTS) {
      expect(rootScripts[name], `root script ${name} must be preserved`).toBeDefined()
    }
  })

  it('scopes the Medical Parser typecheck to its own workspace configs', () => {
    const typecheck = appScripts['typecheck'] ?? ''
    expect(typecheck).toContain('tsc --noEmit -p tsconfig.json')
    expect(typecheck).toContain('tsc --noEmit -p tsconfig.node.json')
    // Building one application must not run the root aggregate typecheck or
    // reach the neighbouring workspace, so a failure in one app cannot block
    // the other.
    expect(typecheck).not.toContain('../../tsconfig.json')
    expect(typecheck).not.toContain('../../tsconfig.node.json')
  })

  it('avoids cyclic script calls', () => {
    // The delegation direction is root -> workspace. A workspace script must
    // never self-delegate through the workspace flag, and a root script must
    // never call itself.
    for (const [name, command] of Object.entries(appScripts)) {
      expect(command, `${name} must not self-delegate`).not.toContain(
        `--workspace ${APP_WORKSPACE}`,
      )
    }
    for (const [name, command] of Object.entries(rootScripts)) {
      expect(command, `${name} must not call itself`).not.toBe(`npm run ${name}`)
    }
  })
})

describe('ocr-reader lifecycle scripts', () => {
  it('registers the OCR Reader as a workspace package', () => {
    expect(rootManifest.workspaces).toContain('apps/*')
    expect(readerManifest.name).toBe(READER_WORKSPACE)
  })

  it('implements a standalone Reader dev command', () => {
    expect(readerScripts['dev']).toBe('vite')
  })

  it('implements the Reader build lifecycle with its own typecheck', () => {
    // The Reader owns a full build lifecycle: a pre-build asset sync, its own
    // workspace typecheck (never the root aggregate or the Medical Parser) and
    // the Vite bundle.
    expect(readerScripts['prebuild']).toBe('npm run sync:ocr')
    expect(readerScripts['build']).toBe('npm run typecheck && vite build')
    expect(readerScripts['preview']).toBe('vite preview')
  })

  it('exposes a Reader typecheck command limited to the Reader workspace', () => {
    const typecheck = readerScripts['typecheck'] ?? ''
    expect(typecheck).toContain('tsc --noEmit -p tsconfig.json')
    expect(typecheck).toContain('tsc --noEmit -p tsconfig.node.json')
    // The Reader must not reach the root aggregate configs or the neighbouring
    // application when typechecking its own workspace.
    expect(typecheck).not.toContain('../../tsconfig.json')
    expect(typecheck).not.toContain('../../tsconfig.node.json')
  })

  it('does not implicitly build the Reader from the root build command', () => {
    // The root build stays the Medical Parser build; the Reader is built only
    // through its own workspace command.
    expect(rootScripts['build']).toBe(`npm run build --workspace ${APP_WORKSPACE}`)
    expect(rootScripts['build']).not.toContain(READER_WORKSPACE)
  })

  it('prepares the OCR assets into the Reader public directory through the shared sync', () => {
    // The Reader invokes the shared repository sync directly with an explicit
    // `--app ocr-reader` target, so it addresses its own `public/` directory and
    // never changes the Medical Parser defaults.
    expect(readerScripts['sync:ocr']).toBe(
      'node ../../scripts/sync-ocr-assets.mjs --app ocr-reader',
    )
    expect(readerScripts['verify:ocr-assets']).toBe(
      'node ../../scripts/verify-ocr-assets.mjs --app ocr-reader',
    )
    // The temporary wrapper is gone: the shared script is the single entry point.
    expect(existsSync(repoPath('apps/ocr-reader/scripts/sync-ocr-assets.mjs'))).toBe(false)
  })

  it('prepares the OCR assets before the Reader dev server', () => {
    expect(readerScripts['predev']).toBe('npm run sync:ocr')
  })

  it('does not change the root lifecycle commands, which stay with the Medical Parser', () => {
    for (const command of ['dev', 'build', 'preview']) {
      expect(rootScripts[command]).toBe(`npm run ${command} --workspace ${APP_WORKSPACE}`)
    }
  })

  it('avoids cyclic Reader script calls', () => {
    for (const [name, command] of Object.entries(readerScripts)) {
      expect(command, `${name} must not self-delegate`).not.toContain(
        `--workspace ${READER_WORKSPACE}`,
      )
    }
  })
})
