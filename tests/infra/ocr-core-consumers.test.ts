import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { appPath, repoPath } from '../helpers/paths.ts'

/**
 * Consumer boundary of the shared `@confidentscan/ocr-core` package.
 *
 * The package-level guarantees (the package never imports the application, and
 * its source graph is acyclic) are asserted next to the package in
 * `packages/ocr-core/tests/packageContract.test.ts`. This suite checks the
 * other direction: every application, worker, browser-probe and test consumer
 * must reach the neutral OCR core through its public entry point instead of a
 * package-internal path.
 */

const PACKAGE_NAME = '@confidentscan/ocr-core'

// The package declares the main entry and a small set of lazily loadable
// engine entry points. Every other subpath (and any relative import into the
// package workspace) would bypass the public API.
const packageManifest = JSON.parse(
  readFileSync(repoPath('packages', 'ocr-core', 'package.json'), 'utf8'),
) as { exports?: Record<string, string> }

const PUBLIC_SPECIFIERS = new Set(
  Object.keys(packageManifest.exports ?? {}).map((subpath) =>
    subpath === '.' ? PACKAGE_NAME : `${PACKAGE_NAME}${subpath.slice(1)}`,
  ),
)

/** Recursively collect every `.ts`/`.tsx` file under a directory. */
const collectSources = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...collectSources(full))
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      found.push(full)
    }
  }
  return found
}

// Application sources, the detector-probe entry points and the repository test
// suite are the consumers of the shared package.
const consumerSources = [
  ...collectSources(appPath('src')),
  ...collectSources(appPath('scripts')),
  ...collectSources(repoPath('tests')),
]

const readSource = (path: string): string => readFileSync(path, 'utf8')

/** Collect the import specifiers of a source file. */
const importSpecifiers = (source: string): string[] => {
  const specifiers: string[] = []
  const patterns = [
    /from\s+['"]([^'"]+)['"]/g,
    /import\s+['"]([^'"]+)['"]/g,
    /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1]
      if (specifier !== undefined) {
        specifiers.push(specifier)
      }
    }
  }
  return specifiers
}

// Import specifiers that would bypass the package's public entry points: an
// undeclared subpath into the package (`@confidentscan/ocr-core/src/...`) or a direct
// relative import into the package workspace.
const isPublicApiBypass = (specifier: string): boolean =>
  (specifier.startsWith(`${PACKAGE_NAME}/`) && !PUBLIC_SPECIFIERS.has(specifier)) ||
  specifier.includes('ocr-core/src') ||
  specifier.includes('packages/ocr-core')

describe('ocr-core consumer boundary', () => {
  it('reaches the neutral OCR core only through the public entry point', () => {
    // Positive control: without a real consumer this suite could pass
    // vacuously, so at least one public-API import is required.
    let publicImports = 0

    for (const file of consumerSources) {
      const source = readSource(file)
      for (const specifier of importSpecifiers(source)) {
        if (specifier === PACKAGE_NAME) {
          publicImports += 1
        }
        expect(
          isPublicApiBypass(specifier),
          `${relative(repoPath(), file)} bypasses the public API (${specifier})`,
        ).toBe(false)
      }
    }

    expect(publicImports).toBeGreaterThan(0)
  })

  it('imports the neutral engines from the public API in the application adapters', () => {
    for (const engine of ['TesseractEngine.ts', 'PaddleOcrEngine.ts']) {
      const source = readSource(appPath('src', 'infrastructure', 'ocr', engine))
      const importsPublicApi = [...PUBLIC_SPECIFIERS].some((specifier) =>
        source.includes(`from '${specifier}'`),
      )
      expect(
        importsPublicApi,
        `${engine} must import the neutral engine from a public entry point`,
      ).toBe(true)
    }
  })

  it('keeps the application path alias out of the neutral package', () => {
    for (const file of collectSources(repoPath('packages', 'ocr-core', 'src'))) {
      const source = readSource(file)
      expect(
        /from\s+['"]@\//.test(source),
        `${relative(repoPath(), file)} uses the application alias`,
      ).toBe(false)
    }
  })
})
