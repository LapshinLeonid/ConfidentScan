import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import type { BatchOCROrchestrator } from '@/application/ports/OCROrchestrator.ts'
import { BatchProcessingService } from '@/application/services/BatchProcessingService.ts'
import { ExcelExportService } from '@/application/services/ExcelExportService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'
import { EXCEL_COLUMNS, EXCEL_SHEET_NAME, SheetJSExporter } from '@/infrastructure/excel/index.ts'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  completeDischargeOCRDocument,
  incompleteDischargeOCRDocument,
  noisyDischargeOCRDocument,
  structurelessOCRDocument,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * Integration coverage for the stage 5 batch-to-Excel flow.
 *
 * The whole path is exercised for real: a batch of documents is driven through
 * the real {@link BatchProcessingService} (only the OCR engine is replaced,
 * because Tesseract.js is neither deterministic nor available in CI), and the
 * aggregated {@link ProcessingJob} is handed to the real
 * {@link ExcelExportService}, which serializes it with SheetJS. The generated
 * container is parsed back to check that every document of the batch maps to
 * exactly one worksheet row, in upload order, and that a failed document
 * yields a row with empty cells without breaking the export.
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

/**
 * Fake OCR orchestrator that recognizes documents from prepared fixtures.
 *
 * It applies a caller-provided recognition function to every document of the
 * batch, so the tests control which documents succeed and which fail without
 * loading the real engine.
 */
class FixtureOrchestrator implements BatchOCROrchestrator {
  /** Recognition applied to every document of a batch. */
  private readonly recognize: (document: Document) => Document

  constructor(recognize: (document: Document) => Document) {
    this.recognize = recognize
  }

  processDocuments = (documents: readonly Document[]): Promise<readonly Document[]> => {
    return Promise.resolve(documents.map((document) => this.recognize(document)))
  }

  terminate = (): Promise<void> => Promise.resolve()
}

/** Recognize a document by attaching the given OCR result. */
function withOCR(document: Document, ocrDocument: OCRDocument): Document {
  return { ...document, status: 'completed', ocrDocument }
}

/** Parse a generated container back into a two-dimensional array of cells. */
function readRows(buffer: ArrayBuffer): unknown[][] {
  const workbook = XLSX.read(buffer, { type: 'array' })
  const sheet = workbook.Sheets[EXCEL_SHEET_NAME]
  if (!sheet) {
    throw new Error(`The generated workbook is missing the "${EXCEL_SHEET_NAME}" sheet`)
  }
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true })
}

describe('Excel export integration (batch → aggregated rows → xlsx)', () => {
  it('exports one ordered row per document of a mixed batch', async () => {
    const documents = [makeDocument('first'), makeDocument('second'), makeDocument('third')]

    const orchestrator = new FixtureOrchestrator((document) => {
      if (document.id === 'first') {
        return withOCR(document, completeDischargeOCRDocument())
      }
      if (document.id === 'second') {
        return {
          ...document,
          status: 'failed',
          ocrError: { code: 'recognition_failed', message: 'engine exploded' },
        }
      }
      return withOCR(document, noisyDischargeOCRDocument())
    })

    const job = await new BatchProcessingService({ orchestrator }).process(documents)
    const rows = readRows(new ExcelExportService(new SheetJSExporter()).toArrayBufferFromJob(job))

    // One header row plus exactly one row per document, in upload order.
    expect(rows).toHaveLength(documents.length + 1)
    expect(rows[0]).toEqual([...EXCEL_COLUMNS])

    // The first document is recognized by the real extraction pipeline.
    expect(rows[1]?.[0]).toBe('Иванов Иван Иванович')

    // The failed document still contributes an empty row.
    expect(rows[2]).toEqual(['', '', undefined, ''])

    // The batch is not interrupted: the third document is still exported.
    expect(rows[3]?.[0]).not.toBe(undefined)
  })

  it('keeps the document-to-row correspondence through the whole flow', async () => {
    const documents = [makeDocument('a'), makeDocument('b')]

    const orchestrator = new FixtureOrchestrator((document) => {
      if (document.id === 'a') {
        return withOCR(document, completeDischargeOCRDocument())
      }
      return {
        ...document,
        status: 'failed',
        ocrError: { code: 'recognition_failed', message: 'engine exploded' },
      }
    })

    const job = await new BatchProcessingService({ orchestrator }).process(documents)
    const rows = readRows(new ExcelExportService(new SheetJSExporter()).toArrayBufferFromJob(job))

    expect(job.documents.map((document) => document.id)).toEqual(['a', 'b'])
    expect(job.results.map((result) => result.documentId)).toEqual(['a', 'b'])
    expect(rows).toHaveLength(3)
    expect(rows[1]?.[0]).toBe('Иванов Иван Иванович')
    expect(rows[2]).toEqual(['', '', undefined, ''])
  })

  it('produces only the header for an empty batch', async () => {
    const job = await new BatchProcessingService({
      orchestrator: new FixtureOrchestrator((document) => document),
    }).process([])

    const rows = readRows(new ExcelExportService(new SheetJSExporter()).toArrayBufferFromJob(job))

    expect(rows).toEqual([[...EXCEL_COLUMNS]])
  })

  it('exports an empty row for every document when the whole batch failed', async () => {
    const documents = [makeDocument('a'), makeDocument('b')]

    const orchestrator = new FixtureOrchestrator((document) => ({
      ...document,
      status: 'failed',
      ocrError: { code: 'recognition_failed', message: 'engine exploded' },
    }))

    const job = await new BatchProcessingService({ orchestrator }).process(documents)
    const rows = readRows(new ExcelExportService(new SheetJSExporter()).toArrayBufferFromJob(job))

    expect(rows).toHaveLength(3)
    expect(rows.slice(1)).toEqual([
      ['', '', undefined, ''],
      ['', '', undefined, ''],
    ])
  })
})

/**
 * Stage 5 acceptance scenario.
 *
 * A realistic batch of five images — a complete discharge, a discharge with OCR
 * noise, a document whose recognition failed, a discharge with only two
 * sections and a document without any known section — is driven end to end and
 * must end up as a single `.xlsx` workbook with the four contract columns, one
 * row per uploaded image, in upload order.
 */
describe('stage 5 acceptance scenario (batch of images → single .xlsx)', () => {
  /** Read the number of columns from the worksheet range of a container. */
  function readColumnCount(buffer: ArrayBuffer): number {
    const sheet = XLSX.read(buffer, { type: 'array' }).Sheets[EXCEL_SHEET_NAME]
    if (!sheet?.['!ref']) {
      throw new Error(`The generated workbook is missing the "${EXCEL_SHEET_NAME}" sheet`)
    }
    return XLSX.utils.decode_range(sheet['!ref']).e.c + 1
  }

  it('turns a mixed batch into one four-column workbook, one row per image', async () => {
    const documents = [
      makeDocument('complete'),
      makeDocument('noisy'),
      makeDocument('failed'),
      makeDocument('incomplete'),
      makeDocument('structureless'),
    ]

    const orchestrator = new FixtureOrchestrator((document) => {
      switch (document.id) {
        case 'complete':
          return withOCR(document, completeDischargeOCRDocument())
        case 'noisy':
          return withOCR(document, noisyDischargeOCRDocument())
        case 'incomplete':
          return withOCR(document, incompleteDischargeOCRDocument())
        case 'structureless':
          return withOCR(document, structurelessOCRDocument())
        default:
          return {
            ...document,
            status: 'failed',
            ocrError: { code: 'recognition_failed', message: 'engine exploded' },
          }
      }
    })

    const job = await new BatchProcessingService({ orchestrator }).process(documents)
    const buffer = new ExcelExportService(new SheetJSExporter()).toArrayBufferFromJob(job)

    // The result is a real `.xlsx` container with exactly the four contract columns.
    expect(Array.from(new Uint8Array(buffer).slice(0, 4))).toEqual([0x50, 0x4b, 0x03, 0x04])
    expect(readColumnCount(buffer)).toBe(EXCEL_COLUMNS.length)

    const rows = readRows(buffer)

    // One header row plus exactly one row per uploaded image, in upload order.
    expect(rows).toHaveLength(documents.length + 1)
    expect(rows[0]).toEqual([...EXCEL_COLUMNS])

    // The first image is recognized by the real extraction pipeline; its
    // Cyrillic full name and its numeric days value survive the round-trip.
    expect(rows[1]?.[0]).toBe('Иванов Иван Иванович')
    expect(rows[1]?.[2]).toBe(45)

    // The failed image still contributes an empty row instead of breaking the batch.
    expect(rows[3]).toEqual(['', '', undefined, ''])

    // The remaining images keep their position and contribute a row each.
    expect(rows[4]?.[0]).toBe('Петров Пётр Петрович')
    expect(rows[5]).toEqual(['', '', undefined, ''])
  })

  it('preserves Cyrillic and multi-line text through the whole batch flow', async () => {
    const documents = [makeDocument('complete'), makeDocument('noisy')]

    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(
        document,
        document.id === 'complete' ? completeDischargeOCRDocument() : noisyDischargeOCRDocument(),
      ),
    )

    const job = await new BatchProcessingService({ orchestrator }).process(documents)
    const rows = readRows(new ExcelExportService(new SheetJSExporter()).toArrayBufferFromJob(job))

    // Both documents yield the same Cyrillic patient name.
    expect(rows[1]?.[0]).toBe('Иванов Иван Иванович')
    expect(rows[2]?.[0]).toBe('Иванов Иван Иванович')

    // The medical history keeps its Cyrillic characters in one coherent text.
    const medicalHistory = String(rows[1]?.[1])
    expect(medicalHistory).toContain('Пациент')
    expect(medicalHistory).toContain('Ухудшение состояния в последние 2 недели.')
  })
})
