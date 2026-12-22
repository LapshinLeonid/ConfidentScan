import { execFileSync } from 'node:child_process'

import { describe, expect, it } from 'vitest'

import { readAppFile, readRepoFile, repoPath, repoRoot } from '../helpers/paths.ts'

interface TsConfig {
  extends?: string
  compilerOptions?: Record<string, unknown>
  include?: string[]
  exclude?: string[]
}

interface Manifest {
  scripts?: Record<string, string>
}

const rootConfig = JSON.parse(readRepoFile('tsconfig.json')) as TsConfig
const rootNodeConfig = JSON.parse(readRepoFile('tsconfig.node.json')) as TsConfig
const appConfig = JSON.parse(readAppFile('tsconfig.json')) as TsConfig
const appNodeConfig = JSON.parse(readRepoFile('apps/medical-parser/tsconfig.node.json')) as TsConfig
const readerConfig = JSON.parse(readRepoFile('apps/ocr-reader/tsconfig.json')) as TsConfig
const readerNodeConfig = JSON.parse(readRepoFile('apps/ocr-reader/tsconfig.node.json')) as TsConfig
const rootManifest = JSON.parse(readRepoFile('package.json')) as Manifest
const appManifest = JSON.parse(readAppFile('package.json')) as Manifest
const readerManifest = JSON.parse(readRepoFile('apps/ocr-reader/package.json')) as Manifest

// The strict rules that must stay active across the whole repository. They live
// once in the root configuration and are inherited by the application configs.
const strictFlags = [
  'strict',
  'noUnusedLocals',
  'noUnusedParameters',
  'noUncheckedIndexedAccess',
  'noFallthroughCasesInSwitch',
] as const

const tscBin = repoPath('node_modules', '.bin', 'tsc')

/** Resolve the exact file list of one TypeScript project. */
const listProgramFiles = (configPath: string): readonly string[] =>
  execFileSync(tscBin, ['--noEmit', '--listFilesOnly', '-p', configPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .trim()
    .split('\n')

describe('TypeScript configuration', () => {
  it('gives the medical application its own workspace configuration', () => {
    expect(appConfig.extends).toBe('../../tsconfig.json')
    expect(appConfig.include).toEqual(['src', 'scripts'])
  })

  it('resolves the application alias relative to the workspace', () => {
    expect(appConfig.compilerOptions?.paths).toEqual({ '@/*': ['./src/*'] })
  })

  it('reuses the shared strict rules instead of weakening them', () => {
    for (const flag of strictFlags) {
      expect(rootConfig.compilerOptions?.[flag]).toBe(true)
      // The application configs extend the root config and must not override
      // any strict rule (neither to `false` nor to a laxer value).
      expect(appConfig.compilerOptions).not.toHaveProperty(flag)
      expect(readerConfig.compilerOptions).not.toHaveProperty(flag)
    }
  })

  it('keeps the root check covering the application, tests and root scripts', () => {
    const include = rootConfig.include ?? []
    for (const path of [
      'apps/medical-parser/src',
      'apps/medical-parser/scripts',
      'apps/ocr-reader/src',
      'packages/text-layout/src',
      'packages/text-layout/tests',
      'tests',
      'scripts',
    ]) {
      expect(include).toContain(path)
    }
    // No `exclude` may silently drop files that used to be checked.
    expect(rootConfig.exclude).toBeUndefined()
  })

  it('keeps the root Node/Vite configuration covering every Vite config', () => {
    expect(rootNodeConfig.extends).toBe('./tsconfig.json')
    expect(rootNodeConfig.include).toEqual([
      'vite.config.ts',
      'apps/medical-parser/vite.config.ts',
      'apps/medical-parser/vite.tooling.config.ts',
      'apps/ocr-reader/vite.config.ts',
    ])
  })

  it('gives each workspace a narrow node config for its own Vite config', () => {
    for (const [config, viteConfig] of [
      [appNodeConfig, 'apps/medical-parser/vite.config.ts'],
      [readerNodeConfig, 'apps/ocr-reader/vite.config.ts'],
    ] as const) {
      // The app node config inherits the shared Node/Vite settings and narrows
      // the include to exactly its own Vite configuration, so a workspace
      // typecheck never reaches the neighbouring application.
      expect(config.extends).toBe('../../tsconfig.node.json')
      expect(config.include).toEqual(['vite.config.ts'])
      expect(viteConfig).toBeDefined()
    }
  })

  it('gives the OCR Reader an isolated workspace configuration', () => {
    expect(readerConfig.extends).toBe('../../tsconfig.json')
    expect(readerConfig.include).toEqual(['src'])
    // The Reader must not inherit the Medical Parser `@/` alias; its own
    // relative imports resolve without one, so the global alias never leaks in.
    expect(readerConfig.compilerOptions?.paths).toEqual({})
  })
})

describe('workspace typecheck isolation', () => {
  const rootTypecheck = rootManifest.scripts?.['typecheck'] ?? ''
  const appTypecheck = appManifest.scripts?.['typecheck'] ?? ''
  const readerTypecheck = readerManifest.scripts?.['typecheck'] ?? ''

  it('keeps the root typecheck covering the whole prior scope', () => {
    // Root tsconfig (root alias, tests, shared packages), both app configs and
    // the root Node/Vite config stay in the aggregate command.
    for (const config of [
      'tsconfig.json',
      'apps/medical-parser/tsconfig.json',
      'apps/ocr-reader/tsconfig.json',
      'tsconfig.node.json',
    ]) {
      expect(rootTypecheck).toContain(`tsc --noEmit -p ${config}`)
    }
  })

  it('checks only the workspace configs in each workspace typecheck', () => {
    for (const typecheck of [appTypecheck, readerTypecheck]) {
      expect(typecheck).toContain('tsc --noEmit -p tsconfig.json')
      expect(typecheck).toContain('tsc --noEmit -p tsconfig.node.json')
      // The workspace typecheck must not reach the root aggregate configs nor
      // the neighbouring application.
      expect(typecheck).not.toContain('../../tsconfig.json')
      expect(typecheck).not.toContain('../../tsconfig.node.json')
    }
  })

  it('does not pull the neighbouring application into a workspace program', () => {
    const medicalFiles = listProgramFiles('apps/medical-parser/tsconfig.json')
    const readerFiles = listProgramFiles('apps/ocr-reader/tsconfig.json')

    // Positive controls: each program must contain its own entry point and the
    // shared package it imports, so the exclusion below is not vacuous.
    expect(medicalFiles.some((file) => file.endsWith('apps/medical-parser/src/main.tsx'))).toBe(
      true,
    )
    expect(readerFiles.some((file) => file.endsWith('apps/ocr-reader/src/main.tsx'))).toBe(true)
    expect(readerFiles.some((file) => file.includes('packages/ocr-core/src'))).toBe(true)

    expect(medicalFiles.some((file) => file.includes('apps/ocr-reader'))).toBe(false)
    expect(readerFiles.some((file) => file.includes('apps/medical-parser'))).toBe(false)
  })

  it('keeps each node program on its own Vite config', () => {
    const medicalNodeFiles = listProgramFiles('apps/medical-parser/tsconfig.node.json')
    const readerNodeFiles = listProgramFiles('apps/ocr-reader/tsconfig.node.json')

    expect(
      medicalNodeFiles.some((file) => file.endsWith('apps/medical-parser/vite.config.ts')),
    ).toBe(true)
    expect(medicalNodeFiles.some((file) => file.endsWith('apps/ocr-reader/vite.config.ts'))).toBe(
      false,
    )
    expect(readerNodeFiles.some((file) => file.endsWith('apps/ocr-reader/vite.config.ts'))).toBe(
      true,
    )
    expect(
      readerNodeFiles.some((file) => file.endsWith('apps/medical-parser/vite.config.ts')),
    ).toBe(false)
  })
})
