import { existsSync } from 'node:fs'
import { join, sep } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  applicationRoot,
  applicationPackageDir,
  buildOutputDir,
  detectorProbeHtml,
  indexHtml,
  publicDir,
  repositoryRoot,
  repositoryScriptsDir,
  resolveViteAppPaths,
  sourceDir,
} from '../../scripts/vite-paths.mjs'
import { APP_TARGETS } from '../../scripts/repository-paths.mjs'
import { repoRoot } from '../helpers/paths.ts'

describe('scripts/vite-paths.mjs', () => {
  it('resolves every Vite path explicitly from the repository root', () => {
    expect(repositoryRoot).toBe(repoRoot)
    expect(applicationRoot).toBe(join(repoRoot, 'apps', 'medical-parser'))
    expect(applicationPackageDir).toBe(join(repoRoot, 'apps', 'medical-parser'))
    expect(sourceDir).toBe(join(repoRoot, 'apps', 'medical-parser', 'src'))
    expect(publicDir).toBe(join(repoRoot, 'apps', 'medical-parser', 'public'))
    expect(buildOutputDir).toBe(join(repoRoot, 'dist'))
    expect(indexHtml).toBe(join(repoRoot, 'apps', 'medical-parser', 'index.html'))
    expect(detectorProbeHtml).toBe(
      join(repoRoot, 'apps', 'medical-parser', 'scripts', 'ocr-dump', 'detector-probe.html'),
    )
  })

  it('keeps the application root and the repository scripts location separate', () => {
    expect(repositoryScriptsDir).toBe(join(repoRoot, 'scripts'))
    expect(applicationRoot.startsWith(repositoryScriptsDir + sep)).toBe(false)
  })

  it('keeps the build output outside the application workspace', () => {
    expect(buildOutputDir.startsWith(applicationRoot + sep)).toBe(false)
    expect(buildOutputDir).toBe(join(repoRoot, 'dist'))
  })

  it('points every committed path at an existing file or directory', () => {
    // `publicDir` and `buildOutputDir` are generated (before a build/dev run)
    // and are deliberately excluded here.
    for (const path of [sourceDir, indexHtml, detectorProbeHtml, repositoryScriptsDir]) {
      expect(existsSync(path), `${path} must exist`).toBe(true)
    }
  })
})

describe('resolveViteAppPaths', () => {
  it('derives every target from the shared APP_TARGETS contract', () => {
    for (const [app, target] of Object.entries(APP_TARGETS)) {
      const paths = resolveViteAppPaths(app)
      expect(paths.app).toBe(app)
      expect(paths.sourceDir).toBe(join(repoRoot, target.sourceDir))
      expect(paths.publicDir).toBe(join(repoRoot, target.publicDir))
      expect(paths.buildOutputDir).toBe(join(repoRoot, target.buildOutputDir))
      // The Vite root is the workspace package that owns the sources.
      expect(paths.applicationRoot).toBe(join(repoRoot, target.sourceDir, '..'))
      expect(paths.indexHtml).toBe(join(paths.applicationRoot, 'index.html'))
    }
  })

  it('defaults to the Medical Parser target and keeps its legacy named exports', () => {
    expect(resolveViteAppPaths()).toEqual(resolveViteAppPaths('medical-parser'))

    const medical = resolveViteAppPaths('medical-parser')
    expect(applicationPackageDir).toBe(medical.applicationPackageDir)
    expect(applicationRoot).toBe(medical.applicationRoot)
    expect(sourceDir).toBe(medical.sourceDir)
    expect(publicDir).toBe(medical.publicDir)
    expect(buildOutputDir).toBe(medical.buildOutputDir)
    expect(indexHtml).toBe(medical.indexHtml)
  })

  it('gives the Reader its own root, public and output inside the workspace', () => {
    const reader = resolveViteAppPaths('ocr-reader')
    expect(reader.applicationRoot).toBe(join(repoRoot, 'apps', 'ocr-reader'))
    expect(reader.sourceDir).toBe(join(repoRoot, 'apps', 'ocr-reader', 'src'))
    expect(reader.publicDir).toBe(join(repoRoot, 'apps', 'ocr-reader', 'public'))
    expect(reader.buildOutputDir).toBe(join(repoRoot, 'apps', 'ocr-reader', 'dist'))
    expect(reader.indexHtml).toBe(join(repoRoot, 'apps', 'ocr-reader', 'index.html'))

    // The two applications never share a root, a public directory or an output
    // directory, so neither build can empty the other's artifacts.
    const medical = resolveViteAppPaths('medical-parser')
    expect(reader.applicationRoot).not.toBe(medical.applicationRoot)
    expect(reader.publicDir).not.toBe(medical.publicDir)
    expect(reader.buildOutputDir).not.toBe(medical.buildOutputDir)
  })

  it('rejects an unknown application target instead of falling back', () => {
    expect(() => resolveViteAppPaths('unknown-app')).toThrow(/Unknown application target/)
  })
})
