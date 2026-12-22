import { describe, expect, it } from 'vitest'

import type { BatchOCROrchestrator } from '@/application/ports/OCROrchestrator.ts'
import {
  analyzeDocumentSections,
  BatchProcessingService,
  type BatchProcessingProgress,
  extractDocumentFields,
} from '@/application/services/BatchProcessingService.ts'
import { analyzeDocumentStructure } from '@/application/services/DocumentStructureAnalyzer.ts'
import { analyzeTextLayout } from '@/application/services/TextLayoutAnalyzer.ts'
import type { Document } from '@/domain/document/Document.ts'
import { DOCUMENT_SECTION_TYPES, type DocumentSection } from '@/domain/document/DocumentSection.ts'
import { toExtractionValues } from '@/domain/extraction/index.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  completeDischargeOCRDocument,
  incompleteDischargeOCRDocument,
  nativeStructureFromFixtureLines,
  noisyDischargeOCRDocument,
  stackFixtureLines,
  structurelessOCRDocument,
  type FixtureLineSpec,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * Integration coverage for the stage 3 batch-processing and structure-analysis
 * flow.
 *
 * Nothing on the structural path is faked here: a realistic {@link OCRDocument}
 * fixture is fed through the real {@link analyzeTextLayout} and the real
 * {@link analyzeDocumentStructure}, and the whole batch is driven by the real
 * {@link BatchProcessingService}. Only the OCR engine is replaced, because
 * running Tesseract.js in CI is neither deterministic nor available; the
 * replacement hands the already-recognized fixtures to the service, so the
 * checks exercise the aggregation from the OCR output to the per-document
 * sections.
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
 * It records the batches it receives and counts the `terminate` calls, so the
 * tests can assert that the service feeds documents one at a time and always
 * releases the engine.
 */
class FixtureOrchestrator implements BatchOCROrchestrator {
  /** Batches passed to {@link FixtureOrchestrator.processDocuments}, in order. */
  readonly calls: (readonly Document[])[] = []

  /** Number of times {@link FixtureOrchestrator.terminate} was called. */
  terminateCalls = 0

  /** Recognition applied to every document of a batch. */
  private readonly recognize: (document: Document) => Document

  constructor(recognize: (document: Document) => Document) {
    this.recognize = recognize
  }

  processDocuments = (documents: readonly Document[]): Promise<readonly Document[]> => {
    this.calls.push(documents)
    return Promise.resolve(documents.map((document) => this.recognize(document)))
  }

  terminate = (): Promise<void> => {
    this.terminateCalls += 1
    return Promise.resolve()
  }
}

/** The section texts keyed by section type. */
function textByType(sections: readonly DocumentSection[]): Record<string, string> {
  const result: Record<string, string> = {}
  for (const section of sections) {
    result[section.type] = section.text
  }
  return result
}

describe('structure analysis integration (OCRDocument → layout → structure)', () => {
  it('reconstructs the layout and finds every structural section of a realistic document', () => {
    const ocrDocument = completeDischargeOCRDocument()
    const layout = analyzeTextLayout({ blocks: ocrDocument.blocks })
    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])
    expect(sections.map((section) => section.type)).not.toContain('inpatientDays')

    expect(textByType(sections)).toEqual({
      patientInfo:
        'Фамилия, имя, отчество: Иванов Иван Иванович\nДата рождения: 01.01.1980\nПол: мужской\nКоличество дней нахождения в медицинской\nорганизации\n45',
      diagnosis: 'I48.0 Пароксизмальная фибрилляция предсердий',
      medicalHistory: 'Пациент болеет в течение 5 лет.\nУхудшение состояния в последние 2 недели.',
    })
  })

  it('keeps the wrapped inpatient-days signature inside the patient information section', () => {
    const sections = analyzeDocumentSections(
      withOCR(makeDocument('complete'), completeDischargeOCRDocument()),
    )
    const patientInfo = sections.find((section) => section.type === 'patientInfo')

    // The signature «Количество дней нахождения в медицинской организации»
    // introduces a field, not a section, so it stays in the patient-info body.
    expect(sections.map((section) => section.type)).not.toContain('inpatientDays')
    expect(patientInfo?.text).toContain('Количество дней нахождения в медицинской')
    expect(patientInfo?.text).toContain('45')
  })

  it('keeps every section bound inside the source image', () => {
    const ocrDocument = completeDischargeOCRDocument()
    const sections = analyzeDocumentSections(withOCR(makeDocument('complete'), ocrDocument))

    for (const section of sections) {
      expect(section.bounds.x).toBeGreaterThanOrEqual(0)
      expect(section.bounds.y).toBeGreaterThanOrEqual(0)
      expect(section.bounds.width).toBeGreaterThan(0)
      expect(section.bounds.height).toBeGreaterThan(0)
      expect(section.bounds.x + section.bounds.width).toBeLessThanOrEqual(ocrDocument.imageWidth)
      expect(section.bounds.y + section.bounds.height).toBeLessThanOrEqual(ocrDocument.imageHeight)
    }
  })

  it('returns the sections in the fixed known sequence regardless of reading order', () => {
    const ocrDocument = stackFixtureLines([
      { text: 'Анамнез заболевания', role: 'heading' },
      { text: 'Пациент болеет в течение 5 лет.' },
      { text: 'Заключительный клинический диагноз', role: 'heading' },
      { text: 'I48.0 Пароксизмальная фибрилляция предсердий' },
      { text: 'Сведения о пациенте', role: 'heading' },
      { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
    ])
    const sections = analyzeDocumentSections(withOCR(makeDocument('shuffled'), ocrDocument))

    // The document lists the sections in reverse reading order, but the result
    // follows the fixed known sequence rather than the vertical position.
    expect(sections.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
      'medicalHistory',
    ])
    const ys = sections.map((section) => section.bounds.y)
    expect(ys).not.toEqual([...ys].sort((left, right) => left - right))
  })

  it('is deterministic across repeated analyses of the same fixture', () => {
    const document = withOCR(makeDocument('complete'), completeDischargeOCRDocument())
    const blocksBefore = JSON.stringify(document.ocrDocument?.blocks)

    // `analyzeDocumentSections` does not cache its result on the document, so
    // both calls run the whole layout and structure analysis again.
    const first = analyzeDocumentSections(document)
    const second = analyzeDocumentSections(document)

    expect(JSON.stringify(first)).toEqual(JSON.stringify(second))
    // The analysis must not mutate the recognized document it reads.
    expect(JSON.stringify(document.ocrDocument?.blocks)).toEqual(blocksBefore)
  })

  it('tolerates typical OCR noise end to end', () => {
    const sections = analyzeDocumentSections(
      withOCR(makeDocument('noisy'), noisyDischargeOCRDocument()),
    )

    expect(sections.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])
    expect(textByType(sections)).toEqual({
      patientInfo:
        'Фамилия, имя, отчество: Иванов Иван Иванович\nДата рождения: 01.01.1980\nКоличество дней нахождення в медицинской\nорганизации\n45',
      diagnosis: 'I48.0 Пароксизмальная фибрилляция предсердий',
      medicalHistory: 'Пациент болеет в течение 5 лет.',
    })
  })

  it('recovers the same sections and fields with and without OCR preprocessing noise', () => {
    // The preprocessing mode only changes the recognized text; the structural
    // analysis must recover the same three sections and the same field values
    // from both a clean and a noisy recognition of the same page.
    const cleanDocument = withOCR(makeDocument('on'), completeDischargeOCRDocument())
    const noisyDocument = withOCR(makeDocument('off'), noisyDischargeOCRDocument())

    const cleanSections = analyzeDocumentSections(cleanDocument)
    const noisySections = analyzeDocumentSections(noisyDocument)

    expect(cleanSections.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
      'medicalHistory',
    ])
    expect(noisySections.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
      'medicalHistory',
    ])

    const cleanFields = extractDocumentFields(cleanDocument, cleanSections).result
    const noisyFields = extractDocumentFields(noisyDocument, noisySections).result
    const cleanValues = toExtractionValues(cleanFields)
    const noisyValues = toExtractionValues(noisyFields)

    expect(noisyValues.fullName).toBe(cleanValues.fullName)
    expect(noisyValues.inpatientDays).toBe(cleanValues.inpatientDays)
    expect(noisyValues.atrialFibrillationType).toBe(cleanValues.atrialFibrillationType)
    expect(noisyValues.medicalHistory).not.toBeNull()
  })

  it('aggregates the whole pipeline through the batch service', async () => {
    const fixtures = new Map<string, OCRDocument>([
      ['a', completeDischargeOCRDocument()],
      ['b', noisyDischargeOCRDocument()],
    ])
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, fixtures.get(document.id) ?? completeDischargeOCRDocument()),
    )
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const job = await service.process([makeDocument('a'), makeDocument('b')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'completed'])
    expect(job.documents.map((document) => document.sections?.length)).toEqual([3, 3])
    expect(job.documents.every((document) => document.status === 'completed')).toBe(true)
    expect(orchestrator.terminateCalls).toBe(1)
  })
})

describe('structure analysis negative cases', () => {
  it('omits the missing sections instead of substituting neighbours', () => {
    const document = withOCR(makeDocument('partial'), incompleteDischargeOCRDocument())
    const sections = analyzeDocumentSections(document)

    expect(sections.map((section) => section.type)).toEqual(['patientInfo', 'medicalHistory'])
    expect(sections.map((section) => section.type)).not.toContain('inpatientDays')
    expect(sections.map((section) => section.type)).not.toContain('diagnosis')
  })

  it('yields no sections for a document without known headings', () => {
    const document = withOCR(makeDocument('plain'), structurelessOCRDocument())

    expect(analyzeDocumentSections(document)).toEqual([])
  })

  it('yields no sections when the recognition produced no text', () => {
    const document = withOCR(makeDocument('empty'), emptyOCRDocument())

    expect(analyzeDocumentSections(document)).toEqual([])
  })

  it('yields no sections for a document that was never recognized', () => {
    expect(analyzeDocumentSections(makeDocument('uploaded'))).toEqual([])
  })

  it('records an OCR failure and keeps the rest of the batch running', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      document.id === 'b' ? ocrFailed(document) : withOCR(document, completeDischargeOCRDocument()),
    )
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'failed', 'completed'])
    expect(job.results[1]?.errorMessage).toBe('Не удалось распознать текст на этом изображении.')
    expect(job.documents[1]?.status).toBe('failed')
    expect(job.documents[2]?.sections?.map((section) => section.type)).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
  })

  it('records a structural-analysis failure and continues the batch', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, completeDischargeOCRDocument()),
    )
    const service = new BatchProcessingService({
      orchestrator,
      analyzeStructure: (document) => {
        if (document.id === 'b') {
          throw new Error('layout failed')
        }
        return analyzeDocumentSections(document)
      },
    })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'failed', 'completed'])
    expect(job.results[1]?.errorMessage).toBe('layout failed')
    expect(job.documents[1]?.processingError).toBe('layout failed')
    expect(job.documents[2]?.sections?.length).toBe(3)
  })
})

describe('batch-processing boundary cases', () => {
  it('returns a completed empty job for an empty batch without touching the engine', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, completeDischargeOCRDocument()),
    )
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })
    const progress: BatchProcessingProgress[] = []

    const job = await service.process([], { onProgress: (event) => progress.push(event) })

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
    expect(progress).toEqual([
      {
        phase: 'completed',
        progress: 1,
        completedCount: 0,
        totalCount: 0,
        succeededCount: 0,
        failedCount: 0,
        currentDocumentId: null,
      },
    ])
  })

  it('processes a batch with a single document', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, completeDischargeOCRDocument()),
    )
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('only')])

    expect(job.status).toBe('completed')
    expect(job.results).toHaveLength(1)
    expect(job.results[0]?.documentId).toBe('only')
    expect(job.results[0]?.status).toBe('completed')
    expect(toExtractionValues(job.results[0]!.extractionResult!)).toEqual({
      fullName: 'Иванов Иван Иванович',
      medicalHistory: 'Пациент болеет в течение 5 лет. Ухудшение состояния в последние 2 недели.',
      inpatientDays: 45,
      atrialFibrillationType: 'I48.0 Пароксизмальная фибрилляция предсердий',
    })
    expect(job.documents[0]?.sections).toHaveLength(3)
  })

  it('processes a large batch with exactly one result per document', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, completeDischargeOCRDocument()),
    )
    const service = new BatchProcessingService({ orchestrator })
    const documents = Array.from({ length: 25 }, (_, index) => makeDocument(`doc-${index}`))

    const job = await service.process(documents)

    expect(job.status).toBe('completed')
    expect(job.results).toHaveLength(25)
    expect(new Set(job.results.map((result) => result.documentId)).size).toBe(25)
    expect(job.results.every((result) => result.status === 'completed')).toBe(true)
    expect(orchestrator.calls).toHaveLength(25)
    expect(orchestrator.calls.every((batch) => batch.length === 1)).toBe(true)
    expect(orchestrator.terminateCalls).toBe(1)
  })

  it('does not interrupt the batch when the first and last documents fail', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      document.id === 'b' ? withOCR(document, completeDischargeOCRDocument()) : ocrFailed(document),
    )
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['failed', 'completed', 'failed'])
    expect(job.documents[1]?.sections).toHaveLength(3)
  })
})

describe('stage 3 acceptance scenario', () => {
  it('processes a mixed batch fully, defines the structure and survives an error', async () => {
    const orchestrator = new FixtureOrchestrator((document) => {
      switch (document.id) {
        case 'complete':
          return withOCR(document, completeDischargeOCRDocument())
        case 'broken':
          return ocrFailed(document)
        case 'noisy':
          return withOCR(document, noisyDischargeOCRDocument())
        case 'empty':
          return withOCR(document, emptyOCRDocument())
        case 'partial':
          return withOCR(document, incompleteDischargeOCRDocument())
        default:
          return document
      }
    })
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'acceptance' })
    const progress: BatchProcessingProgress[] = []
    const documents = ['complete', 'broken', 'noisy', 'empty', 'partial'].map(makeDocument)

    const job = await service.process(documents, { onProgress: (event) => progress.push(event) })

    expect(job.status).toBe('completed')
    expect(job.documents).toHaveLength(5)
    expect(job.results).toHaveLength(5)
    expect(job.results.map((result) => result.status)).toEqual([
      'completed',
      'failed',
      'completed',
      'completed',
      'completed',
    ])

    const byId = new Map(job.documents.map((document) => [document.id, document]))
    expect(byId.get('complete')?.sections?.map((section) => section.type)).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
    expect(byId.get('noisy')?.sections?.map((section) => section.type)).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
    expect(byId.get('partial')?.sections?.map((section) => section.type)).toEqual([
      'patientInfo',
      'medicalHistory',
    ])
    expect(byId.get('empty')?.sections).toEqual([])
    expect(byId.get('broken')?.status).toBe('failed')

    expect(toExtractionValues(byId.get('complete')!.extractionResult!)).toEqual({
      fullName: 'Иванов Иван Иванович',
      medicalHistory: 'Пациент болеет в течение 5 лет. Ухудшение состояния в последние 2 недели.',
      inpatientDays: 45,
      atrialFibrillationType: 'I48.0 Пароксизмальная фибрилляция предсердий',
    })
    expect(toExtractionValues(byId.get('partial')!.extractionResult!)).toEqual({
      fullName: 'Петров Пётр Петрович',
      medicalHistory: 'Пациент болеет в течение 10 дней.',
      inpatientDays: null,
      atrialFibrillationType: null,
    })
    expect(toExtractionValues(byId.get('empty')!.extractionResult!)).toEqual({
      fullName: null,
      medicalHistory: null,
      inpatientDays: null,
      atrialFibrillationType: null,
    })

    expect(job.results.slice(2).every((result) => result.status === 'completed')).toBe(true)
    expect(orchestrator.terminateCalls).toBe(1)
    expect(progress.at(-1)).toEqual({
      phase: 'completed',
      progress: 1,
      completedCount: 5,
      totalCount: 5,
      succeededCount: 4,
      failedCount: 1,
      currentDocumentId: null,
    })
  })
})

/** Canonical lines of the complete discharge, used to build both layout views. */
const DISCHARGE_LINES: readonly FixtureLineSpec[] = [
  { text: 'Сведения о пациенте', role: 'heading' },
  { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
  { text: 'Дата рождения: 01.01.1980' },
  { text: 'Пол: мужской' },
  { text: 'Количество дней нахождения в медицинской', role: 'heading' },
  { text: 'организации', role: 'heading', gapBefore: 6 },
  { text: '45' },
  { text: 'Заключительный клинический диагноз', role: 'heading' },
  { text: 'I48.0 Пароксизмальная фибрилляция предсердий' },
  { text: 'Анамнез заболевания', role: 'heading' },
  { text: 'Пациент болеет в течение 5 лет.' },
  { text: 'Ухудшение состояния в последние 2 недели.' },
]

/**
 * Build an OCR document whose flat blocks and native hierarchy may differ.
 *
 * The flat blocks are always laid out from {@link DISCHARGE_LINES}, so the
 * geometric reconstruction is stable, while the native Tesseract hierarchy is
 * laid out from the given lines. This lets a test model an engine segmentation
 * that differs from the geometric one while keeping the coordinates aligned.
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

describe('layout mode integration (geometric vs native Tesseract)', () => {
  it('returns the same sections and fields in both modes for a matching native hierarchy', () => {
    const document = withOCR(makeDocument('complete'), dischargeOCRDocument(DISCHARGE_LINES))

    const geometric = analyzeDocumentSections(document, 'geometric')
    const tesseract = analyzeDocumentSections(document, 'tesseract')

    expect(geometric.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])
    expect(tesseract.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])
    expect(extractDocumentFields(document, tesseract, 'tesseract')).toEqual(
      extractDocumentFields(document, geometric, 'geometric'),
    )
  })

  it('falls back to the geometric reconstruction when the native hierarchy is absent', () => {
    const document = withOCR(makeDocument('complete'), completeDischargeOCRDocument())

    expect(analyzeDocumentSections(document, 'tesseract').map((section) => section.type)).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
  })

  it('yields no sections for a document without OCR in the native mode', () => {
    expect(analyzeDocumentSections(makeDocument('uploaded'), 'tesseract')).toEqual([])
  })

  it('re-analyzes already recognized documents in the chosen mode without running OCR', async () => {
    const nativeWithoutHistory: readonly FixtureLineSpec[] = DISCHARGE_LINES.map((line) =>
      line.text === 'Анамнез заболевания' ? { text: 'Примечание', role: 'heading' } : line,
    )
    const recognizedDocument = withOCR(
      makeDocument('a'),
      dischargeOCRDocument(nativeWithoutHistory),
    )
    const orchestrator = new FixtureOrchestrator((document) => document)
    const service = new BatchProcessingService({ orchestrator })

    // The document already carries an OCR result, so the service must not ask
    // the orchestrator to recognize it again.
    const nativeJob = await service.process([recognizedDocument], { layoutMode: 'tesseract' })
    expect(orchestrator.calls).toEqual([])
    expect(nativeJob.documents[0]?.sections?.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
    ])

    // Re-running the same documents with the geometric mode re-analyzes them
    // with the other source, still without a new recognition.
    const geometricJob = await service.process(nativeJob.documents, { layoutMode: 'geometric' })
    expect(orchestrator.calls).toEqual([])
    expect(geometricJob.documents[0]?.sections?.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
      'medicalHistory',
    ])
  })

  it('keeps recording failures when a layout mode is selected', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      document.id === 'b' ? ocrFailed(document) : withOCR(document, completeDischargeOCRDocument()),
    )
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')], {
      layoutMode: 'tesseract',
    })

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'failed', 'completed'])
    expect(job.documents[2]?.sections?.map((section) => section.type)).toEqual([
      ...DOCUMENT_SECTION_TYPES,
    ])
  })
})

describe('medical-history extraction end to end (layout → structure → fields)', () => {
  it('preserves the paragraph boundary recovered from the layout geometry', () => {
    const ocrDocument = stackFixtureLines([
      { text: 'Анамнез заболевания', role: 'heading' },
      { text: 'Первое предложение.' },
      { text: 'Второе предложение.', gapBefore: 90 },
    ])
    const document = withOCR(makeDocument('paragraphs'), ocrDocument)
    const sections = analyzeDocumentSections(document)
    const fields = extractDocumentFields(document, sections).result

    expect(toExtractionValues(fields).medicalHistory).toBe(
      'Первое предложение.\nВторое предложение.',
    )
  })

  it('trims a trailing low-confidence noise run end to end', () => {
    const ocrDocument = stackFixtureLines([
      { text: 'Анамнез заболевания', role: 'heading' },
      { text: 'Доставлен в стационар в плановом порядке.' },
      { text: 'fi восстановления', confidence: 20 },
    ])
    const document = withOCR(makeDocument('noise'), ocrDocument)
    const sections = analyzeDocumentSections(document)
    const fields = extractDocumentFields(document, sections).result

    expect(toExtractionValues(fields).medicalHistory).toBe(
      'Доставлен в стационар в плановом порядке.',
    )
  })
})
