import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import {
  APP_TARGETS,
  DEFAULT_APP,
  parseAppSelector,
  resolveAppTarget,
} from '../../scripts/repository-paths.mjs'

const repoRoot = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const modulePath = join(repoRoot, 'scripts', 'repository-paths.mjs')

type RepositoryPaths = {
  app: string
  repositoryRoot: string
  sourceDir: string
  publicDir: string
  modelsDir: string
  nodeModulesDir: string
  buildOutputDir: string
  paddleOcrDir: string
}

/** Environment without any OCR path overrides, so a test starts from defaults. */
const baseEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.startsWith('OCR_ASSETS_')) {
      delete env[key]
    }
  }
  return env
}

/**
 * Import the path module in a child process and return the resolved layout.
 *
 * Running the module in a separate process with an explicit `cwd` is the only
 * way to prove that resolution ignores the current working directory.
 */
const resolvePaths = (
  env: Record<string, string> = {},
  cwd = repoRoot,
  app?: string,
): RepositoryPaths => {
  const options = app ? `, { app: ${JSON.stringify(app)} }` : ''
  const script =
    `import(${JSON.stringify(modulePath)}).then((m) => ` +
    `process.stdout.write(JSON.stringify(m.resolveRepositoryPaths(process.env${options}))))`
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd,
    env: { ...baseEnv(), ...env },
    encoding: 'utf8',
  })
  return JSON.parse(stdout) as RepositoryPaths
}

describe('scripts/repository-paths.mjs', () => {
  it('defaults to the canonical repository layout', () => {
    const paths = resolvePaths()

    expect(paths.app).toBe(DEFAULT_APP)
    expect(paths.repositoryRoot).toBe(repoRoot)
    expect(paths.sourceDir).toBe(join(repoRoot, 'apps', 'medical-parser', 'src'))
    expect(paths.publicDir).toBe(join(repoRoot, 'apps', 'medical-parser', 'public'))
    expect(paths.modelsDir).toBe(join(repoRoot, 'models'))
    expect(paths.nodeModulesDir).toBe(join(repoRoot, 'node_modules'))
    expect(paths.buildOutputDir).toBe(join(repoRoot, 'dist'))
    expect(paths.paddleOcrDir).toBe(join(repoRoot, 'models', 'paddleocr'))
  })

  it('resolves the same paths regardless of the current working directory', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'paths-cwd-'))

    expect(resolvePaths({}, elsewhere)).toEqual(resolvePaths({}, repoRoot))
  })

  it('resolves a relative override against the repository root, not the cwd', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'paths-cwd-'))

    const paths = resolvePaths({ OCR_ASSETS_PUBLIC_DIR: 'build/public' }, elsewhere)

    expect(paths.publicDir).toBe(join(repoRoot, 'build', 'public'))
  })

  it('keeps an absolute override unchanged', () => {
    const absolute = mkdtempSync(join(tmpdir(), 'paths-abs-'))

    const paths = resolvePaths({ OCR_ASSETS_PUBLIC_DIR: absolute })

    expect(paths.publicDir).toBe(absolute)
  })

  it('honors every directory override', () => {
    const paths = resolvePaths({
      OCR_ASSETS_SOURCE_DIR: 'lib/src',
      OCR_ASSETS_PUBLIC_DIR: 'lib/public',
      OCR_ASSETS_MODELS_DIR: 'lib/models',
      OCR_ASSETS_NODE_MODULES_DIR: 'lib/node_modules',
      OCR_ASSETS_BUILD_DIR: 'lib/dist',
    })

    expect(paths.sourceDir).toBe(join(repoRoot, 'lib', 'src'))
    expect(paths.publicDir).toBe(join(repoRoot, 'lib', 'public'))
    expect(paths.modelsDir).toBe(join(repoRoot, 'lib', 'models'))
    expect(paths.nodeModulesDir).toBe(join(repoRoot, 'lib', 'node_modules'))
    expect(paths.buildOutputDir).toBe(join(repoRoot, 'lib', 'dist'))
    // The PaddleOCR assets follow the overridden models directory.
    expect(paths.paddleOcrDir).toBe(join(repoRoot, 'lib', 'models', 'paddleocr'))
  })

  it('keeps the historical OCR_ASSETS_VERIFY_DIR alias for the build output', () => {
    const paths = resolvePaths({ OCR_ASSETS_VERIFY_DIR: 'out' })

    expect(paths.buildOutputDir).toBe(join(repoRoot, 'out'))
  })

  it('prefers OCR_ASSETS_BUILD_DIR over the historical alias', () => {
    const paths = resolvePaths({
      OCR_ASSETS_BUILD_DIR: 'canonical',
      OCR_ASSETS_VERIFY_DIR: 'legacy',
    })

    expect(paths.buildOutputDir).toBe(join(repoRoot, 'canonical'))
  })

  it('resolves the PaddleOCR override independently of the models directory', () => {
    const paths = resolvePaths({
      OCR_ASSETS_MODELS_DIR: 'lib/models',
      OCR_ASSETS_PADDLEOCR_DIR: 'prepared/paddle',
    })

    expect(paths.paddleOcrDir).toBe(join(repoRoot, 'prepared', 'paddle'))
  })

  it('derives every directory from an overridden repository root', () => {
    const root = mkdtempSync(join(tmpdir(), 'paths-root-'))

    const paths = resolvePaths({ OCR_ASSETS_REPOSITORY_ROOT: root })

    expect(paths.repositoryRoot).toBe(root)
    expect(paths.publicDir).toBe(join(root, 'apps', 'medical-parser', 'public'))
    expect(paths.buildOutputDir).toBe(join(root, 'dist'))
  })

  it('resolves the explicit ocr-reader target layout from any cwd', () => {
    const elsewhere = mkdtempSync(join(tmpdir(), 'paths-cwd-'))

    const paths = resolvePaths({}, elsewhere, 'ocr-reader')

    expect(paths.app).toBe('ocr-reader')
    expect(paths.sourceDir).toBe(join(repoRoot, 'apps', 'ocr-reader', 'src'))
    expect(paths.publicDir).toBe(join(repoRoot, 'apps', 'ocr-reader', 'public'))
    expect(paths.buildOutputDir).toBe(join(repoRoot, 'apps', 'ocr-reader', 'dist'))
    // The shared directories stay at the repository root for both targets.
    expect(paths.modelsDir).toBe(join(repoRoot, 'models'))
    expect(paths.nodeModulesDir).toBe(join(repoRoot, 'node_modules'))
    expect(paths.paddleOcrDir).toBe(join(repoRoot, 'models', 'paddleocr'))
  })

  it('resolves the explicit medical-parser target to the historical layout', () => {
    const paths = resolvePaths({}, repoRoot, 'medical-parser')
    expect(paths.app).toBe('medical-parser')
    expect(paths.publicDir).toBe(join(repoRoot, 'apps', 'medical-parser', 'public'))
    expect(paths.buildOutputDir).toBe(join(repoRoot, 'dist'))
  })

  it('lets an explicit directory override win over the selected target default', () => {
    const paths = resolvePaths(
      { OCR_ASSETS_PUBLIC_DIR: 'custom/public', OCR_ASSETS_BUILD_DIR: 'custom/dist' },
      repoRoot,
      'ocr-reader',
    )

    expect(paths.app).toBe('ocr-reader')
    expect(paths.publicDir).toBe(join(repoRoot, 'custom', 'public'))
    expect(paths.buildOutputDir).toBe(join(repoRoot, 'custom', 'dist'))
  })

  it('rejects an unsupported target instead of falling back', () => {
    expect(() => resolveAppTarget('medical-reader')).toThrow(/Unknown application target/)
    expect(() =>
      execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import(${JSON.stringify(modulePath)}).then((m) => m.resolveRepositoryPaths(process.env, { app: 'bogus' }))`,
        ],
        { cwd: repoRoot, env: baseEnv(), encoding: 'utf8' },
      ),
    ).toThrow()
  })

  it('exposes the fixed directory table for both applications', () => {
    expect(Object.keys(APP_TARGETS).sort()).toEqual(['medical-parser', 'ocr-reader'])
    expect(APP_TARGETS['ocr-reader'].buildOutputDir).toBe('apps/ocr-reader/dist')
    expect(APP_TARGETS['medical-parser'].buildOutputDir).toBe('dist')
  })
})

describe('parseAppSelector', () => {
  it('returns no target and the untouched arguments when the flag is absent', () => {
    expect(parseAppSelector(['some-dir'])).toEqual({ app: undefined, rest: ['some-dir'] })
  })

  it('parses the separated and the joined flag forms', () => {
    expect(parseAppSelector(['--app', 'ocr-reader'])).toEqual({ app: 'ocr-reader', rest: [] })
    expect(parseAppSelector(['--app=ocr-reader'])).toEqual({ app: 'ocr-reader', rest: [] })
    expect(parseAppSelector(['--app', 'ocr-reader', 'dist'])).toEqual({
      app: 'ocr-reader',
      rest: ['dist'],
    })
  })

  it('rejects an unsupported target', () => {
    expect(() => parseAppSelector(['--app', 'bogus'])).toThrow(/Unknown application target/)
  })

  it('rejects a flag without a value', () => {
    expect(() => parseAppSelector(['--app'])).toThrow(/requires an application target value/)
  })

  it('rejects conflicting target values', () => {
    expect(() => parseAppSelector(['--app', 'ocr-reader', '--app', 'medical-parser'])).toThrow(
      /Conflicting/,
    )
  })

  it('accepts a repeated, identical target value', () => {
    expect(parseAppSelector(['--app', 'ocr-reader', '--app', 'ocr-reader'])).toEqual({
      app: 'ocr-reader',
      rest: [],
    })
  })
})
