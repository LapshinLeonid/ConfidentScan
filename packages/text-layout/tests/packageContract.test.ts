import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const packageRoot = fileURLToPath(new URL('..', import.meta.url))
const sourceRoot = join(packageRoot, 'src')

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

/** Recursively collect every TypeScript source file under `dir`. */
const collectSources = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...collectSources(path))
    } else if (entry.name.endsWith('.ts')) {
      found.push(path)
    }
  }
  return found
}

interface PackageManifest {
  name?: string
  private?: boolean
  exports?: Record<string, string>
  dependencies?: Record<string, string>
}

const manifest = readJson<PackageManifest>(join(packageRoot, 'package.json'))

// The stable public surface of the package. A neutral consumer and the Medical
// Parser must reach the layout contracts and the universal geometry and
// reading-order algorithms through the single public entry point, so the list
// is asserted to stay re-exported from `src/index.ts`.
const PUBLIC_API = [
  'TextLine',
  'TextParagraph',
  'LayoutMode',
  'layoutBounds',
  'horizontalGap',
  'verticalGap',
  'verticalOverlapRatio',
  'unionBounds',
  'projectedCenterY',
  'estimateColumnLeft',
  'orderLines',
  'detectTiltedFlow',
  'orderByFlow',
  'buildLines',
  'nominalLineHeight',
  'resolveLayoutOptions',
  'DEFAULT_LAYOUT_OPTIONS',
  'normalizeText',
  'SeparatedBlockPair',
  'resolveNativeLayout',
  'buildNativeLayout',
  'assignBlocksToNativeLines',
  'bestNativeLine',
  'analyzeTextLayout',
  'LayoutPolicies',
  'TextLayoutInput',
  'TextLayoutOptions',
  'TextLayoutAnalysis',
  'TextLayoutCandidate',
  'LayoutAnalysisTrace',
  'OrderRecovery',
  'OrderRecoveryOutcome',
  'OrderRecoveryRequest',
  'BlockSelector',
  'BlockSelectionOutcome',
  'BlockSelectionRequest',
  'ExtraHeadingCriterion',
  'DEFAULT_TEXT_LAYOUT_OPTIONS',
  'ResolvedTextLayoutOptions',
  'resolveTextLayoutOptions',
  'buildParagraphs',
  'continuesParagraph',
  'computeLineGaps',
  'isHeading',
  'isCaption',
  'toCandidate',
  'splitNativeLineRuns',
  'NativeLineRun',
  'NATIVE_RUN_REFERENCE_HEIGHT_FACTOR',
  'NATIVE_RUN_TYPICAL_GAP_FACTOR',
]

// Medical-only identifiers that must never leak into the neutral package. The
// package must not know about the medical domain, its dictionaries, its
// prefix-retry evidence or its region rules.
const MEDICAL_MARKERS = [
  'prefixRetry',
  'DiagnosisPrefixRetry',
  'MedicalOCRDocument',
  'MedicalTextBlock',
  'patientInfo',
  'FlowBodyReplayTrace',
  'sectionCaptions',
  'bottomInterfaceBand',
]

/** Collect the import specifiers of a TypeScript source file. */
const importSpecifiers = (source: string): string[] => {
  const specifiers: string[] = []
  const pattern = /from\s+['"]([^'"]+)['"]/g
  for (const match of source.matchAll(pattern)) {
    const specifier = match[1]
    if (specifier !== undefined) {
      specifiers.push(specifier)
    }
  }
  return specifiers
}

/**
 * Detect an import cycle in the package source graph.
 *
 * Only relative imports between files of this package participate: the public
 * entry point and the source modules must form a DAG, so a future change cannot
 * introduce a circular dependency that would hide an accidental reverse
 * coupling.
 */
const findImportCycle = (): string[] | null => {
  const sources = collectSources(sourceRoot)
  const byPath = new Set(sources)

  const resolveImport = (from: string, specifier: string): string | null => {
    if (!specifier.startsWith('.')) {
      return null
    }
    const base = join(join(from, '..'), specifier)
    for (const candidate of [base, `${base}.ts`, join(base, 'index.ts')]) {
      if (byPath.has(candidate)) {
        return candidate
      }
    }
    return null
  }

  const edges = new Map<string, string[]>()
  for (const path of sources) {
    const source = readFileSync(path, 'utf8')
    const targets: string[] = []
    for (const specifier of importSpecifiers(source)) {
      const target = resolveImport(path, specifier)
      if (target !== null) {
        targets.push(target)
      }
    }
    edges.set(path, targets)
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()
  const stack: string[] = []

  const visit = (path: string): string[] | null => {
    if (visiting.has(path)) {
      const start = stack.indexOf(path)
      return [...stack.slice(start), path]
    }
    if (visited.has(path)) {
      return null
    }
    visiting.add(path)
    stack.push(path)
    for (const next of edges.get(path) ?? []) {
      const cycle = visit(next)
      if (cycle !== null) {
        return cycle
      }
    }
    stack.pop()
    visiting.delete(path)
    visited.add(path)
    return null
  }

  for (const path of sources) {
    const cycle = visit(path)
    if (cycle !== null) {
      return cycle
    }
  }
  return null
}

describe('text-layout package contract', () => {
  it('is a private workspace with a public entry point', () => {
    expect(manifest.name).toBe('@confidentscan/text-layout')
    expect(manifest.private).toBe(true)
    expect(manifest.exports?.['.']).toBe('./src/index.ts')
  })

  it('keeps the stable public API re-exported from the entry point', () => {
    const entry = readFileSync(join(sourceRoot, 'index.ts'), 'utf8')
    for (const name of PUBLIC_API) {
      expect(entry, `${name} must stay part of the public API`).toContain(name)
    }
  })

  it('keeps the app-specific path alias out of the package configuration', () => {
    const config = readJson<{ compilerOptions?: { paths?: Record<string, string[]> } }>(
      join(packageRoot, 'tsconfig.json'),
    )
    // The root configuration defines `@/*` for the application; the package
    // overrides it with an empty map so it can never resolve application code.
    expect(config.compilerOptions?.paths).toEqual({})
  })

  it('depends on the neutral OCR contracts and no other workspace package', () => {
    const workspaceDependencies = Object.entries(manifest.dependencies ?? {}).filter(([name]) =>
      name.startsWith('@confidentscan/'),
    )
    expect(workspaceDependencies).toEqual([['@confidentscan/ocr-core', '0.1.0']])
  })

  it('keeps the package source graph acyclic', () => {
    const cycle = findImportCycle()
    expect(cycle, cycle ? `import cycle: ${cycle.join(' -> ')}` : undefined).toBeNull()
  })

  it('does not import application or medical code and reaches the OCR core publicly', () => {
    const sources = collectSources(sourceRoot)
    expect(sources.length).toBeGreaterThan(0)

    for (const path of sources) {
      const contents = readFileSync(path, 'utf8')
      const label = relative(packageRoot, path)
      expect(contents, `${label} must not import the application alias`).not.toMatch(
        /from\s+['"]@\//,
      )
      expect(contents, `${label} must not import apps/`).not.toMatch(/from\s+['"][^'"]*apps\//)
      expect(contents, `${label} must not import the medical parser`).not.toMatch(
        /@confidentscan\/medical-parser/,
      )
      expect(contents, `${label} must not bypass the OCR core package`).not.toMatch(/ocr-core\/src/)
      // The heavy OCR engines live behind the `@confidentscan/ocr-core/tesseract` and
      // `@confidentscan/ocr-core/paddleocr` subpaths. Reaching them from the neutral
      // layout would pull the engines into a chunk that only needs geometry and
      // would break the lazy loading of the OCR implementations.
      expect(contents, `${label} must not import an OCR engine subpath`).not.toMatch(
        /@confidentscan\/ocr-core\/(tesseract|paddleocr)/,
      )
    }
  })

  it('keeps the neutral contracts free of medical concepts', () => {
    for (const path of collectSources(sourceRoot)) {
      const contents = readFileSync(path, 'utf8')
      for (const marker of MEDICAL_MARKERS) {
        expect(
          contents.includes(marker),
          `${relative(packageRoot, path)} carries the medical marker ${marker}`,
        ).toBe(false)
      }
    }
  })
})
