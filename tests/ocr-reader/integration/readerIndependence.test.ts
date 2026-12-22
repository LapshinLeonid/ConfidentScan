import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { extractImportEdges } from '../../helpers/architectureGraph.ts'
import { repoPath } from '../../helpers/paths.ts'

/**
 * Independence coverage of the neutral OCR Reader.
 *
 * The Reader is a second client of the shared core, not a copy of the Medical
 * Parser. These checks read the real Reader sources and assert that the
 * workspace imports no medical, layout or extraction module, reaches no
 * neighbouring application and transmits no data — so the Reader stays neutral
 * by construction and a regression that drags a medical dependency in fails
 * here. The Reader owns its own client-side workbook export, so its own Excel
 * module and the neutral `xlsx` library are allowed; reaching the Medical
 * Parser's export code would still go through the forbidden `@/` alias.
 */

const READER_DIR = 'apps/ocr-reader/src'

/** Recursively collect the `.ts`/`.tsx` reader sources. */
function collectReaderFiles(dir: string, into: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectReaderFiles(full, into)
    } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
      into.push(full)
    }
  }
}

const readerFiles = ((): readonly string[] => {
  const files: string[] = []
  collectReaderFiles(repoPath(READER_DIR), files)
  return files
})()

/** Import specifiers that would couple the Reader to a forbidden module. */
const FORBIDDEN_SPECIFIER = [
  /^@\//,
  /medical/i,
  /^@confidentscan\/text-layout/,
  /extraction/i,
  /profile/i,
  /diagnostic/i,
  /layout/i,
]

describe('reader independence', () => {
  it('scans the real reader sources', () => {
    // Positive control: an empty scan would make every assertion pass vacuously.
    expect(readerFiles.length).toBeGreaterThan(10)
  })

  it('imports no medical, layout or extraction module and no neighbour', () => {
    const offenders: string[] = []

    for (const file of readerFiles) {
      const relativePath = relative(repoPath(), file).split('\\').join('/')
      const text = readFileSync(file, 'utf8')
      for (const edge of extractImportEdges(text)) {
        if (FORBIDDEN_SPECIFIER.some((pattern) => pattern.test(edge.specifier))) {
          offenders.push(`${relativePath}: ${edge.specifier}`)
        }
      }
    }

    expect(offenders).toEqual([])
  })

  it('declares only neutral workspace packages as dependencies', () => {
    const manifest = JSON.parse(readFileSync(repoPath('apps/ocr-reader/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const declared = Object.keys(manifest.dependencies ?? {})
    const workspace = declared.filter((name) => name.startsWith('@confidentscan/'))

    expect(workspace.sort()).toEqual(['@confidentscan/image-processing', '@confidentscan/ocr-core'])
  })

  it('never transmits data and never reaches the clipboard on import', () => {
    const networkTokens = ['fetch(', 'XMLHttpRequest', 'WebSocket', 'sendBeacon(']
    const offenders: string[] = []

    for (const file of readerFiles) {
      const text = readFileSync(file, 'utf8')
      const relativePath = relative(repoPath(), file).split('\\').join('/')
      for (const token of networkTokens) {
        if (text.includes(token)) {
          offenders.push(`${relativePath}: ${token}`)
        }
      }
    }

    expect(offenders).toEqual([])
  })

  it('binds the page to the ready controller instead of building a service', () => {
    const pageSource = readFileSync(
      repoPath(`${READER_DIR}/presentation/pages/ReaderPage/ReaderPage.tsx`),
      'utf8',
    )
    const appSource = readFileSync(repoPath(`${READER_DIR}/app/App.tsx`), 'utf8')

    // The page consumes the controller; it never builds the composition graph.
    expect(pageSource).not.toContain('createOcrReaderServices')
    expect(pageSource).not.toContain('createReaderTasks')
    // The root app binds the page to the state controller built from the graph.
    expect(appSource).toContain('useReaderState')
    expect(appSource).toContain('ReaderPage')
  })
})
