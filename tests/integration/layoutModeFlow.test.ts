import { describe, expect, it } from 'vitest'

import type { BatchOCROrchestrator } from '@/application/ports/OCROrchestrator.ts'
import {
  analyzeDocumentLayout,
  analyzeDocumentSections,
  BatchProcessingService,
  extractDocumentFields,
} from '@/application/services/BatchProcessingService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import { analyzeTextLayout } from '@/application/services/TextLayoutAnalyzer.ts'
import type { Document } from '@/domain/document/Document.ts'
import { DOCUMENT_SECTION_TYPES } from '@/domain/document/DocumentSection.ts'
import { toExtractionValues } from '@/domain/extraction/index.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'
import type {
  OCRNativeBlock,
  OCRNativeLine,
  OCRNativeParagraph,
  OCRNativeStructure,
} from '@confidentscan/ocr-core'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  COMPLETE_DISCHARGE_LINES,
  completeDischargeOCRDocument,
  nativeStructureFromFixtureLines,
  stackFixtureLines,
  type FixtureLineSpec,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * End-to-end integration coverage for the layout-mode switch.
 *
 * The whole path of the feature is exercised for real: a realistic
 * {@link OCRDocument} fixture is driven through the real
 * {@link BatchProcessingService}, the real layout analysis and the real
 * structure/field extraction, and the aggregated job is turned into a report
 * by the real {@link DiagnosticsService}. Only the OCR engine is replaced,
 * because running Tesseract.js in CI is neither deterministic nor available;
 * the replacement hands back the prepared fixtures, so the checks cover the
 * switch `geometric ↔ tesseract`, the structure and fields it produces, the
 * fallback when the native hierarchy is absent and the diagnostics that record
 * the selected mode.
 */

/** Build an image source matching the fixture image dimensions. */
function imageSource(id: string): ImageSource {
  return {
    id: `img-${id}`,
    name: `${id}.png`,
    blob: new Blob(['pixels'], { type: 'image/png' }),
    width: A4_WIDTH_300DPI,
    height: A4_HEIGHT_300DPI,
    mimeType: 'image/png',
  }
}

/** Build an uploaded document with the given identifier. */
function makeDocument(id: string): Document {
  return { id, image: imageSource(id), status: 'uploaded' }
}

/** Attach a recognized OCR result to a document. */
function withOCR(document: Document, ocrDocument: OCRDocument): Document {
  return { ...document, status: 'completed', ocrDocument }
}

/** An OCR result with no recognized text. */
function emptyOCRDocument(): OCRDocument {
  return { imageWidth: A4_WIDTH_300DPI, imageHeight: A4_HEIGHT_300DPI, text: '', blocks: [] }
}

/** Build a document failed at the OCR stage. */
function ocrFailed(document: Document): Document {
  return {
    ...document,
    status: 'failed',
    ocrError: { code: 'recognition_failed', message: 'engine exploded' },
  }
}

/**
 * Fake OCR orchestrator that recognizes documents from prepared fixtures.
 *
 * It records the batches it receives and the number of documents it actually
 * recognized, so a test can prove that switching the layout mode reuses the
 * already recognized result instead of running OCR again. The `terminate`
 * calls are counted so the tests can assert that the engine is always released.
 */
class FixtureOrchestrator implements BatchOCROrchestrator {
  /** Batches passed to {@link FixtureOrchestrator.processDocuments}, in order. */
  readonly calls: (readonly Document[])[] = []

  /** Number of documents the orchestrator actually recognized. */
  recognizedCount = 0

  /** Number of times {@link FixtureOrchestrator.terminate} was called. */
  terminateCalls = 0

  /** Recognition applied to every document of a batch. */
  private readonly recognize: (document: Document) => Document

  constructor(recognize: (document: Document) => Document) {
    this.recognize = recognize
  }

  processDocuments = (documents: readonly Document[]): Promise<readonly Document[]> => {
    this.calls.push(documents)
    this.recognizedCount += documents.length
    return Promise.resolve(documents.map((document) => this.recognize(document)))
  }

  terminate = (): Promise<void> => {
    this.terminateCalls += 1
    return Promise.resolve()
  }
}

/** Canonical lines of the complete discharge, used to build both layout views. */
const DISCHARGE_LINES: readonly FixtureLineSpec[] = COMPLETE_DISCHARGE_LINES

/**
 * Build an OCR document whose flat blocks and native hierarchy may differ.
 *
 * The flat blocks are always laid out from {@link DISCHARGE_LINES}, so the
 * geometric reconstruction is stable, while the native Tesseract hierarchy is
 * laid out from the given lines. This models an engine segmentation that
 * differs from the geometric one while keeping the coordinates aligned.
 *
 * Args:
 *   nativeLines: Lines reported by the native Tesseract hierarchy.
 *
 * Returns:
 *   An OCR document carrying both views of the same page.
 */
function dischargeOCRDocument(nativeLines: readonly FixtureLineSpec[]): OCRDocument {
  const document = stackFixtureLines(DISCHARGE_LINES)
  return { ...document, nativeStructure: nativeStructureFromFixtureLines(nativeLines) }
}

/** Build a native line for the hand-made hierarchies used by the tests. */
function nativeLine(
  id: string,
  text: string,
  order: number,
  bounds: { x: number; y: number; width: number; height: number },
): OCRNativeLine {
  return { id, text, order, confidence: 90, bounds }
}

/** Build a native paragraph from its lines. */
function nativeParagraph(
  id: string,
  lines: readonly OCRNativeLine[],
  bounds: { x: number; y: number; width: number; height: number },
): OCRNativeParagraph {
  return {
    id,
    text: lines.map((line) => line.text).join('\n'),
    order: 0,
    confidence: 90,
    bounds,
    lines,
  }
}

/** Build a native block from its paragraphs. */
function nativeBlock(
  id: string,
  paragraphs: readonly OCRNativeParagraph[],
  bounds: { x: number; y: number; width: number; height: number },
): OCRNativeBlock {
  return {
    id,
    text: paragraphs.map((paragraph) => paragraph.text).join('\n'),
    order: 0,
    confidence: 90,
    bounds,
    paragraphs,
  }
}

/** Wrap native blocks into a native structure. */
function nativeStructure(blocks: readonly OCRNativeBlock[]): OCRNativeStructure {
  return { blocks }
}

/** The section types of a document, in the order the analyzer returns them. */
function sectionTypes(document: Document, layoutMode: 'geometric' | 'tesseract'): string[] {
  return analyzeDocumentSections(document, layoutMode).map((section) => section.type)
}

describe('layout mode integration (switch → batch → structure/fields → diagnostics)', () => {
  it('produces the same sections and fields in both modes without re-recognizing', async () => {
    const ocrDocument = dischargeOCRDocument(DISCHARGE_LINES)
    const document = withOCR(makeDocument('a'), ocrDocument)
    const orchestrator = new FixtureOrchestrator((received) => received)
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const geometricJob = await service.process([document], { layoutMode: 'geometric' })
    const tesseractJob = await service.process(geometricJob.documents, { layoutMode: 'tesseract' })

    // The already recognized documents are re-analyzed in place: the engine is
    // never asked to recognize anything again.
    expect(orchestrator.calls).toEqual([])
    expect(orchestrator.recognizedCount).toBe(0)

    // The OCR result is the very same object in both runs.
    expect(geometricJob.documents[0]?.ocrDocument).toBe(ocrDocument)
    expect(tesseractJob.documents[0]?.ocrDocument).toBe(ocrDocument)

    // The selected mode is recorded on each job.
    expect(geometricJob.layoutMode).toBe('geometric')
    expect(tesseractJob.layoutMode).toBe('tesseract')

    // Both modes recover the same four sections and the same values.
    expect(sectionTypes(geometricJob.documents[0] as Document, 'geometric')).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
    expect(sectionTypes(tesseractJob.documents[0] as Document, 'tesseract')).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
    expect(tesseractJob.results[0]?.extractionResult).toEqual(
      geometricJob.results[0]?.extractionResult,
    )
    expect(toExtractionValues(tesseractJob.results[0]!.extractionResult!)).toEqual({
      fullName: 'Иванов Иван Иванович',
      medicalHistory: 'Пациент болеет в течение 5 лет. Ухудшение состояния в последние 2 недели.',
      inpatientDays: 45,
      atrialFibrillationType: 'I48.0 Пароксизмальная фибрилляция предсердий',
    })

    // Re-analyzing never mutates the recognized blocks.
    expect(document.ocrDocument?.blocks).toBe(ocrDocument.blocks)
  })

  it('uses the original native line and paragraph bounds and keeps the word blocks', () => {
    // The flat blocks carry two words on a single visual line. The native
    // hierarchy splits them into two lines and describes them with its own
    // boxes, so the native mode must keep those boxes instead of rebuilding
    // the geometric union.
    const flat = stackFixtureLines([{ text: 'Альфа Бета' }])
    const [alpha, beta] = flat.blocks
    if (!alpha || !beta || !alpha.bounds || !beta.bounds) {
      throw new Error('the fixture must produce two located word blocks')
    }

    const firstNativeLine = nativeLine('nl-1', 'Альфа', 0, alpha.bounds)
    const secondNativeLine = nativeLine('nl-2', 'Бета', 1, beta.bounds)
    const nativeParagraphBounds = { x: alpha.bounds.x, y: alpha.bounds.y, width: 200, height: 60 }
    const native = nativeStructure([
      nativeBlock(
        'nb-1',
        [nativeParagraph('np-1', [firstNativeLine, secondNativeLine], nativeParagraphBounds)],
        nativeParagraphBounds,
      ),
    ])
    const ocrDocument: OCRDocument = { ...flat, nativeStructure: native }

    const geometric = analyzeTextLayout({ blocks: ocrDocument.blocks, mode: 'geometric' })
    const tesseract = analyzeTextLayout({
      blocks: ocrDocument.blocks,
      mode: 'tesseract',
      nativeStructure: native,
    })

    // The geometric mode keeps its previous grouping: one visual line.
    expect(geometric.lines.map((line) => line.text)).toEqual(['Альфа Бета'])
    expect(geometric.lines).toHaveLength(1)

    // The native mode reuses the engine's split and its original coordinates.
    expect(tesseract.lines.map((line) => line.text)).toEqual(['Альфа', 'Бета'])
    expect(tesseract.lines.map((line) => line.bounds)).toEqual([alpha.bounds, beta.bounds])
    expect(tesseract.paragraphs.map((paragraph) => paragraph.bounds)).toEqual([
      nativeParagraphBounds,
    ])
    expect(tesseract.lines.map((line) => line.bounds)).not.toEqual([
      geometric.lines[0]?.bounds,
      geometric.lines[0]?.bounds,
    ])

    // Every native line still exposes the recognized words it contains.
    expect(tesseract.lines[0]?.blocks.map((block) => block.text)).toEqual(['Альфа'])
    expect(tesseract.lines[1]?.blocks.map((block) => block.text)).toEqual(['Бета'])
    expect(tesseract.lines.every((line) => line.blocks.length > 0)).toBe(true)
  })

  it('preserves the native reading order even when it differs from the geometric one', () => {
    const right = nativeLine('nr', 'Правая колонка', 0, { x: 400, y: 10, width: 120, height: 14 })
    const left = nativeLine('nl', 'Левая колонка', 1, { x: 10, y: 10, width: 120, height: 14 })
    const paragraph = nativeParagraph('np', [right, left], { x: 10, y: 10, width: 510, height: 14 })
    const structure = nativeStructure([nativeBlock('nb', [paragraph], paragraph.bounds)])
    const ocrDocument: OCRDocument = {
      imageWidth: A4_WIDTH_300DPI,
      imageHeight: A4_HEIGHT_300DPI,
      text: 'Правая колонка\nЛевая колонка',
      blocks: [],
      nativeStructure: structure,
    }

    const geometric = analyzeTextLayout({ blocks: ocrDocument.blocks, mode: 'geometric' })
    const tesseract = analyzeTextLayout({
      blocks: ocrDocument.blocks,
      mode: 'tesseract',
      nativeStructure: structure,
    })

    // With no flat blocks the geometric mode reconstructs nothing, while the
    // native mode keeps the engine order (right column first).
    expect(geometric.lines).toEqual([])
    expect(tesseract.lines.map((line) => line.text)).toEqual(['Правая колонка', 'Левая колонка'])
  })

  it('falls back to the geometric reconstruction when the OCR result carries no native hierarchy', () => {
    const document = withOCR(makeDocument('a'), completeDischargeOCRDocument())

    const geometric = analyzeDocumentSections(document, 'geometric')
    const tesseract = analyzeDocumentSections(document, 'tesseract')

    expect(tesseract.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])
    expect(tesseract.map((section) => section.type)).toEqual(
      geometric.map((section) => section.type),
    )
    expect(extractDocumentFields(document, tesseract, 'tesseract')).toEqual(
      extractDocumentFields(document, geometric, 'geometric'),
    )
  })

  it('prefers the native Tesseract segmentation when no mode is requested', async () => {
    const document = withOCR(makeDocument('a'), dischargeOCRDocument(DISCHARGE_LINES))
    const orchestrator = new FixtureOrchestrator((received) => received)
    const service = new BatchProcessingService({ orchestrator })

    // The mode is not chosen explicitly: the native segmentation is preferred.
    const job = await service.process([document])

    expect(job.layoutMode).toBe('tesseract')

    const report = new DiagnosticsService().buildReport(job)
    expect(report.documents[0]?.layout?.mode).toBe('tesseract')
    expect(report.documents[0]?.layout?.fallbackReason).toBeNull()
    expect(report.documents[0]?.layout?.nativeLines.length).toBeGreaterThan(0)
  })

  it('records the fallback and keeps the geometric grouping when the native hierarchy is absent', async () => {
    // A PaddleOCR-style OCR result carries no native hierarchy, so the default
    // source falls back to the geometric reconstruction.
    const document = withOCR(makeDocument('a'), completeDischargeOCRDocument())
    const orchestrator = new FixtureOrchestrator((received) => received)
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([document])
    const processed = job.documents[0] as Document

    expect(job.layoutMode).toBe('tesseract')
    // The fallback keeps the previous geometric grouping unchanged.
    expect(analyzeDocumentLayout(processed, 'tesseract')).toEqual(
      analyzeDocumentLayout(processed, 'geometric'),
    )
    expect(processed.sections?.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])

    const report = new DiagnosticsService().buildReport(job)
    expect(report.documents[0]?.layout?.mode).toBe('tesseract')
    expect(report.documents[0]?.layout?.fallbackReason).not.toBeNull()
    expect(new DiagnosticsService().toTextFromJob(job)).toContain('Fallback:')
  })

  it('applies the selected mode to documents that already carry an OCR result', async () => {
    // The native hierarchy drops the medical-history heading, so the two modes
    // must disagree about the recovered sections on the same OCR result.
    const nativeWithoutHistory = DISCHARGE_LINES.map((line) =>
      line.text === 'Анамнез заболевания' ? { text: 'Примечание', role: 'heading' as const } : line,
    )
    const document = withOCR(makeDocument('a'), dischargeOCRDocument(nativeWithoutHistory))
    const orchestrator = new FixtureOrchestrator((received) => received)
    const service = new BatchProcessingService({ orchestrator })

    const geometricJob = await service.process([document], { layoutMode: 'geometric' })
    const tesseractJob = await service.process(geometricJob.documents, { layoutMode: 'tesseract' })

    expect(orchestrator.calls).toEqual([])
    expect(geometricJob.documents[0]?.sections?.map((section) => section.type)).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
    expect(tesseractJob.documents[0]?.sections?.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
    ])
  })

  it('reports the mode, both structures and the extracted values for each run', async () => {
    const ocrDocument = dischargeOCRDocument(DISCHARGE_LINES)
    const document = withOCR(makeDocument('a'), ocrDocument)
    const orchestrator = new FixtureOrchestrator((received) => received)
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })
    const diagnostics = new DiagnosticsService({
      applicationVersion: '9.9.9',
      now: () => new Date('2024-05-06T07:08:09.000Z'),
    })

    const geometricJob = await service.process([document], { layoutMode: 'geometric' })
    const tesseractJob = await service.process(geometricJob.documents, { layoutMode: 'tesseract' })

    const geometricReport = diagnostics.buildReport(geometricJob)
    const tesseractReport = diagnostics.buildReport(tesseractJob)
    const geometricEntry = geometricReport.documents[0]
    const tesseractEntry = tesseractReport.documents[0]

    expect(geometricEntry?.layout?.mode).toBe('geometric')
    expect(tesseractEntry?.layout?.mode).toBe('tesseract')
    // The report compares both sources on the same, unchanged OCR result.
    expect(geometricEntry?.layout?.nativeLines.length).toBeGreaterThan(0)
    expect(tesseractEntry?.layout?.nativeLines.length).toBeGreaterThan(0)
    expect(geometricEntry?.layout?.readingOrderText.length).toBeGreaterThan(0)
    expect(tesseractEntry?.layout?.readingOrderText.length).toBeGreaterThan(0)

    const geometricText = diagnostics.toTextFromJob(geometricJob)
    const tesseractText = diagnostics.toTextFromJob(tesseractJob)
    expect(geometricText).toContain('Mode: geometric')
    expect(tesseractText).toContain('Mode: tesseract')
    expect(tesseractText).toContain('Value: Иванов Иван Иванович')
    expect(tesseractText).toContain('Native Tesseract lines:')
  })

  it('describes a document without a native hierarchy as an empty native section', async () => {
    const document = withOCR(makeDocument('a'), completeDischargeOCRDocument())
    const orchestrator = new FixtureOrchestrator((received) => received)
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([document], { layoutMode: 'tesseract' })
    const report = new DiagnosticsService().buildReport(job)
    const entry = report.documents[0]

    expect(entry?.layout?.mode).toBe('tesseract')
    // The fallback produced geometric lines, but the native section stays empty
    // instead of showing the fallback as if it were native output.
    expect(entry?.layout?.lines.length).toBeGreaterThan(0)
    expect(entry?.layout?.nativeLines).toEqual([])
    expect(entry?.layout?.nativeParagraphs).toEqual([])
    expect(new DiagnosticsService().toTextFromJob(job)).toContain('(нативная структура недоступна)')
  })

  it('keeps partial failures and documents without OCR in the end-to-end scenario', async () => {
    const ocrDocument = dischargeOCRDocument(DISCHARGE_LINES)
    const orchestrator = new FixtureOrchestrator((document) => {
      switch (document.id) {
        case 'complete':
          return withOCR(document, ocrDocument)
        case 'broken':
          return ocrFailed(document)
        case 'empty':
          return withOCR(document, emptyOCRDocument())
        default:
          // A document the engine could not recognize at all: it comes back
          // without an OCR result.
          return document
      }
    })
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })
    const documents = ['complete', 'broken', 'empty', 'uploaded'].map(makeDocument)

    const job = await service.process(documents, { layoutMode: 'tesseract' })

    expect(job.status).toBe('completed')
    expect(job.layoutMode).toBe('tesseract')
    expect(job.results.map((result) => result.status)).toEqual([
      'completed',
      'failed',
      'completed',
      'failed',
    ])
    expect(orchestrator.terminateCalls).toBe(1)

    const report = new DiagnosticsService().buildReport(job)
    expect(report.documents).toHaveLength(4)
    // Every document that carries an OCR result is described in the selected
    // mode; the ones without a usable OCR result have no layout to describe.
    expect(
      report.documents
        .filter((entry) => entry.layout !== null)
        .every((entry) => entry.layout?.mode === 'tesseract'),
    ).toBe(true)
    expect(report.documents[1]?.layout).toBeNull()
    expect(report.documents[3]?.layout).toBeNull()
    expect(report.documents[3]?.status).toBe('failed')
  })

  it('processes an empty batch in the selected mode without touching the engine', async () => {
    const orchestrator = new FixtureOrchestrator((document) => document)
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const job = await service.process([], { layoutMode: 'tesseract' })

    expect(job).toEqual({
      id: 'job-1',
      documents: [],
      status: 'completed',
      results: [],
      preprocessingEnabled: true,
      layoutMode: 'tesseract',
    })
    expect(orchestrator.calls).toEqual([])
    expect(orchestrator.terminateCalls).toBe(0)
  })

  it('processes a large batch in the native mode with one result per document', async () => {
    const ocrDocument = dischargeOCRDocument(DISCHARGE_LINES)
    const orchestrator = new FixtureOrchestrator((document) => withOCR(document, ocrDocument))
    const service = new BatchProcessingService({ orchestrator })
    const documents = Array.from({ length: 25 }, (_value, index) => makeDocument(`doc-${index}`))

    const job = await service.process(documents, { layoutMode: 'tesseract' })

    expect(job.status).toBe('completed')
    expect(job.results).toHaveLength(25)
    expect(new Set(job.results.map((result) => result.documentId)).size).toBe(25)
    expect(job.results.every((result) => result.status === 'completed')).toBe(true)
    expect(job.documents.every((document) => document.sections?.length === 3)).toBe(true)
    expect(orchestrator.calls).toHaveLength(25)
    expect(orchestrator.terminateCalls).toBe(1)
  })

  it('reconstructs the layout through the cached helper with the requested mode', () => {
    const ocrDocument = dischargeOCRDocument(DISCHARGE_LINES)
    const document = withOCR(makeDocument('a'), ocrDocument)

    const geometric = analyzeDocumentLayout(document, 'geometric')
    const tesseract = analyzeDocumentLayout(document, 'tesseract')

    expect(geometric?.lines.length).toBeGreaterThan(0)
    expect(tesseract?.lines.length).toBeGreaterThan(0)
    // The two modes are cached independently on the same OCR result.
    expect(analyzeDocumentLayout(document, 'geometric')).toBe(geometric)
    expect(analyzeDocumentLayout(document, 'tesseract')).toBe(tesseract)
    expect(analyzeDocumentLayout(makeDocument('none'), 'tesseract')).toBeNull()
  })
})
