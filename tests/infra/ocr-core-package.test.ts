import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoPath } from '../helpers/paths.ts'

interface PackageManifest {
  name?: string
  private?: boolean
  exports?: Record<string, string>
  dependencies?: Record<string, string>
}

interface RootManifest {
  workspaces?: string[]
}

const PACKAGE_DIR = join('packages', 'ocr-core')
const PACKAGE_NAME = '@confidentscan/ocr-core'
const PACKAGE_ENTRY = 'src/index.ts'

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

const packageManifest = readJson<PackageManifest>(repoPath(PACKAGE_DIR, 'package.json'))
const rootManifest = readJson<RootManifest>(repoPath('package.json'))
const lock = readJson<{ packages?: Record<string, { name?: string; link?: boolean }> }>(
  repoPath('package-lock.json'),
)

/** Recursively collect every `.ts` file under a directory. */
const collectTypeScriptFiles = (dir: string): string[] => {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...collectTypeScriptFiles(full))
    } else if (entry.name.endsWith('.ts')) {
      found.push(full)
    }
  }
  return found
}

const packageSources = collectTypeScriptFiles(repoPath(PACKAGE_DIR, 'src'))
const readPackageSource = (name: string): string =>
  readFileSync(join(repoPath(PACKAGE_DIR, 'src'), name), 'utf8')

// The application path alias and the application directory. The neutral
// package must never reach into either, so any occurrence is a boundary leak.
const APPLICATION_IMPORT = /(?:@\/|apps\/medical-parser|@confidentscan\/medical-parser)/

// Medical-only identifiers that must not appear in the neutral contracts.
const MEDICAL_MARKERS = [
  'prefixRetry',
  'DiagnosisPrefixRetry',
  'DiagnosisExtraction',
  'MedicalOCRDocument',
  'MedicalTextBlock',
  'ExtractionResult',
  'DocumentSection',
  'atrialFibrillation',
  'medicalHistory',
  'inpatientDays',
]

describe('OCR core workspace', () => {
  it('registers a private package under packages/* with a public entry point', () => {
    expect(rootManifest.workspaces).toContain('packages/*')
    expect(existsSync(repoPath(PACKAGE_DIR, 'package.json'))).toBe(true)
    expect(packageManifest.name).toBe(PACKAGE_NAME)
    expect(packageManifest.private).toBe(true)
    expect(packageManifest.exports?.['.']).toBe(`./${PACKAGE_ENTRY}`)
    expect(existsSync(repoPath(PACKAGE_DIR, PACKAGE_ENTRY))).toBe(true)
  })

  it('reuses the shared raster contracts instead of relocating them', () => {
    // The preprocessing diagnostics and the bottom-interface band belong to
    // `@confidentscan/image-processing`; the OCR core must only consume them.
    expect(existsSync(repoPath(PACKAGE_DIR, 'src', 'OCRPreprocessing.ts'))).toBe(false)
    expect(existsSync(repoPath(PACKAGE_DIR, 'src', 'BottomInterfaceBand.ts'))).toBe(false)
    expect(packageManifest.dependencies?.['@confidentscan/image-processing']).toBeDefined()
    expect(readPackageSource('OCRDocument.ts')).toContain("from '@confidentscan/image-processing'")
  })

  it('records the package in the single root lock file', () => {
    expect(lock.packages?.['packages/ocr-core']?.name).toBe(PACKAGE_NAME)
    expect(lock.packages?.['node_modules/@confidentscan/ocr-core']?.link).toBe(true)
  })

  it('keeps every neutral source file free of application imports', () => {
    expect(packageSources.length).toBeGreaterThan(0)
    for (const file of packageSources) {
      const source = readFileSync(file, 'utf8')
      expect(
        APPLICATION_IMPORT.test(source),
        `${relative(repoPath(), file)} leaks an app import`,
      ).toBe(false)
    }
  })

  it('keeps the neutral contracts free of medical fields', () => {
    for (const file of packageSources) {
      const source = readFileSync(file, 'utf8')
      for (const marker of MEDICAL_MARKERS) {
        expect(
          source.includes(marker),
          `${relative(repoPath(), file)} carries the medical marker ${marker}`,
        ).toBe(false)
      }
    }
  })

  it('does not depend on the medical diagnostics barrel from the package entry point', () => {
    const entry = readPackageSource('index.ts')
    expect(entry).not.toContain('domain/diagnostics')
    expect(entry).toContain('./PipelineDiagnostics.ts')
  })

  it('owns the neutral OCR worker protocol and runtime', () => {
    // The worker protocol and its runtime are engine- and application-agnostic,
    // so they live in the neutral package instead of the application workspace.
    expect(existsSync(repoPath(PACKAGE_DIR, 'src', 'OCRWorkerProtocol.ts'))).toBe(true)
    expect(existsSync(repoPath(PACKAGE_DIR, 'src', 'OCRWorkerRuntime.ts'))).toBe(true)
    // The main-thread session that drives a single worker is neutral as well.
    expect(existsSync(repoPath(PACKAGE_DIR, 'src', 'OCRWorkerSession.ts'))).toBe(true)
    // The reusable batch orchestration is neutral too: the queues, the engine
    // switch and the termination epoch have a single implementation in the core.
    expect(existsSync(repoPath(PACKAGE_DIR, 'src', 'OCROrchestrator.ts'))).toBe(true)
    expect(
      existsSync(repoPath('apps/medical-parser/src/infrastructure/workers/ocrWorkerProtocol.ts')),
    ).toBe(false)
    expect(
      existsSync(repoPath('apps/medical-parser/src/infrastructure/workers/ocrWorkerRuntime.ts')),
    ).toBe(false)
    expect(
      existsSync(repoPath('apps/medical-parser/src/infrastructure/workers/ocrWorkerSession.ts')),
    ).toBe(false)

    const entry = readPackageSource('index.ts')
    expect(entry).toContain("from './OCRWorkerProtocol.ts'")
    expect(entry).toContain("from './OCRWorkerRuntime.ts'")
    expect(entry).toContain("from './OCRWorkerSession.ts'")
    expect(entry).toContain("from './OCROrchestrator.ts'")
  })

  it('makes the application worker entry point use the neutral runtime', () => {
    const workerEntry = readFileSync(
      repoPath('apps/medical-parser/src/infrastructure/workers/ocr.worker.ts'),
      'utf8',
    )
    expect(workerEntry).toContain("import { OCRWorkerRuntime } from '@confidentscan/ocr-core'")
    // The engine composition stays in the application: the neutral runtime
    // never creates an engine itself.
    expect(workerEntry).toContain("from '@/infrastructure/workers/ocrEngineFactories.ts'")
  })
})

describe('OCR orchestration boundary', () => {
  const orchestrator = readFileSync(
    repoPath('apps/medical-parser/src/application/services/OCROrchestrator.ts'),
    'utf8',
  )
  const document = readFileSync(
    repoPath('apps/medical-parser/src/domain/document/Document.ts'),
    'utf8',
  )

  it('depends on the neutral OCR task instead of the medical document', () => {
    // The neutral task is imported from the package; the import list may also
    // carry the neutral worker-protocol types the orchestrator talks to.
    expect(orchestrator).toMatch(
      /import type \{[^}]*\bOCRTask\b[^}]*\} from '@confidentscan\/ocr-core'/,
    )
    expect(orchestrator).not.toContain('domain/document/Document')
    // The orchestration must not require medical sections or extracted fields.
    expect(orchestrator).not.toContain('sections')
    expect(orchestrator).not.toContain('extractionResult')
  })

  it('models the medical document as an extension of the neutral task', () => {
    expect(document).toContain("import type { OCRTask } from '@confidentscan/ocr-core'")
    expect(document).toContain('extends OCRTask')
  })

  it('delegates the batch lifecycle to the neutral orchestrator', () => {
    // The application keeps only the adapter: the queues and the worker
    // lifecycle live in the neutral package, so the application must not own a
    // second session or drive the worker protocol directly.
    expect(orchestrator).toContain('OCROrchestrator as NeutralOCROrchestrator')
    expect(orchestrator).not.toContain('OCRWorkerSession')
    expect(orchestrator).not.toContain('OCRWorkerRequest')
    expect(orchestrator).not.toContain('postMessage')
  })
})
