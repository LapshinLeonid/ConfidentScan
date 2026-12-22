import { existsSync, readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

type Manifest = {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

const readJson = <T>(path: string): T =>
  JSON.parse(readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')) as T

const rootManifest = readJson<Manifest>('package.json')
const appManifest = readJson<Manifest>('apps/medical-parser/package.json')
const readerManifest = readJson<Manifest>('apps/ocr-reader/package.json')
const lockManifest = readJson<{
  packages?: Record<string, { dependencies?: Record<string, string> }>
}>('package-lock.json')

const rootDeclared = { ...rootManifest.devDependencies, ...rootManifest.dependencies }
const appDeclared = appManifest.dependencies ?? {}
const appLocked = lockManifest.packages?.['apps/medical-parser']?.dependencies ?? {}
const readerDeclared = readerManifest.dependencies ?? {}
const readerLocked = lockManifest.packages?.['apps/ocr-reader']?.dependencies ?? {}

// Runtime dependencies imported directly by the application sources under
// `apps/medical-parser/src/` (react, react-dom, fflate, tesseract.js,
// onnxruntime-web, xlsx).
const APP_RUNTIME_DEPENDENCIES = [
  'fflate',
  'onnxruntime-web',
  'react',
  'react-dom',
  'tesseract.js',
  'xlsx',
]

// Runtime dependencies that are also imported directly by the root scripts and
// root tests, so they must remain declared in the root manifest as well.
const SHARED_WITH_ROOT = ['onnxruntime-web', 'react', 'tesseract.js', 'xlsx']

// Shared workspace packages the application imports directly. They must be
// declared in the app manifest (and the root lock file) instead of relying on
// the npm Workspaces resolution alone.
const APP_SHARED_WORKSPACE_DEPENDENCIES = [
  '@confidentscan/image-processing',
  '@confidentscan/ocr-core',
  '@confidentscan/text-layout',
]

// Build-time OCR asset preparation packages read from `node_modules` by
// `scripts/sync-ocr-assets.mjs` and asserted by the OCR asset tests.
const OCR_PREP_PACKAGES = [
  'onnxruntime-web',
  'tesseract.js',
  'tesseract.js-core',
  '@tesseract.js-data/eng',
  '@tesseract.js-data/rus',
]

describe('workspace dependency distribution', () => {
  it('declares every application runtime dependency in the app manifest', () => {
    for (const name of APP_RUNTIME_DEPENDENCIES) {
      expect(appDeclared[name], `${name} must be declared in the app manifest`).toBeDefined()
    }
  })

  it('declares the shared workspace packages the application imports directly', () => {
    for (const name of APP_SHARED_WORKSPACE_DEPENDENCIES) {
      expect(appDeclared[name], `${name} must be declared in the app manifest`).toBeDefined()
    }
  })

  it('keeps the shared workspace packages out of the root manifest', () => {
    for (const name of APP_SHARED_WORKSPACE_DEPENDENCIES) {
      expect(rootDeclared[name], `${name} must not be declared at the root`).toBeUndefined()
    }
  })

  it('mirrors the shared workspace dependencies into the root lock file', () => {
    for (const name of APP_SHARED_WORKSPACE_DEPENDENCIES) {
      expect(appLocked[name], `${name} must be declared in the root lock file`).toBeDefined()
    }
  })

  it('keeps app-only dependencies out of the root manifest', () => {
    for (const name of ['fflate', 'react-dom']) {
      expect(rootDeclared[name], `${name} must not be declared at the root`).toBeUndefined()
    }
  })

  it('declares dependencies imported by root scripts and tests at the root', () => {
    for (const name of ['playwright-core', ...SHARED_WITH_ROOT]) {
      expect(rootDeclared[name], `${name} must be declared at the root`).toBeDefined()
    }
  })

  it('uses a consistent version when a dependency is declared in both manifests', () => {
    for (const name of SHARED_WITH_ROOT) {
      expect(appDeclared[name]).toBe(rootDeclared[name])
    }
  })

  it('keeps every OCR asset preparation package resolvable from the root', () => {
    for (const name of OCR_PREP_PACKAGES) {
      expect(rootDeclared[name], `${name} must be declared at the root`).toBeDefined()
    }
  })

  it('ships a single root lock file with no per-workspace lock files', () => {
    expect(existsSync(new URL('../../package-lock.json', import.meta.url))).toBe(true)
    expect(
      existsSync(new URL('../../apps/medical-parser/package-lock.json', import.meta.url)),
    ).toBe(false)
    expect(existsSync(new URL('../../apps/ocr-reader/package-lock.json', import.meta.url))).toBe(
      false,
    )
  })
})

// Runtime dependencies the OCR Reader imports directly. The neutral workspace
// packages it consumes are declared explicitly instead of relying on npm
// Workspaces resolution.
const READER_RUNTIME_DEPENDENCIES = ['react', 'react-dom']
const READER_SHARED_WORKSPACE_DEPENDENCIES = [
  '@confidentscan/image-processing',
  '@confidentscan/ocr-core',
]

describe('ocr-reader dependency distribution', () => {
  it('declares every Reader runtime dependency in the Reader manifest', () => {
    for (const name of READER_RUNTIME_DEPENDENCIES) {
      expect(readerDeclared[name], `${name} must be declared in the Reader manifest`).toBeDefined()
    }
  })

  it('declares the shared workspace package the Reader imports directly', () => {
    for (const name of READER_SHARED_WORKSPACE_DEPENDENCIES) {
      expect(readerDeclared[name], `${name} must be declared in the Reader manifest`).toBeDefined()
    }
  })

  it('keeps the Reader free of unused and app-specific dependencies', () => {
    for (const name of [
      'xlsx',
      'fflate',
      '@confidentscan/text-layout',
      'tesseract.js',
      'onnxruntime-web',
    ]) {
      expect(readerDeclared[name], `${name} must not be declared by the Reader`).toBeUndefined()
    }
  })

  it('mirrors the Reader workspace dependencies into the root lock file', () => {
    for (const name of READER_SHARED_WORKSPACE_DEPENDENCIES) {
      expect(readerLocked[name], `${name} must be declared in the root lock file`).toBeDefined()
    }
  })

  it('keeps the Reader workspace package out of the root manifest', () => {
    expect(rootDeclared['@confidentscan/ocr-core']).toBeUndefined()
  })
})
