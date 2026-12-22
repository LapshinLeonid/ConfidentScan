import { describe, expect, it } from 'vitest'

import {
  analyzeDocumentSections,
  extractDocumentFields,
} from '@/application/services/BatchProcessingService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  nativeStructureFromFixtureLines,
  stackFixtureLines,
} from '../helpers/ocrDocumentFixtures.ts'
import {
  parseDiagnosticsDocuments,
  summarizeRawMetrics,
} from '../../scripts/ocr-regression/rawMetrics.mjs'

/**
 * Regression coverage for the raw-OCR aggregates.
 *
 * The fixtures are rendered by the real diagnostics service, so the parser is
 * exercised on the exact text the application produces, including the
 * paragraph and native-structure sections that used to inflate the coordinate
 * coverage of the geometric layout lines.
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

/** Build an analyzed document from a recognized OCR result. */
function analyzedDocument(id: string, ocrDocument: OCRDocument): Document {
  const base: Document = { id, image: imageSource(id), status: 'completed', ocrDocument }
  const sections = analyzeDocumentSections(base)
  const withSections = { ...base, sections }
  const { result: extractionResult, snapshot: extractionSnapshot } = extractDocumentFields(
    withSections,
    sections,
  )
  return { ...withSections, extractionResult, extractionSnapshot }
}

/** Build a completed job over the given analyzed documents. */
function jobFrom(documents: readonly Document[]): ProcessingJob {
  return {
    id: 'job-1',
    status: 'completed',
    documents,
    results: documents.map((document) => ({
      documentId: document.id,
      status: 'completed',
      extractionResult: document.extractionResult,
      extractionSnapshot: document.extractionSnapshot,
    })),
    preprocessingEnabled: true,
    layoutMode: 'geometric',
  }
}

/** Render the diagnostics text of a document built from the given lines. */
function diagnosticsText(lines: readonly { text: string; role?: 'heading' }[]): string {
  const ocrDocument: OCRDocument = {
    ...stackFixtureLines(lines),
    nativeStructure: nativeStructureFromFixtureLines(lines),
  }
  const job = jobFrom([analyzedDocument('doc', ocrDocument)])
  return new DiagnosticsService({ applicationVersion: '9.9.9' }).toTextFromJob(job)
}

describe('scripts/ocr-regression/rawMetrics.mjs on real diagnostics output', () => {
  const lines = [{ text: 'Альфа' }, { text: 'Бета' }]

  it('renders the paragraph and native sections the parser must not count', () => {
    const text = diagnosticsText(lines)

    expect(text).toContain('Resulting lines (fed to the structure analyzer):')
    expect(text).toContain('Resulting paragraphs (fed to the structure analyzer):')
    expect(text).toContain('Native Tesseract lines:')
    expect(text).toContain('Native Tesseract paragraphs:')
  })

  it('counts only the geometric layout lines for coordinate coverage', () => {
    const ocrDocument: OCRDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])
    const layout = new DiagnosticsService({ applicationVersion: '9.9.9' }).buildReport(job)
      .documents[0]?.layout

    const parsed = parseDiagnosticsDocuments(
      new DiagnosticsService({ applicationVersion: '9.9.9' }).toTextFromJob(job),
    )[0]

    // The report must describe every source of coordinates, so the regression
    // would have gone unnoticed without paragraphs and native lines.
    expect(layout?.paragraphs.length ?? 0).toBeGreaterThan(0)
    expect(layout?.nativeLines.length ?? 0).toBeGreaterThan(0)
    expect(layout?.nativeParagraphs.length ?? 0).toBeGreaterThan(0)

    expect(parsed?.layoutLines.total).toBe(layout?.lines.length)
    expect(parsed?.layoutLines.withBounds).toBe(layout?.lines.length)
    expect(parsed?.layoutLines.withBounds).toBeLessThan(
      (layout?.lines.length ?? 0) +
        (layout?.paragraphs.length ?? 0) +
        (layout?.nativeLines.length ?? 0) +
        (layout?.nativeParagraphs.length ?? 0),
    )
  })

  it('never reports more than 100% coordinate coverage', () => {
    const summary = summarizeRawMetrics(parseDiagnosticsDocuments(diagnosticsText(lines)))

    expect(summary.layoutLines.boundsRatio).not.toBeNull()
    expect(summary.layoutLines.boundsRatio ?? 0).toBeLessThanOrEqual(1)
    expect(summary.blocks.boundsRatio ?? 0).toBeLessThanOrEqual(1)
  })

  it('ignores the retired contrast-probe alternatives in an archived v0.2.7 dump', () => {
    // An archived dump produced before the v0.2.7 contrast probe was retired
    // still carries the per-block alternative decode next to the baseline. The
    // parser must keep reading it and must never mix the alternative confidence
    // into the baseline aggregate.
    const archived = [
      'FILE: probe.png',
      '[2] OCR RESULT',
      'Full text:',
      'Альфа',
      'Бета',
      'Recognized blocks:',
      'Block 1:',
      '  Id: block-0',
      '  Text: Альфа',
      '  Bounding box: x=10, y=20, width=100, height=12',
      '  Confidence: 90',
      '  Contrast probe: variant=contrast-p05-p95-v1 status=improved gain=1.60 span=36.0 p5=102.0 p95=138.0 durationMs=2.50',
      '  Contrast probe alternative: text="альтернатива" confidence=0.990 baselineConfidence=0.700',
      'Block 2:',
      '  Id: block-1',
      '  Text: Бета',
      '  Bounding box: x=10, y=40, width=100, height=12',
      '  Confidence: 90',
    ].join('\n')

    const parsed = parseDiagnosticsDocuments(archived)[0]

    // Only the baseline block confidences (90) are aggregated; the archived
    // probe's 0.99 alternative confidence is never mixed in.
    expect(parsed?.blocks.total).toBe(2)
    expect(parsed?.blocks.confidences).toEqual([90, 90])
  })
})

describe('scripts/ocr-regression/rawMetrics.mjs source-text geometry', () => {
  /** Build a line-like OCR block for a Paddle-like document. */
  function lineBlock(id: string, text: string, y: number, width: number, height: number) {
    return { id, text, confidence: 88, bounds: { x: 20, y, width, height } }
  }

  /** Build a Paddle-like OCR document without a native hierarchy. */
  function paddleOCRDocument(): OCRDocument {
    return {
      imageWidth: 1000,
      imageHeight: 800,
      text: 'Первая распознанная строка\nВторая распознанная строка',
      blocks: [
        lineBlock('l1', 'Первая распознанная строка текста', 100, 400, 20),
        lineBlock('l2', 'Вторая распознанная строка текста', 140, 420, 14),
      ],
    }
  }

  /** Render the diagnostics text of a Paddle-like document. */
  function paddleDiagnosticsText(): string {
    const job = jobFrom([analyzedDocument('doc', paddleOCRDocument())])
    return new DiagnosticsService({ applicationVersion: '9.9.9' }).toTextFromJob(job)
  }

  it('parses the raw and effective geometry of a line-block engine', () => {
    const parsed = parseDiagnosticsDocuments(paddleDiagnosticsText())[0]

    expect(parsed?.geometry?.kind).toBe('non-native-line-block-proxy')
    expect(parsed?.geometry?.raw?.totalBlocks).toBe(2)
    expect(parsed?.geometry?.raw?.eligibleCount).toBe(2)
    expect(parsed?.geometry?.raw?.medianThicknessPx).toBe(17)
    expect(parsed?.geometry?.raw?.smallThicknessCount).toBe(1)
    expect(parsed?.geometry?.effective?.totalBlocks).toBeGreaterThan(0)
  })

  it('aggregates the geometry without presenting it as CER or WER', () => {
    const summary = summarizeRawMetrics(parseDiagnosticsDocuments(paddleDiagnosticsText()))

    expect(summary.geometry.raw.availableDocuments).toBe(1)
    expect(summary.geometry.raw.medianThicknessPx).toBe(17)
    expect(summary.geometry.raw.eligibleCount).toBe(2)
    expect(summary.geometry.raw.smallThicknessCount).toBe(1)
    expect(summary.geometry.raw.smallThicknessFraction).toBe(0.5)
    expect(summary.geometry.effective.availableDocuments).toBe(1)
  })

  it('reports native word segmentation as unavailable rather than zero', () => {
    const lines = [{ text: 'Альфа' }, { text: 'Бета' }]
    const ocrDocument: OCRDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])
    const text = new DiagnosticsService({ applicationVersion: '9.9.9' }).toTextFromJob(job)

    const parsed = parseDiagnosticsDocuments(text)[0]
    expect(parsed?.geometry?.kind).toBe('unavailable')
    expect(parsed?.geometry?.unavailableReason).toBe('native word segmentation')
    expect(parsed?.geometry?.raw).toBeNull()
    expect(parsed?.geometry?.effective).toBeNull()

    const summary = summarizeRawMetrics(parseDiagnosticsDocuments(text))
    expect(summary.geometry.raw.availableDocuments).toBe(0)
    expect(summary.geometry.raw.medianThicknessPx).toBeNull()
    expect(summary.geometry.raw.totalBlocks).toBe(0)
  })

  it('accepts an archived v0.2.7 report without the geometry section', () => {
    const archived = [
      'FILE: old.png',
      '[2] OCR RESULT',
      'Full text:',
      'Альфа',
      'Recognized blocks:',
      'Block 1:',
      '  Id: block-0',
      '  Text: Альфа',
      '  Bounding box: x=10, y=20, width=100, height=12',
      '  Confidence: 90',
    ].join('\n')

    const parsed = parseDiagnosticsDocuments(archived)[0]
    expect(parsed?.geometry).toBeNull()

    const summary = summarizeRawMetrics(parseDiagnosticsDocuments(archived))
    expect(summary.geometry.raw.availableDocuments).toBe(0)
    expect(summary.geometry.raw.medianThicknessPx).toBeNull()
    expect(summary.geometry.effective.medianLengthPerCharacterPx).toBeNull()
  })
})
