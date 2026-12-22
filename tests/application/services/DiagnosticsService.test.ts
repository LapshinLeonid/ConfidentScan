import { describe, expect, it, vi } from 'vitest'

import {
  analyzeDocumentSections,
  extractDocumentFields,
} from '@/application/services/BatchProcessingService.ts'
import {
  DIAGNOSTICS_MIME_TYPE,
  DiagnosticsService,
} from '@/application/services/DiagnosticsService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import { createUpstreamFailureResult, toExtractionValues } from '@/domain/extraction/index.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'
import type { OCRDocument, TextBlock } from '@/domain/ocr/index.ts'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  completeDischargeOCRDocument,
  incompleteDischargeOCRDocument,
  nativeStructureFromFixtureLines,
  noisyDischargeOCRDocument,
  stackFixtureLines,
  structurelessOCRDocument,
} from '../../helpers/ocrDocumentFixtures.ts'
import {
  emptyExtractionSnapshot,
  makeExtractionResult,
} from '../../helpers/extractionResultFixtures.ts'

/**
 * Application-level coverage for the diagnostic report service.
 *
 * The tests drive the real layout, structure and extraction helpers through the
 * analyzed documents, so the report describes the same data the pipeline
 * produces. Only the OCR engine is replaced by prepared fixtures.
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

/**
 * Build a tilted text block from the center of its left baseline edge.
 *
 * The axis-aligned box is derived from the oriented geometry, so the block
 * carries both the inflated box and the baseline rotation, like a real scan.
 */
function tiltedBlock(
  id: string,
  text: string,
  x: number,
  y: number,
  length: number,
  thickness: number,
  angle: number,
): TextBlock {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const width = length * Math.abs(cos) + thickness * Math.abs(sin)
  const height = length * Math.abs(sin) + thickness * Math.abs(cos)
  const centerX = x + (length / 2) * cos
  const centerY = y + (length / 2) * sin

  return {
    id,
    text,
    confidence: 90,
    bounds: { x: centerX - width / 2, y: centerY - height / 2, width, height },
    rotation: { angle, length, thickness },
  }
}

/** Build a document that failed at the OCR stage. */
function failedDocument(id: string): Document {
  return {
    id,
    image: imageSource(id),
    status: 'failed',
    ocrError: { code: 'recognition_failed', message: 'engine exploded' },
  }
}

/** Build a completed job over the given analyzed documents. */
function jobFrom(
  documents: readonly Document[],
  preprocessingEnabled?: boolean,
  layoutMode?: ProcessingJob['layoutMode'],
): ProcessingJob {
  const job: ProcessingJob = {
    id: 'job-1',
    status: 'completed',
    documents,
    results: documents.map((document) => ({
      documentId: document.id,
      status: document.status === 'failed' ? 'failed' : 'completed',
      extractionResult: document.extractionResult,
      extractionSnapshot: document.extractionSnapshot,
      errorMessage: document.ocrError?.message,
    })),
  }

  return {
    ...job,
    ...(preprocessingEnabled === undefined ? {} : { preprocessingEnabled }),
    ...(layoutMode === undefined ? {} : { layoutMode }),
  }
}

/** A service pinned to a stable version and processing date. */
function pinnedService(): DiagnosticsService {
  return new DiagnosticsService({
    applicationVersion: '9.9.9',
    applicationCommit: 'abc1234',
    now: () => new Date('2024-05-06T07:08:09.000Z'),
  })
}

describe('DiagnosticsService', () => {
  it('stamps the report with the injected version and processing date', () => {
    const report = pinnedService().buildReport(jobFrom([]))

    expect(report.applicationVersion).toBe('9.9.9')
    expect(report.processingDate).toBe('2024-05-06T07:08:09.000Z')
  })

  it('stamps the report with the injected commit', () => {
    const report = pinnedService().buildReport(jobFrom([]))

    expect(report.applicationCommit).toBe('abc1234')
    expect(pinnedService().toTextFromJob(jobFrom([]))).toContain('Commit: abc1234')
  })

  it('describes the preprocessing steps and the deskew outcome of a document', () => {
    const ocrDocument: OCRDocument = {
      ...completeDischargeOCRDocument(),
      preprocessing: {
        applied: true,
        steps: ['grayscale', 'deskew 1.25°', 'upscale x2', 'binarization otsu'],
        scale: 2,
        sourceRaster: { width: 2000, height: 1000 },
        analysisRaster: { width: 2000, height: 1000 },
        outputRaster: { width: 4000, height: 2000 },
        deskew: {
          applied: true,
          angleDeg: 1.25,
          model: {
            intercept: 0.01,
            slope: 0.0002,
            kind: 'linear',
            knots: [
              { y: 0, skew: 0.01 },
              { y: 1000, skew: 0.21 },
            ],
          },
          sharpnessGain: 0.8,
          threshold: 0.5,
          modelKind: 'linear',
          traceCount: 5,
          inlierCount: 4,
          candidates: [
            {
              kind: 'linear',
              maxAngleDeg: 1.25,
              sharpnessGain: 0.8,
              best: true,
              selected: true,
              bandGains: [1.2, 0.8, 0.5],
              reason: null,
            },
            {
              kind: 'piecewise',
              maxAngleDeg: 1.4,
              sharpnessGain: 0.6,
              best: false,
              selected: false,
              bandGains: [0.9, 0.6, 0.3],
              reason: 'lower sharpness gain than the selected model',
            },
          ],
          reason: null,
          metricVersion: 2,
          rowRange: { from: 40, to: 960 },
          scoreRange: { fromInclusive: 40, toExclusive: 960 },
          margin: 40,
          windowWidth: 100,
          outsideRasterFraction: 0.03,
          bandGains: [1.2, 0.8, 0.5],
        },
      },
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])

    const entry = pinnedService().buildReport(job).documents[0]
    expect(entry?.preprocessing?.applied).toBe(true)
    expect(entry?.preprocessing?.deskew?.applied).toBe(true)
    expect(entry?.preprocessing?.deskew?.angleDeg).toBe(1.25)

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('[1] PREPROCESSING')
    expect(text).toContain('Steps: grayscale, deskew 1.25°, upscale x2, binarization otsu')
    expect(text).toContain('Source raster (decoded input): 2000 x 1000')
    expect(text).toContain('Analysis raster (deskew): 2000 x 1000')
    expect(text).toContain('Output raster (OCR input): 4000 x 2000')
    expect(text).toContain('Deskew:')
    expect(text).toContain('  Applied: true')
    expect(text).toContain('  Angle: 1.25°')
    expect(text).toContain('  Sharpness gain: 0.800 (threshold 0.5, metric v2)')
    expect(text).toContain('  Model: intercept=0.010000, slope=0.000200 (linear model)')
    expect(text).toContain('  Model kind: linear')
    expect(text).toContain('  Knots: {y=0, skew=0.010000}, {y=1000, skew=0.210000}')
    expect(text).toContain('  Window width: 100 (source px)')
    expect(text).toContain('  Traces: 5')
    expect(text).toContain('  Inliers: 4')
    expect(text).toContain('  Row range (traces): 40..960')
    expect(text).toContain('  Score range: [40, 960)')
    expect(text).toContain('  Margin: 40 (source px)')
    expect(text).toContain('  Outside raster: 3.00%')
    expect(text).toContain(
      '  Band gains (decision candidate, top/middle/bottom): 1.200, 0.800, 0.500',
    )
    expect(text).toContain('  Reason: —')
    expect(text).toContain(
      '    linear: maxAngle=1.25° gain=0.800 best=true selected=true bandGains=1.200, 0.800, 0.500 reason=—',
    )
    expect(text).toContain(
      '    piecewise: maxAngle=1.40° gain=0.600 best=false selected=false bandGains=0.900, 0.600, 0.300 reason=lower sharpness gain than the selected model',
    )
  })

  it('reports a deskew that was rejected for an already straight page', () => {
    const ocrDocument: OCRDocument = {
      ...completeDischargeOCRDocument(),
      preprocessing: {
        applied: true,
        steps: ['grayscale', 'binarization otsu'],
        scale: 1,
        sourceRaster: { width: 2000, height: 1000 },
        analysisRaster: { width: 2000, height: 1000 },
        outputRaster: { width: 2000, height: 1000 },
        deskew: {
          applied: false,
          angleDeg: 0,
          model: {
            intercept: 0.001,
            slope: 0,
            kind: 'linear',
            knots: [
              { y: 0, skew: 0.001 },
              { y: 1000, skew: 0.001 },
            ],
          },
          sharpnessGain: 0.1,
          threshold: 0.5,
          modelKind: 'linear',
          traceCount: 3,
          inlierCount: 3,
          candidates: [
            {
              kind: 'linear',
              maxAngleDeg: 0.1,
              sharpnessGain: 0.1,
              best: true,
              selected: false,
              bandGains: [0.1, 0.05, 0.02],
              reason: 'best model did not raise the row-projection sharpness above the threshold',
            },
          ],
          reason: 'best model did not raise the row-projection sharpness above the threshold',
          metricVersion: 2,
          rowRange: { from: 20, to: 980 },
          scoreRange: { fromInclusive: 20, toExclusive: 980 },
          margin: 20,
          windowWidth: 100,
          outsideRasterFraction: null,
          bandGains: [0.1, 0.05, 0.02],
        },
      },
    }

    const text = pinnedService().toTextFromJob(jobFrom([analyzedDocument('doc', ocrDocument)]))

    expect(text).toContain('  Applied: false')
    expect(text).toContain('  Angle: 0.00°')
    expect(text).toContain('  Sharpness gain: 0.100 (threshold 0.5, metric v2)')
    expect(text).toContain(
      '  Reason: best model did not raise the row-projection sharpness above the threshold',
    )
    expect(text).toContain('  Outside raster: —')
    // The decision candidate (the best measured one) is reported even though nothing was applied,
    // so a potential band degradation is visible.
    expect(text).toContain(
      '  Band gains (decision candidate, top/middle/bottom): 0.100, 0.050, 0.020',
    )
    expect(text).toContain(
      '    linear: maxAngle=0.10° gain=0.100 best=true selected=false bandGains=0.100, 0.050, 0.020 reason=best model did not raise the row-projection sharpness above the threshold',
    )
  })

  it('reports that preprocessing is unavailable when the OCR result carries none', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const entry = pinnedService().buildReport(job).documents[0]
    expect(entry?.preprocessing).toBeNull()

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('[1] PREPROCESSING')
    expect(text).toContain('Not available')
  })

  it('records an enabled preprocessing mode in the report and its text', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())], true)

    const report = pinnedService().buildReport(job)

    expect(report.preprocessingEnabled).toBe(true)
    expect(pinnedService().toTextFromJob(job)).toContain('Preprocessing: enabled')
  })

  it('records a disabled preprocessing mode in the report and its text', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())], false)

    const report = pinnedService().buildReport(job)

    expect(report.preprocessingEnabled).toBe(false)
    expect(pinnedService().toTextFromJob(job)).toContain('Preprocessing: disabled')
  })

  it('defaults the preprocessing mode to enabled when the job does not carry one', () => {
    const report = pinnedService().buildReport(jobFrom([]))

    expect(report.preprocessingEnabled).toBe(true)
  })

  it('uses the service mode when the job does not carry one', () => {
    const service = new DiagnosticsService({ preprocessingEnabled: false })

    expect(service.buildReport(jobFrom([])).preprocessingEnabled).toBe(false)
    expect(service.toTextFromJob(jobFrom([]))).toContain('Preprocessing: disabled')
  })

  it('prefers the job mode over the service mode', () => {
    const service = new DiagnosticsService({ preprocessingEnabled: false })
    const job = jobFrom([], true)

    expect(service.buildReport(job).preprocessingEnabled).toBe(true)
  })

  it('records the preprocessing mode even when some documents failed', () => {
    const job = jobFrom(
      [analyzedDocument('ok', completeDischargeOCRDocument()), failedDocument('broken')],
      false,
    )

    const report = pinnedService().buildReport(job)

    expect(report.preprocessingEnabled).toBe(false)
    expect(report.documents.map((entry) => entry.status)).toEqual(['completed', 'failed'])
  })

  it('records the preprocessing mode for an empty job', () => {
    const report = pinnedService().buildReport(jobFrom([], false))

    expect(report.preprocessingEnabled).toBe(false)
    expect(report.documents).toEqual([])
  })

  it('describes one entry per document, in processing order', () => {
    const job = jobFrom([
      analyzedDocument('first', completeDischargeOCRDocument()),
      analyzedDocument('second', incompleteDischargeOCRDocument()),
    ])

    const report = pinnedService().buildReport(job)

    expect(report.documents.map((entry) => entry.documentId)).toEqual(['first', 'second'])
    expect(report.documents.map((entry) => entry.fileName)).toEqual(['first.png', 'second.png'])
  })

  it('records the OCR text and every recognized block', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.ocr).not.toBeNull()
    expect(entry?.ocr?.text.length).toBeGreaterThan(0)
    expect(entry?.ocr?.blocks.length).toBeGreaterThan(0)
    expect(entry?.ocr?.blocks[0]?.bounds).toBeDefined()
  })

  it('reports excluded region block IDs while preserving the raw OCR diagnostic', () => {
    const row = (id: string, text: string, x: number, y: number, width: number): TextBlock => ({
      id,
      text,
      confidence: 95,
      bounds: { x, y, width, height: 16 },
    })
    const blocks = [
      row('header', 'Сведения о пациенте:', 220, 130, 200),
      row('a', 'Длинная строка документа', 220, 160, 600),
      row('b', 'Ещё одна строка документа', 220, 190, 600),
      row('history', 'Анамнез заболевания', 220, 220, 200),
      row('c', 'Начало анамнеза', 220, 250, 600),
      row('d', 'Продолжение анамнеза', 220, 280, 600),
      row('e', 'Конец анамнеза', 220, 310, 600),
      ...Array.from({ length: 5 }, (_, i) =>
        row(`side-${i}`, 'Элемент списка', 20, 145 + i * 40, 90),
      ),
    ]
    const ocrDocument: OCRDocument = {
      imageWidth: 1000,
      imageHeight: 900,
      blocks,
      text: blocks.map((b) => b.text).join('\n'),
    }
    const analyzed = analyzedDocument('doc', ocrDocument)
    const job = jobFrom([analyzed], true, 'geometric')
    const entry = pinnedService().buildReport(job).documents[0]
    expect(entry?.ocr?.blocks).toEqual(blocks)
    expect(entry?.layout?.regionSelection?.sidebar).toBe('excluded')
    expect(entry?.layout?.readingOrderText).not.toContain('Элемент списка')
    expect(toExtractionValues(analyzed.extractionResult!).medicalHistory).not.toContain(
      'Элемент списка',
    )
    expect(pinnedService().toTextFromJob(job)).toContain('Excluded block: side-0 (sidebar)')
  })

  it('records the layout lines and paragraphs', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.layout).not.toBeNull()
    expect(entry?.layout?.lines.length).toBeGreaterThan(0)
    expect(entry?.layout?.paragraphs.length).toBeGreaterThan(0)
    expect(entry?.layout?.readingOrderText.length).toBeGreaterThan(0)
  })

  it('defaults the reported layout mode to the native tesseract segmentation', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.layout?.mode).toBe('tesseract')
  })

  it('uses the service layout mode when the job does not carry one', () => {
    const service = new DiagnosticsService({ layoutMode: 'tesseract' })
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    expect(service.buildReport(job).documents[0]?.layout?.mode).toBe('tesseract')
  })

  it('prefers the job layout mode over the service mode', () => {
    const service = new DiagnosticsService({ layoutMode: 'geometric' })
    const job = jobFrom(
      [analyzedDocument('doc', completeDischargeOCRDocument())],
      undefined,
      'tesseract',
    )

    expect(service.buildReport(job).documents[0]?.layout?.mode).toBe('tesseract')
  })

  it('records the selected structure together with the native Tesseract structure', () => {
    const lines = [
      { text: 'Сведения о пациенте', role: 'heading' as const },
      { text: 'Иванов Иван Иванович' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'geometric')

    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.layout?.mode).toBe('geometric')
    expect(entry?.layout?.lines.length).toBeGreaterThan(0)
    expect(entry?.layout?.nativeLines.length).toBeGreaterThan(0)
    expect(entry?.layout?.nativeParagraphs.length).toBeGreaterThan(0)
  })

  it('compares both layout sources on one OCR result without re-recognizing', () => {
    // The flat blocks carry a single visual line, while the native hierarchy
    // splits it into two lines. The report must show both reconstructions of
    // the same, unchanged OCR result.
    const ocrDocument = {
      ...stackFixtureLines([{ text: 'Альфа Бета' }]),
      nativeStructure: nativeStructureFromFixtureLines([{ text: 'Альфа' }, { text: 'Бета' }]),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'geometric')

    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.layout?.lines).toHaveLength(1)
    expect(entry?.layout?.nativeLines.map((line) => line.text)).toEqual(['Альфа', 'Бета'])
    expect(entry?.ocr?.blocks).toBe(ocrDocument.blocks)
  })

  it('leaves the native structure empty when the OCR result carries none', () => {
    const job = jobFrom(
      [analyzedDocument('doc', completeDischargeOCRDocument())],
      undefined,
      'tesseract',
    )

    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.layout?.mode).toBe('tesseract')
    expect(entry?.layout?.nativeLines).toEqual([])
    expect(entry?.layout?.nativeParagraphs).toEqual([])
    expect(entry?.layout?.lines.length).toBeGreaterThan(0)
  })

  it('marks the found and missing sections', () => {
    const job = jobFrom([analyzedDocument('doc', incompleteDischargeOCRDocument())])

    const sections = pinnedService().buildReport(job).documents[0]?.sections ?? []
    const byType = new Map(sections.map((section) => [section.type, section]))

    expect(byType.get('patientInfo')?.found).toBe(true)
    expect(byType.get('medicalHistory')?.found).toBe(true)
    expect(byType.get('diagnosis')?.found).toBe(false)
    expect(sections.map((section) => section.type)).not.toContain('inpatientDays')
  })

  it('reports the best score for a section that was not found', () => {
    const job = jobFrom([analyzedDocument('doc', incompleteDischargeOCRDocument())])

    const sections = pinnedService().buildReport(job).documents[0]?.sections ?? []
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const patientInfo = sections.find((section) => section.type === 'patientInfo')

    expect(diagnosis?.found).toBe(false)
    expect(diagnosis?.matchScore).toBeNull()
    expect(diagnosis?.bestScore).not.toBeNull()
    expect(diagnosis?.bestScore).toBeGreaterThan(0)
    expect(diagnosis?.bestScore).toBeLessThan(0.85)
    expect(patientInfo?.bestScore).toBeNull()
  })

  it('records the canonical caption and score of a found section', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const sections = pinnedService().buildReport(job).documents[0]?.sections ?? []
    const patientInfo = sections.find((section) => section.type === 'patientInfo')

    expect(patientInfo?.matchedCaption).toBe('Сведения о пациенте')
    expect(patientInfo?.matchScore).toBeGreaterThan(0.85)
  })

  it('records the extraction of all four target fields', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []
    const byKey = new Map(fields.map((field) => [field.key, field]))

    expect([...byKey.keys()]).toEqual([
      'fullName',
      'inpatientDays',
      'medicalHistory',
      'atrialFibrillationType',
    ])
    expect(byKey.get('fullName')?.value).toBe('Иванов Иван Иванович')
    expect(byKey.get('inpatientDays')?.value).toBe('45')
    expect(byKey.get('medicalHistory')?.value).toContain('Пациент болеет')
    expect(byKey.get('atrialFibrillationType')?.value).toContain('фибрилляция предсердий')
  })

  it('records the source fragment and caption used for a field', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []
    const fullName = fields.find((field) => field.key === 'fullName')

    expect(fullName?.sourceSection).toBe('patientInfo')
    expect(fullName?.matchedCaption).toBe('Фамилия, имя, отчество')
    expect(fullName?.sourceText).toContain('Иванов Иван Иванович')
    expect(fullName?.matchScore).toBeGreaterThan(0.85)
    expect(fullName?.missingReason).toBeNull()
  })

  it('keeps every reported field in sync with the extraction result', () => {
    const fixtures = [
      completeDischargeOCRDocument(),
      noisyDischargeOCRDocument(),
      incompleteDischargeOCRDocument(),
      structurelessOCRDocument(),
    ]

    for (const ocrDocument of fixtures) {
      const document = analyzedDocument('doc', ocrDocument)
      const fields = pinnedService().buildReport(jobFrom([document])).documents[0]?.fields ?? []
      const byKey = new Map(fields.map((field) => [field.key, field.value]))
      const extraction = toExtractionValues(document.extractionResult!)

      expect(byKey.get('fullName')).toBe(extraction.fullName)
      expect(byKey.get('medicalHistory')).toBe(extraction.medicalHistory)
      expect(byKey.get('atrialFibrillationType')).toBe(extraction.atrialFibrillationType)
      expect(byKey.get('inpatientDays')).toBe(
        extraction.inpatientDays === null ? null : String(extraction.inpatientDays),
      )
    }
  })

  it('reports a value the pipeline extracted through the relaxed caption path', () => {
    // The heading is distorted below the strict threshold, so the value is only
    // extracted because the layout flags the line as a heading candidate.
    const ocrDocument = stackFixtureLines([
      { text: 'Количестыо дыей ы стыциомаре', role: 'heading' },
      { text: '45' },
    ])
    const document = analyzedDocument('doc', ocrDocument)

    expect(toExtractionValues(document.extractionResult!).inpatientDays).toBe(45)

    const fields = pinnedService().buildReport(jobFrom([document])).documents[0]?.fields ?? []
    const inpatientDays = fields.find((field) => field.key === 'inpatientDays')

    expect(inpatientDays?.value).toBe('45')
    expect(inpatientDays?.missingReason).toBeNull()
  })

  it('reports a caption and score for a section found through the relaxed path', () => {
    // The heading is distorted below the strict threshold and is only accepted
    // because the layout flags the line as a heading candidate.
    const ocrDocument = stackFixtureLines([
      { text: 'Анамнез зюжолерания', role: 'heading' },
      { text: 'Пациент болеет.' },
    ])
    const document = analyzedDocument('doc', ocrDocument)

    expect(document.sections?.some((section) => section.type === 'medicalHistory')).toBe(true)

    const sections = pinnedService().buildReport(jobFrom([document])).documents[0]?.sections ?? []
    const medicalHistory = sections.find((section) => section.type === 'medicalHistory')

    expect(medicalHistory?.found).toBe(true)
    expect(medicalHistory?.matchedCaption).toBe('Анамнез заболевания')
    expect(medicalHistory?.matchScore).toBeGreaterThan(0)
  })

  it('explains a missing field with a reason', () => {
    const job = jobFrom([analyzedDocument('doc', structurelessOCRDocument())])

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []
    const byKey = new Map(fields.map((field) => [field.key, field]))

    for (const field of fields) {
      expect(field.value).toBeNull()
      expect(field.missingReason).not.toBeNull()
      expect(field.status).toBe('not_found')
    }

    // The report shows the concrete machine code stored in the result instead
    // of the overloaded general one.
    expect(byKey.get('fullName')?.reasonCode).toBe('section-not-found')
    expect(byKey.get('medicalHistory')?.reasonCode).toBe('section-not-found')
    expect(byKey.get('atrialFibrillationType')?.reasonCode).toBe('section-not-found')
    expect(byKey.get('inpatientDays')?.reasonCode).toBe('caption-not-found')
  })

  it('carries the status, warnings and evidence of the stored result', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []
    const fullName = fields.find((field) => field.key === 'fullName')
    const inpatientDays = fields.find((field) => field.key === 'inpatientDays')

    expect(fullName?.status).toBe('extracted')
    expect(fullName?.reasonCode).toBeNull()
    expect(fullName?.warnings).toEqual([])
    expect(fullName?.evidence.length).toBeGreaterThan(0)
    expect(inpatientDays?.status).toBe('extracted')
    expect(inpatientDays?.evidence.length).toBeGreaterThan(0)
  })

  it('reads the stored result instead of running the extractors again', () => {
    // The stored result deliberately differs from what the document's own
    // sections would produce, so the report can only match it by reading the
    // stored result rather than recomputing the fields.
    const analyzed = analyzedDocument('doc', completeDischargeOCRDocument())
    const document: Document = {
      ...analyzed,
      extractionResult: makeExtractionResult({ fullName: 'Синтетический Тест Тестович' }),
      extractionSnapshot: emptyExtractionSnapshot(),
    }

    const fields = pinnedService().buildReport(jobFrom([document])).documents[0]?.fields ?? []
    const fullName = fields.find((field) => field.key === 'fullName')

    expect(fullName?.value).toBe('Синтетический Тест Тестович')
    expect(fullName?.status).toBe('extracted')
  })

  it('uses the current run result without borrowing a snapshot left on the document', () => {
    const analyzed = analyzedDocument('doc', completeDischargeOCRDocument())
    // The document still carries the successful snapshot of a previous run.
    const document: Document = {
      ...analyzed,
      status: 'failed',
      processingError: 'структурный анализ упал',
      extractionResult: createUpstreamFailureResult('структурный анализ упал'),
      extractionSnapshot: analyzed.extractionSnapshot,
    }
    // The record of the current run is a failure without a snapshot.
    const job: ProcessingJob = {
      id: 'job-1',
      status: 'completed',
      documents: [document],
      results: [
        {
          documentId: document.id,
          status: 'failed',
          errorMessage: 'структурный анализ упал',
          extractionResult: createUpstreamFailureResult('структурный анализ упал'),
        },
      ],
    }

    const entry = pinnedService().buildReport(job).documents[0]
    const fields = entry?.fields ?? []

    expect(entry?.status).toBe('failed')
    expect(fields.every((field) => field.status === 'error')).toBe(true)
    expect(fields.every((field) => field.reasonCode === 'upstream-stage-failure')).toBe(true)
    // No detail of the previous snapshot leaks into the report.
    expect(fields.every((field) => field.sourceText === null)).toBe(true)
    expect(fields.every((field) => field.fullNameCleanup === null)).toBe(true)
    expect(fields.every((field) => field.medicalHistoryCleanup === null)).toBe(true)
    expect(fields.every((field) => field.diagnosis === null)).toBe(true)
  })

  it('uses the consistent document pair when the job carries no result record', () => {
    const document = analyzedDocument('doc', completeDischargeOCRDocument())
    const job: ProcessingJob = {
      id: 'job-1',
      status: 'completed',
      documents: [document],
      results: [],
    }

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []
    const fullName = fields.find((field) => field.key === 'fullName')

    expect(fullName?.status).toBe('extracted')
    expect(fullName?.value).not.toBeNull()
    // The source fragment comes from the snapshot paired with the result.
    expect(fullName?.sourceText).not.toBeNull()
  })

  it('reports extraction as unavailable for a document without a result', () => {
    const document: Document = {
      id: 'plain',
      image: imageSource('plain'),
      status: 'completed',
      ocrDocument: completeDischargeOCRDocument(),
    }
    const job = jobFrom([document])

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []

    for (const field of fields) {
      expect(field.status).toBe('unavailable')
      expect(field.value).toBeNull()
      expect(field.reasonCode).toBeNull()
      expect(field.missingReason).toBeNull()
    }

    expect(pinnedService().toTextFromJob(job)).toContain(
      'Extraction: not performed (no extraction result)',
    )
  })

  it('describes a failed document without an OCR result', () => {
    const job = jobFrom([failedDocument('broken')])

    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.status).toBe('failed')
    expect(entry?.errorMessage).toBe('engine exploded')
    expect(entry?.ocr).toBeNull()
    expect(entry?.layout).toBeNull()
    expect(entry?.fields.every((field) => field.value === null)).toBe(true)
  })

  it('renders the report with a header and all four stages', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const text = pinnedService().toTextFromJob(job)

    expect(text).toContain('OCR DIAGNOSTICS')
    expect(text).toContain('Application version: 9.9.9')
    expect(text).toContain('Commit: abc1234')
    expect(text).toContain('Processing date: 2024-05-06T07:08:09.000Z')
    expect(text).toContain('Preprocessing: enabled')
    expect(text).toContain('FILE: doc.png')
    expect(text).toContain('[1] PREPROCESSING')
    expect(text).toContain('[2] OCR RESULT')
    expect(text).toContain('[3] LAYOUT ANALYSIS')
    expect(text).toContain('[4] DOCUMENT SECTIONS')
    expect(text).toContain('[5] FIELD EXTRACTION')
    expect(text).toContain('Field: ФИО')
    expect(text).toContain('Field: Количество дней в стационаре')
    expect(text).toContain('Field: История болезни')
    expect(text).toContain('Field: Вид фибрилляции предсердий')
  })

  it('renders the rotation of a tilted block and its absence for an axis-aligned one', () => {
    const ocrDocument: OCRDocument = {
      ...completeDischargeOCRDocument(),
      blocks: [
        {
          id: 'block-rotated',
          text: 'I48.2',
          confidence: 90,
          bounds: { x: 10, y: 20, width: 100, height: 40 },
          rotation: { angle: Math.PI / 12, length: 120, thickness: 14 },
        },
        {
          id: 'block-flat',
          text: 'Иванов',
          confidence: 91,
          bounds: { x: 10, y: 80, width: 60, height: 20 },
        },
      ],
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])

    const text = pinnedService().toTextFromJob(job)

    // The AABB is reported next to the true oriented thickness of the crop.
    expect(text).toContain('Bounding box: x=10, y=20, width=100, height=40')
    expect(text).toContain('Rotation: 15.00°, length=120, thickness=14')
    expect(text).toContain('Rotation: отсутствует')
    // The coordinate-space caveat is spelled out in the OCR stage.
    expect(text).toContain('scaleLineToOriginal does not undo')
    expect(text).toContain('deskew), so the coordinates are not the original photo geometry.')
  })

  it('reports the local body replay of a tilted single column', () => {
    const header = (id: string, text: string, y: number) =>
      tiltedBlock(id, text, 620, y, 400, 14, -0.05)
    const body = (id: string, text: string, y: number, length: number) =>
      tiltedBlock(id, text, 20, y, length, 14, -0.05)
    const ocrDocument: OCRDocument = {
      imageWidth: 1000,
      imageHeight: 600,
      text: '',
      blocks: [
        header('h1', 'Служебная строка первая', 100),
        header('h2', 'Служебная строка вторая', 130),
        body('p1', 'Сведения о пациенте', 200, 250),
        body('p2', 'Пациент поступил в отделение в тяжёлом состоянии.', 230, 900),
        body('d1', 'Заключительный диагноз', 290, 260),
        body('d2', 'Основное заболевание требует уточнения по данным.', 320, 850),
        body('m1', 'Анамнез заболевания', 380, 250),
        body('m2', 'Заболел остро несколько дней назад, лечился дома.', 410, 880),
      ],
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])

    const text = pinnedService().toTextFromJob(job)

    expect(text).toContain('Ordering: tilted-flow (local body flow accepted)')
    expect(text).toContain('Ordering scope: body')
    expect(text).toContain('Global rejection: competing column')
    expect(text).toContain('Body replay: accepted=true')
    expect(text).toContain('anchors=3 [p1, d1, m1]')
    expect(text).toContain('prefix=2, body=6')
  })

  it('renders the best score of a missing section', () => {
    const job = jobFrom([analyzedDocument('doc', incompleteDischargeOCRDocument())])

    const text = pinnedService().toTextFromJob(job)

    expect(text).toContain('Section: diagnosis')
    expect(text).toContain('Found: false')
    expect(text).toContain('Best score:')
  })

  it('renders the layout mode and both structures in the layout stage', () => {
    const lines = [
      { text: 'Сведения о пациенте', role: 'heading' as const },
      { text: 'Иванов Иван Иванович' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'tesseract')

    const text = pinnedService().toTextFromJob(job)

    expect(text).toContain('Mode: tesseract')
    expect(text).toContain('Resulting lines (fed to the structure analyzer):')
    expect(text).toContain('Resulting paragraphs (fed to the structure analyzer):')
    expect(text).toContain('Native Tesseract lines:')
    expect(text).toContain('Native Tesseract paragraphs:')
  })

  it('renders an empty native section when the OCR result carries no native structure', () => {
    const job = jobFrom(
      [analyzedDocument('doc', completeDischargeOCRDocument())],
      undefined,
      'geometric',
    )

    const text = pinnedService().toTextFromJob(job)

    expect(text).toContain('Mode: geometric')
    expect(text).toContain('Native Tesseract lines:')
    expect(text).toContain('(нативная структура недоступна)')
  })

  it('groups the report by image and keeps the processing order', () => {
    const job = jobFrom([
      analyzedDocument('first', completeDischargeOCRDocument()),
      analyzedDocument('second', incompleteDischargeOCRDocument()),
    ])

    const text = pinnedService().toTextFromJob(job)

    expect(text.indexOf('FILE: first.png')).toBeLessThan(text.indexOf('FILE: second.png'))
  })

  it('builds a UTF-8 text blob', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const blob = pinnedService().toBlobFromJob(job)

    expect(blob.type).toBe(DIAGNOSTICS_MIME_TYPE)
  })

  it('does not perform network requests while building the report', () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])
    pinnedService().toTextFromJob(job)

    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('reports the requested and effective layout mode with the fallback flag', () => {
    // The OCR result carries no native hierarchy, so the requested native mode
    // transparently falls back to the geometric reconstruction.
    const job = jobFrom(
      [analyzedDocument('doc', completeDischargeOCRDocument())],
      undefined,
      'tesseract',
    )

    const layout = pinnedService().buildReport(job).documents[0]?.layout

    expect(layout?.mode).toBe('tesseract')
    expect(layout?.effectiveMode).toBe('geometric')
    expect(layout?.hasNativeHierarchy).toBe(false)
    expect(layout?.fallback).toBe(true)
    expect(layout?.fallbackReason).not.toBeNull()
    expect(layout?.nativeLineCount).toBe(0)
    expect(layout?.resultingLineCount).toBeGreaterThan(0)
  })

  it('reports the native mode as effective when the hierarchy is available', () => {
    const lines = [
      { text: 'Сведения о пациенте', role: 'heading' as const },
      { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'tesseract')

    const layout = pinnedService().buildReport(job).documents[0]?.layout

    expect(layout?.mode).toBe('tesseract')
    expect(layout?.effectiveMode).toBe('tesseract')
    expect(layout?.hasNativeHierarchy).toBe(true)
    expect(layout?.fallback).toBe(false)
    expect(layout?.fallbackReason).toBeNull()
    expect(layout?.nativeLineCount).toBe(2)
    expect(layout?.resultingLineCount).toBe(2)
  })

  it('never reports a fallback for an explicit geometric mode', () => {
    const lines = [
      { text: 'Сведения о пациенте', role: 'heading' as const },
      { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'geometric')

    const layout = pinnedService().buildReport(job).documents[0]?.layout

    expect(layout?.effectiveMode).toBe('geometric')
    expect(layout?.hasNativeHierarchy).toBe(true)
    expect(layout?.fallback).toBe(false)
    expect(layout?.fallbackReason).toBeNull()
    // The geometric reconstruction is used even though a native hierarchy is
    // present, so no resulting line points at a native line.
    expect(layout?.lineBlocks.every((line) => line.nativeLineId === null)).toBe(true)
    expect(layout?.lineBlocks.length).toBe(layout?.lines.length)
  })

  it('maps every resulting line to its source OCR blocks', () => {
    const ocrDocument = completeDischargeOCRDocument()
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'geometric')

    const layout = pinnedService().buildReport(job).documents[0]?.layout
    const ocrIds = new Set(ocrDocument.blocks.map((block) => block.id))

    expect(layout?.lineBlocks).toHaveLength(layout?.lines.length ?? 0)
    for (const line of layout?.lineBlocks ?? []) {
      expect(line.blockIds.length).toBeGreaterThan(0)
      for (const id of line.blockIds) {
        expect(ocrIds.has(id)).toBe(true)
      }
      expect(line.nativeLineId).toBeNull()
    }
  })

  it('maps every resulting native line to the native line it came from', () => {
    const lines = [
      { text: 'Сведения о пациенте', role: 'heading' as const },
      { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'tesseract')

    const layout = pinnedService().buildReport(job).documents[0]?.layout

    expect(layout?.lineBlocks.map((line) => line.nativeLineId)).toEqual([
      'native-line-0',
      'native-line-1',
    ])
  })

  it('describes the full-name cleanup with the removed tokens and reasons', () => {
    const ocrDocument = stackFixtureLines([
      { text: 'Сведения о пациенте', role: 'heading' },
      { text: 'Фамилия, имя, отчество: Иванова Анна Петровна i' },
    ])
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])

    const field = pinnedService()
      .buildReport(job)
      .documents[0]?.fields.find((candidate) => candidate.key === 'fullName')

    expect(field?.value).toBe('Иванова Анна Петровна')
    expect(field?.fullNameCleanup?.recognizedValue).toBe('Иванова Анна Петровна i')
    expect(field?.fullNameCleanup?.removedTokens).toEqual([
      { token: 'i', reason: 'Удалён посторонний одиночный латинский символ после ФИО' },
    ])
  })

  it('reports an empty cleanup when the full name was kept as recognized', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const field = pinnedService()
      .buildReport(job)
      .documents[0]?.fields.find((candidate) => candidate.key === 'fullName')

    expect(field?.fullNameCleanup?.recognizedValue).toBe('Иванов Иван Иванович')
    expect(field?.fullNameCleanup?.removedTokens).toEqual([])
  })

  it('carries the cleanup detail only on the full-name field', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []

    for (const field of fields) {
      if (field.key === 'fullName') {
        expect(field.fullNameCleanup).not.toBeNull()
      } else {
        expect(field.fullNameCleanup).toBeNull()
      }
    }
  })

  it('describes the diagnosis extraction stage by stage', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const field = pinnedService()
      .buildReport(job)
      .documents[0]?.fields.find((candidate) => candidate.key === 'atrialFibrillationType')

    expect(field?.sourceText).toContain('фибрилляция предсердий')
    expect(field?.value).toContain('фибрилляция предсердий')
    expect(field?.diagnosis?.mergedText).toContain('фибрилляция предсердий')
    expect(field?.diagnosis?.candidates.length).toBeGreaterThan(0)
    expect(field?.diagnosis?.selectedCandidate).not.toBeNull()
    expect(field?.missingReason).toBeNull()
  })

  it('explains a diagnosis without an unambiguous mention', () => {
    const ocrDocument = stackFixtureLines([
      { text: 'Заключительный клинический диагноз', role: 'heading' },
      { text: 'Гипертоническая болезнь' },
    ])
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])

    const field = pinnedService()
      .buildReport(job)
      .documents[0]?.fields.find((candidate) => candidate.key === 'atrialFibrillationType')

    expect(field?.value).toBeNull()
    expect(field?.missingReason).not.toBeNull()
    expect(field?.diagnosis?.selectedCandidate).toBeNull()
    expect(field?.diagnosis?.mergedText).not.toBeNull()
  })

  it('carries the diagnosis detail only on the atrial-fibrillation field', () => {
    const job = jobFrom([analyzedDocument('doc', completeDischargeOCRDocument())])

    const fields = pinnedService().buildReport(job).documents[0]?.fields ?? []

    for (const field of fields) {
      if (field.key === 'atrialFibrillationType') {
        expect(field.diagnosis).not.toBeNull()
      } else {
        expect(field.diagnosis).toBeNull()
      }
    }
  })

  it('warns that a damaged code prefix was not restored without changing the value', () => {
    const lines = [
      { text: 'Заключительный клинический диагноз', role: 'heading' as const },
      { text: '48 2 Пароксизмальная фибрилляция предсердий' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'tesseract')

    const field = pinnedService()
      .buildReport(job)
      .documents[0]?.fields.find((candidate) => candidate.key === 'atrialFibrillationType')

    // The Excel value keeps the recognized wording: the missing letter I is
    // never reconstructed.
    expect(field?.value).toContain('48 2')
    expect(field?.value).not.toContain('I48')
    expect(field?.diagnosis?.codeRestoration).toEqual({ detected: true, normalized: false })

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('Code prefix: detected but not restored')
    expect(text).toContain('the missing leading letter I was not reconstructed')
  })

  it('reports a damaged code prefix that was restored to its canonical form', () => {
    const lines = [
      { text: 'Заключительный клинический диагноз', role: 'heading' as const },
      { text: '148 2 Пароксизмальная фибрилляция предсердий' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'tesseract')

    const field = pinnedService()
      .buildReport(job)
      .documents[0]?.fields.find((candidate) => candidate.key === 'atrialFibrillationType')

    expect(field?.value).toContain('I48.2')
    expect(field?.diagnosis?.codeRestoration).toEqual({ detected: true, normalized: true })

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('Code prefix: canonical I48.x form')
  })

  it('renders the extended layout and field diagnostics', () => {
    const lines = [
      { text: 'Сведения о пациенте', role: 'heading' as const },
      { text: 'Фамилия, имя, отчество: Иванова Анна Петровна i' },
      { text: 'Заключительный клинический диагноз', role: 'heading' as const },
      { text: 'I48.0 Пароксизмальная фибрилляция предсердий' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)], undefined, 'tesseract')

    const text = pinnedService().toTextFromJob(job)

    expect(text).toContain('Effective mode: tesseract')
    expect(text).toContain('Native hierarchy: available')
    expect(text).toContain('Fallback: false')
    expect(text).toContain('Id: block-0')
    expect(text).toContain('Source blocks:')
    expect(text).toContain('Native line: native-line-')
    expect(text).toContain('Full name cleanup:')
    expect(text).toContain('Removed token: i (')
    expect(text).toContain('Diagnosis extraction:')
    expect(text).toContain('Selected candidate (raw wording before normalization):')
    expect(text).toContain('Normalization result:')
    expect(text).toContain('Code prefix: canonical I48.x form')
  })
})

describe('DiagnosticsService prefix retry rendering', () => {
  const retryEvidence: DiagnosisPrefixRetryEvidence = {
    status: 'confirmed',
    reason: null,
    firstAnchorWord: 'Персистирующая',
    secondAnchorWord: 'форма',
    confirmedCode: 'I48 1',
    crops: [
      {
        variant: 'first-word',
        bounds: { x: 100, y: 200, width: 500, height: 30 },
        inputWidth: 800,
        inputHeight: 48,
        text: 'Основное заболевание: I48 1 Персистирующая',
        leadingGlyphConfidence: 0.93,
        recognized: true,
        reason: null,
      },
      {
        variant: 'second-word',
        bounds: { x: 100, y: 200, width: 640, height: 30 },
        inputWidth: 1024,
        inputHeight: 48,
        text: 'Основное заболевание: I48 1 Персистирующая форма',
        leadingGlyphConfidence: 0.91,
        recognized: true,
        reason: null,
      },
    ],
  }

  const body = 'Основное заболевание: 48 1 Персистирующая форма атипичного трепетания предсердий'
  const ocrDocument: OCRDocument = {
    imageWidth: A4_WIDTH_300DPI,
    imageHeight: A4_HEIGHT_300DPI,
    text: `Заключительный клинический диагноз\n${body}`,
    blocks: [
      {
        id: 'block-0',
        text: 'Заключительный клинический диагноз',
        bounds: { x: 100, y: 100, width: 400, height: 30 },
        confidence: 90,
      },
      {
        id: 'block-1',
        text: body,
        bounds: { x: 100, y: 200, width: 1200, height: 30 },
        confidence: 90,
        prefixRetry: retryEvidence,
      },
    ],
  }

  it('restores the code through the layout evidence and renders the retry detail', () => {
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])

    const field = pinnedService()
      .buildReport(job)
      .documents[0]?.fields.find((candidate) => candidate.key === 'atrialFibrillationType')

    expect(field?.value).toBe('I48.1 Персистирующая форма атипичного трепетания предсердий')
    expect(field?.diagnosis?.codeRestoration).toMatchObject({
      detected: true,
      normalized: true,
      origin: 'ocr-prefix-retry',
    })

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('origin=ocr-prefix-retry')
    expect(text).toContain('Crop first-word:')
    expect(text).toContain('Crop second-word:')
    expect(text).toContain('leading-glyph-confidence=0.93')
  })
})

/**
 * Synthetic end-to-end regression coverage of the two OCR metadata paths.
 *
 * Every fixture uses made-up names, phrases and numbers only. The tests drive
 * the real structure and extraction helpers, so the report values and the Excel
 * values come from the same run and cannot drift apart.
 */
describe('DiagnosticsService metadata regression', () => {
  /** Build one OCR block with explicit geometry. */
  function block(id: string, text: string, bounds: TextBounds, confidence = 90): TextBlock {
    return { id, text, bounds, confidence }
  }

  /** Fitted bottom-interface band placed under the clinical text. */
  const BAND = {
    rasterWidth: A4_WIDTH_300DPI,
    rasterHeight: A4_HEIGHT_300DPI,
    xFrom: 0,
    xTo: A4_WIDTH_300DPI,
    intercept: 3300,
    slope: 0,
    sampleCount: 8,
    medianResidual: 1.2,
    maxResidual: 3.4,
    upperMedian: 210,
    lowerMedian: 40,
  }

  /** Diagnosis line whose leading ICD-10 letter was lost by the first pass. */
  const DIAGNOSIS_BODY =
    'Основное заболевание: 48 1 Персистирующая форма атипичного трепетания предсердий'

  /** Bounded prefix-retry evidence confirming the damaged code prefix. */
  const RETRY_EVIDENCE: DiagnosisPrefixRetryEvidence = {
    status: 'confirmed',
    reason: null,
    firstAnchorWord: 'Персистирующая',
    secondAnchorWord: 'форма',
    confirmedCode: 'I48 1',
    crops: [
      {
        variant: 'first-word',
        bounds: { x: 200, y: 600, width: 520, height: 30 },
        inputWidth: 832,
        inputHeight: 48,
        text: 'Основное заболевание: I48 1 Персистирующая',
        leadingGlyphConfidence: 0.94,
        recognized: true,
        reason: null,
      },
      {
        variant: 'second-word',
        bounds: { x: 200, y: 600, width: 680, height: 30 },
        inputWidth: 1088,
        inputHeight: 48,
        text: 'Основное заболевание: I48 1 Персистирующая форма',
        leadingGlyphConfidence: 0.92,
        recognized: true,
        reason: null,
      },
    ],
  }

  /** Common synthetic discharge blocks shared by the metadata fixtures. */
  function dischargeBlocks(): TextBlock[] {
    return [
      block('h-patient', 'Сведения о пациенте', { x: 200, y: 300, width: 600, height: 40 }, 95),
      block('v-name', 'Фамилия, имя, отчество: Смирнова Ольга Петровна', {
        x: 200,
        y: 360,
        width: 900,
        height: 30,
      }),
      block(
        'h-days',
        'Количество дней нахождения в медицинской организации',
        { x: 200, y: 420, width: 1200, height: 40 },
        95,
      ),
      block('v-days', '45', { x: 200, y: 480, width: 60, height: 30 }),
      block(
        'h-diagnosis',
        'Заключительный клинический диагноз',
        { x: 200, y: 540, width: 800, height: 40 },
        95,
      ),
      block('v-diagnosis', 'I48.0 Пароксизмальная фибрилляция предсердий', {
        x: 200,
        y: 600,
        width: 1000,
        height: 30,
      }),
      block('h-history', 'Анамнез заболевания', { x: 200, y: 660, width: 600, height: 40 }, 95),
      block('v-history', 'Пациент болеет в течение 5 лет.', {
        x: 200,
        y: 720,
        width: 800,
        height: 30,
      }),
    ]
  }

  /** Build the OCR text of a block list. */
  function textOf(blocks: readonly TextBlock[]): string {
    return blocks.map((entry) => entry.text).join('\n')
  }

  /** Build a discharge whose medical history carries a clock line on the band. */
  function bandDocument(band = BAND): OCRDocument {
    const blocks = [
      ...dischargeBlocks(),
      block('v-clock', '12:30', { x: 2200, y: 3350, width: 160, height: 30 }, 40),
    ]
    return {
      imageWidth: A4_WIDTH_300DPI,
      imageHeight: A4_HEIGHT_300DPI,
      text: textOf(blocks),
      blocks,
      preprocessing: {
        applied: true,
        steps: ['grayscale'],
        scale: 1,
        sourceRaster: { width: A4_WIDTH_300DPI, height: A4_HEIGHT_300DPI },
        analysisRaster: { width: A4_WIDTH_300DPI, height: A4_HEIGHT_300DPI },
        outputRaster: { width: A4_WIDTH_300DPI, height: A4_HEIGHT_300DPI },
        deskew: null,
        bottomInterfaceBand: { status: 'detected', band, reason: null },
      },
    }
  }

  /** Build a discharge whose diagnosis line carries the damaged code prefix. */
  function retryDocument(withEvidence: boolean): OCRDocument {
    const blocks = dischargeBlocks().map((entry) => {
      if (entry.id !== 'v-diagnosis') {
        return entry
      }

      const diagnosis = block('v-diagnosis', DIAGNOSIS_BODY, {
        x: 200,
        y: 600,
        width: 1400,
        height: 30,
      })
      return withEvidence ? { ...diagnosis, prefixRetry: RETRY_EVIDENCE } : diagnosis
    })

    return {
      imageWidth: A4_WIDTH_300DPI,
      imageHeight: A4_HEIGHT_300DPI,
      text: textOf(blocks),
      blocks,
    }
  }

  /** Field values of a report document, keyed by field. */
  function reportFieldValues(job: ProcessingJob): Record<string, string | null> {
    const entry = pinnedService().buildReport(job).documents[0]
    const values: Record<string, string | null> = {}
    for (const field of entry?.fields ?? []) {
      values[field.key] = field.value
    }
    return values
  }

  it('keeps the report values in sync with the Excel extraction for the band path', () => {
    const document = analyzedDocument('band', bandDocument())
    const job = jobFrom([document])
    const entry = pinnedService().buildReport(job).documents[0]

    expect(entry?.fields.map((field) => field.key)).toEqual([
      'fullName',
      'inpatientDays',
      'medicalHistory',
      'atrialFibrillationType',
    ])

    const values = reportFieldValues(job)
    expect(values.fullName).toBe(toExtractionValues(document.extractionResult!).fullName)
    expect(values.inpatientDays).toBe(
      String(toExtractionValues(document.extractionResult!).inpatientDays),
    )
    expect(values.medicalHistory).toBe(
      toExtractionValues(document.extractionResult!).medicalHistory,
    )
    expect(values.atrialFibrillationType).toBe(
      toExtractionValues(document.extractionResult!).atrialFibrillationType,
    )

    expect(values.medicalHistory).not.toContain('12:30')
    expect(values.fullName).toBe('Смирнова Ольга Петровна')
    expect(values.inpatientDays).toBe('45')

    const cleanup = entry?.fields.find(
      (field) => field.key === 'medicalHistory',
    )?.medicalHistoryCleanup
    expect(cleanup?.removedFragments).toHaveLength(1)
    expect(cleanup?.removedFragments[0]).toMatchObject({
      type: 'clock-line',
      blockIds: ['v-clock'],
      text: '12:30',
    })

    // The raw OCR blocks are reported unchanged: diagnostics never rewrite them.
    expect(entry?.ocr?.blocks).toEqual(document.ocrDocument?.blocks)

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('Bottom interface band:')
    expect(text).toContain('  Status: detected')
    expect(text).toContain('  X range: 0..2480')
    expect(text).toContain('  Samples: 8')
    expect(text).toContain('Medical history cleanup:')
    expect(text).toContain('Removed fragment 1 (clock-line):')
    expect(text).toContain('Block IDs: v-clock')
  })

  it('reports a band candidate that was inspected and rejected with its reason', () => {
    const bandAboveClock = { ...BAND, intercept: 3400 }
    const document = analyzedDocument('rejected', bandDocument(bandAboveClock))
    const job = jobFrom([document])
    const entry = pinnedService().buildReport(job).documents[0]

    const cleanup = entry?.fields.find(
      (field) => field.key === 'medicalHistory',
    )?.medicalHistoryCleanup
    expect(cleanup?.removedFragments).toEqual([])
    expect(cleanup?.rejectedFragments.map((fragment) => fragment.type)).toEqual([
      'clock-line',
      'detached-ui-run',
    ])
    expect(typeof cleanup?.rejectedFragments[0]?.lineOrder).toBe('number')

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('Removed fragments: no changes')
    expect(text).toContain('Rejected candidate (clock-line):')
    expect(text).toContain('Rejected candidate (detached-ui-run):')
  })

  it('keeps the report values in sync with the Excel extraction on retry confirmation', () => {
    const document = analyzedDocument('retry', retryDocument(true))
    const job = jobFrom([document])
    const entry = pinnedService().buildReport(job).documents[0]

    const values = reportFieldValues(job)
    expect(values.atrialFibrillationType).toBe(
      'I48.1 Персистирующая форма атипичного трепетания предсердий',
    )
    expect(values.atrialFibrillationType).toBe(
      toExtractionValues(document.extractionResult!).atrialFibrillationType,
    )

    const field = entry?.fields.find((candidate) => candidate.key === 'atrialFibrillationType')
    expect(field?.diagnosis?.codeRestoration).toMatchObject({
      detected: true,
      normalized: true,
      origin: 'ocr-prefix-retry',
    })

    // The raw blocks, including the attached evidence, are reported unchanged.
    expect(entry?.ocr?.blocks).toEqual(document.ocrDocument?.blocks)

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain(
      'Code prefix status: accepted (restored from bounded prefix re-recognition)',
    )
    expect(text).toContain('Prefix retry (additional bounded inference')
    expect(text).toContain('    Anchors: first=Персистирующая, second=форма')
    expect(text).toContain('      Leading glyph confidence: 0.94')
  })

  it('falls back without the retry evidence and still matches the Excel value', () => {
    const document = analyzedDocument('fallback', retryDocument(false))
    const job = jobFrom([document])
    const entry = pinnedService().buildReport(job).documents[0]

    const values = reportFieldValues(job)
    expect(values.atrialFibrillationType).toBe(
      '48 1 Персистирующая форма атипичного трепетания предсердий',
    )
    expect(values.atrialFibrillationType).toBe(
      toExtractionValues(document.extractionResult!).atrialFibrillationType,
    )

    const field = entry?.fields.find((candidate) => candidate.key === 'atrialFibrillationType')
    expect(field?.diagnosis?.codeRestoration).toMatchObject({ detected: true, normalized: false })
    expect(field?.diagnosis?.codeRestoration?.origin).toBeUndefined()

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain(
      'Code prefix status: rejected (a damaged code prefix could not be restored)',
    )
    expect(text).not.toContain('Prefix retry (additional bounded inference')
  })

  it('is safe when the OCR result carries no band or retry metadata', () => {
    const document = analyzedDocument('plain', {
      ...retryDocument(false),
      // A legacy preprocessing record without the bottom-interface band field.
      preprocessing: {
        applied: false,
        steps: [],
        scale: 1,
        sourceRaster: { width: A4_WIDTH_300DPI, height: A4_HEIGHT_300DPI },
        analysisRaster: { width: A4_WIDTH_300DPI, height: A4_HEIGHT_300DPI },
        outputRaster: { width: A4_WIDTH_300DPI, height: A4_HEIGHT_300DPI },
        deskew: null,
      },
    })
    const job = jobFrom([document])
    const entry = pinnedService().buildReport(job).documents[0]

    const values = reportFieldValues(job)
    expect(Object.keys(values).sort()).toEqual([
      'atrialFibrillationType',
      'fullName',
      'inpatientDays',
      'medicalHistory',
    ])
    expect(values.fullName).toBe(toExtractionValues(document.extractionResult!).fullName)
    expect(values.inpatientDays).toBe(
      String(toExtractionValues(document.extractionResult!).inpatientDays),
    )
    expect(values.medicalHistory).toBe(
      toExtractionValues(document.extractionResult!).medicalHistory,
    )
    expect(values.atrialFibrillationType).toBe(
      toExtractionValues(document.extractionResult!).atrialFibrillationType,
    )

    const cleanup = entry?.fields.find(
      (field) => field.key === 'medicalHistory',
    )?.medicalHistoryCleanup
    expect(cleanup?.removedFragments).toEqual([])

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('Bottom interface band:')
    expect(text).toContain('  Status: unavailable')
    expect(text).toContain('Removed fragments: no changes')
  })
})

describe('source-text geometry diagnostics', () => {
  /** Build a line-like OCR block long enough for the geometry statistic. */
  function lineBlock(id: string, text: string, y: number, thickness: number): TextBlock {
    return {
      id,
      text,
      confidence: 88,
      bounds: { x: 20, y, width: thickness * 20, height: thickness },
      rotation: { angle: 0.05, length: thickness * 20, thickness },
    }
  }

  /** Build a Paddle-like OCR document without a native hierarchy. */
  function paddleDocument(): OCRDocument {
    return {
      imageWidth: 1000,
      imageHeight: 800,
      text: 'строка один\nстрока два',
      blocks: [
        lineBlock('l1', 'Первая распознанная строка текста', 100, 20),
        lineBlock('l2', 'Вторая распознанная строка текста', 140, 14),
      ],
    }
  }

  it('reports separate raw and effective geometry for a line-block engine', () => {
    const job = jobFrom([analyzedDocument('doc', paddleDocument())])

    const geometry = pinnedService().buildReport(job).documents[0]?.sourceTextGeometry

    expect(geometry?.kind).toBe('non-native-line-block-proxy')
    expect(geometry?.unavailableReason).toBeNull()
    expect(geometry?.basis).toBe('source-scale-canonical-px')
    expect(geometry?.sourceImageWidth).toBe(1000)
    expect(geometry?.sourceImageHeight).toBe(800)
    expect(geometry?.raw?.totalBlocks).toBe(2)
    expect(geometry?.raw?.eligibleCount).toBe(2)
    expect(geometry?.effective?.totalBlocks).toBeGreaterThan(0)
    expect(geometry?.effective?.totalBlocks).toBeLessThanOrEqual(2)
  })

  it('renders the geometry section with both views', () => {
    const job = jobFrom([analyzedDocument('doc', paddleDocument())])

    const text = pinnedService().toTextFromJob(job)

    expect(text).toContain('Source text geometry:')
    expect(text).toContain('  Basis: source-scale-canonical-px')
    expect(text).toContain('  Kind: non-native-line-block-proxy')
    expect(text).toContain('  Source image: 1000 x 800 px')
    expect(text).toContain('  Raw:')
    expect(text).toContain('  Effective:')
  })

  it('marks the line-block metric unavailable for native word blocks', () => {
    const lines = [
      { text: 'Сведения о пациенте', role: 'heading' as const },
      { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
    ]
    const ocrDocument = {
      ...stackFixtureLines(lines),
      nativeStructure: nativeStructureFromFixtureLines(lines),
    }
    const job = jobFrom([analyzedDocument('doc', ocrDocument)])

    const geometry = pinnedService().buildReport(job).documents[0]?.sourceTextGeometry

    expect(geometry?.kind).toBe('unavailable')
    expect(geometry?.unavailableReason).toBe('native word segmentation')
    expect(geometry?.raw).toBeNull()
    expect(geometry?.effective).toBeNull()

    const text = pinnedService().toTextFromJob(job)
    expect(text).toContain('  Kind: unavailable')
    expect(text).toContain('  Reason: native word segmentation')
    expect(text).toContain('  Raw: unavailable')
    expect(text).toContain('  Effective: unavailable')
  })

  it('omits the geometry for a document without an OCR result', () => {
    const job = jobFrom([failedDocument('doc')])

    const document = pinnedService().buildReport(job).documents[0]

    expect(document?.sourceTextGeometry).toBeUndefined()
    // The OCR stage reports the missing recognition instead of a geometry row.
    expect(pinnedService().toTextFromJob(job)).not.toContain('Source text geometry:')
  })
})
