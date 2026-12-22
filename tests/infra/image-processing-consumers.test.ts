import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { appPath, repoPath } from '../helpers/paths.ts'

/**
 * Consumer boundary of the shared `@confidentscan/image-processing` package.
 *
 * The package-level guarantees (the package never imports the application or
 * `@confidentscan/ocr-core`, and its source graph is acyclic) are asserted next to the
 * package in `packages/image-processing/tests/packageContract.test.ts`. This
 * suite checks the other direction: every application, worker and browser-probe
 * consumer must reach the shared operations through the public entry point
 * instead of a transitional re-export or a package-internal path.
 */

const PACKAGE_NAME = '@confidentscan/image-processing'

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
  ...collectSources(repoPath('packages', 'ocr-core', 'src')),
  ...collectSources(repoPath('tests')),
]

const readSource = (path: string): string => readFileSync(path, 'utf8')

/**
 * Collect the import specifiers of a source file.
 *
 * Matches static `import ... from '...'`, side-effect `import '...'` and
 * dynamic `import('...')` forms. Only the specifier is inspected, so a test
 * that merely mentions a package path in a string literal is not treated as an
 * import.
 */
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

// Import specifiers that would bypass the package's public entry point: a
// subpath into the package (`@confidentscan/image-processing/src/...`) or a direct
// relative import into the package workspace.
const isPublicApiBypass = (specifier: string): boolean =>
  specifier.startsWith(`${PACKAGE_NAME}/`) ||
  specifier.includes('image-processing/src') ||
  specifier.includes('packages/image-processing')

// The subject-specific bottom-interface-band contract was moved out of the
// package into the application in MOD-03.2; it must not reappear in the package.
const SUBJECT_SPECIFIC_MARKERS = ['BottomInterfaceBand', 'bottomInterfaceBand', 'interfaceBand']

describe('image-processing consumer boundary', () => {
  it('removes the transitional application re-export of the shared operations', () => {
    expect(
      existsSync(appPath('src', 'infrastructure', 'ocr', 'imagePreprocessor.ts')),
      'the transitional imagePreprocessor re-export must be deleted',
    ).toBe(false)

    for (const file of consumerSources) {
      const source = readSource(file)
      for (const specifier of importSpecifiers(source)) {
        expect(
          specifier.includes('imagePreprocessor'),
          `${relative(repoPath(), file)} still imports the removed re-export (${specifier})`,
        ).toBe(false)
      }
    }
  })

  it('reaches the shared operations only through the public entry point', () => {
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

  it('imports the shared preprocessing operations from the public API', () => {
    for (const engine of ['TesseractEngine.ts', 'PaddleOcrEngine.ts']) {
      // The neutral engines live in the OCR core package, so they are the
      // consumers of the shared preprocessing operations.
      const source = readSource(repoPath('packages', 'ocr-core', 'src', engine))
      expect(source, `${engine} must import the shared operation from the package`).toContain(
        `from '${PACKAGE_NAME}'`,
      )
      expect(source).toContain('preprocessImageForOCR')
    }
  })

  it('has the application engine adapters reach the neutral engines through the public subpaths', () => {
    // The application adapters no longer consume the raster operations
    // directly; they import the neutral engines from the OCR core package's
    // lazily loadable subpath entry points.
    const adapters = [
      { file: 'TesseractEngine.ts', subpath: '@confidentscan/ocr-core/tesseract' },
      { file: 'PaddleOcrEngine.ts', subpath: '@confidentscan/ocr-core/paddleocr' },
    ]

    for (const { file, subpath } of adapters) {
      const source = readSource(appPath('src', 'infrastructure', 'ocr', file))
      expect(source, `${file} must import the neutral engine from ${subpath}`).toContain(
        `from '${subpath}'`,
      )
      expect(source, `${file} must not consume the raster operations directly`).not.toContain(
        'preprocessImageForOCR',
      )
    }
  })

  it('keeps the subject-specific band contract out of the package', () => {
    for (const file of collectSources(repoPath('packages', 'image-processing', 'src'))) {
      const source = readSource(file)
      for (const marker of SUBJECT_SPECIFIC_MARKERS) {
        expect(
          source.includes(marker),
          `${relative(repoPath(), file)} carries the subject-specific marker ${marker}`,
        ).toBe(false)
      }
    }
  })
})
