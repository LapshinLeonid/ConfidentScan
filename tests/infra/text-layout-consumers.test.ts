import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { appPath, repoPath } from '../helpers/paths.ts'

/**
 * Consumer boundary of the shared `@confidentscan/text-layout` package.
 *
 * The package-level guarantees (the package never imports the application, and
 * its source graph is acyclic) are asserted next to the package in
 * `packages/text-layout/tests/packageContract.test.ts`. This suite checks the
 * other direction: every application and test consumer must reach the neutral
 * layout through its public entry point instead of a package-internal path.
 */

const PACKAGE_NAME = '@confidentscan/text-layout'

const packageManifest = JSON.parse(
  readFileSync(repoPath('packages', 'text-layout', 'package.json'), 'utf8'),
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

const consumerSources = [
  ...collectSources(appPath('src')),
  ...collectSources(appPath('scripts')),
  ...collectSources(repoPath('tests')),
]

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

const isPublicApiBypass = (specifier: string): boolean =>
  (specifier.startsWith(`${PACKAGE_NAME}/`) && !PUBLIC_SPECIFIERS.has(specifier)) ||
  specifier.includes('text-layout/src') ||
  specifier.includes('packages/text-layout')

describe('text-layout consumer boundary', () => {
  it('reaches the neutral layout only through the public entry point', () => {
    let publicImports = 0

    for (const file of consumerSources) {
      const source = readFileSync(file, 'utf8')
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
})
