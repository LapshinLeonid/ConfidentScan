import { describe, expect, it } from 'vitest'

import type { BatchOCROrchestrator } from '@/application/ports/OCROrchestrator.ts'
import { BatchProcessingService } from '@/application/services/BatchProcessingService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import { toExcelRows } from '@/application/services/ExcelExportService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import { toExtractionValues } from '@/domain/extraction/index.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  incompleteDischargeOCRDocument,
  stackFixtureLines,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * Synthetic end-to-end coverage of the structured extraction contract.
 *
 * A mixed batch is driven through the real {@link BatchProcessingService} (only
 * the OCR engine is replaced by prepared fixtures) and the aggregated job is
 * projected onto both the Excel rows and the diagnostic report. The checks
 * prove that the export and the report describe the very same structured
 * result: the values, the statuses and the reasons agree, a genuine `0` is kept,
 * a partial result stays partial, and a technical failure before the extraction
 * is reported honestly instead of being recomputed.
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

/** A complete discharge whose inpatient-days value is a genuine zero. */
function zeroDaysDischarge(): OCRDocument {
  return stackFixtureLines([
    { text: 'Сведения о пациенте', role: 'heading' },
    { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
    { text: 'Количество дней нахождения в медицинской', role: 'heading' },
    { text: 'организации', role: 'heading', gapBefore: 6 },
    { text: '0' },
    { text: 'Заключительный клинический диагноз', role: 'heading' },
    { text: 'I48.0 Пароксизмальная фибрилляция предсердий' },
    { text: 'Анамнез заболевания', role: 'heading' },
    { text: 'Пациент болеет в течение 5 лет.' },
  ])
}

/** Fake OCR orchestrator that recognizes documents from prepared fixtures. */
class FixtureOrchestrator implements BatchOCROrchestrator {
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

/** Run a mixed batch and return the resulting job. */
async function runMixedBatch(): Promise<ProcessingJob> {
  const orchestrator = new FixtureOrchestrator((document) => {
    if (document.id === 'zero') {
      return withOCR(document, zeroDaysDischarge())
    }
    if (document.id === 'partial') {
      return withOCR(document, incompleteDischargeOCRDocument())
    }
    return {
      ...document,
      status: 'failed',
      ocrError: { code: 'recognition_failed', message: 'engine exploded' },
    }
  })

  return new BatchProcessingService({ orchestrator }).process([
    makeDocument('zero'),
    makeDocument('partial'),
    makeDocument('broken'),
  ])
}

describe('structured extraction contract (batch → Excel and diagnostics)', () => {
  it('keeps a genuine zero in the export and the report', async () => {
    const job = await runMixedBatch()
    const rows = toExcelRows(job)
    const report = new DiagnosticsService().buildReport(job)

    // The zero is a real value and is never turned into an empty cell.
    expect(rows[0]?.['Количество дней в стационаре']).toBe(0)

    const inpatientDays = report.documents[0]?.fields.find((field) => field.key === 'inpatientDays')
    expect(inpatientDays?.status).toBe('extracted')
    expect(inpatientDays?.value).toBe('0')
  })

  it('describes the same values, statuses and reasons as the structured result', async () => {
    const job = await runMixedBatch()
    const rows = toExcelRows(job)
    const report = new DiagnosticsService().buildReport(job)

    for (const [index] of job.documents.entries()) {
      const result = job.results[index]?.extractionResult
      if (result === undefined) {
        throw new Error('every document must carry a structured result')
      }

      const values = toExtractionValues(result)
      const fields = report.documents[index]?.fields ?? []

      for (const field of fields) {
        const value = values[field.key]
        expect(field.value).toBe(value === null ? null : String(value))

        const resultField = result[field.key]
        expect(field.status).toBe(resultField.status)
        if (resultField.status === 'extracted') {
          expect(field.reasonCode).toBeNull()
          expect(field.missingReason).toBeNull()
        } else {
          expect(field.reasonCode).toBe(resultField.reasonCode)
          expect(field.missingReason).toBe(resultField.message)
        }
      }

      // The Excel row reads the same structured result.
      expect(rows[index]?.ФИО).toBe(values.fullName ?? '')
      expect(rows[index]?.['История болезни']).toBe(values.medicalHistory ?? '')
      expect(rows[index]?.['Вид фибрилляции предсердий']).toBe(values.atrialFibrillationType ?? '')
      expect(rows[index]?.['Количество дней в стационаре']).toBe(values.inpatientDays)
    }
  })

  it('keeps a partial result partial without inventing the missing fields', async () => {
    const job = await runMixedBatch()
    const report = new DiagnosticsService().buildReport(job)
    const fields = report.documents[1]?.fields ?? []
    const byKey = new Map(fields.map((field) => [field.key, field]))

    expect(byKey.get('fullName')?.status).toBe('extracted')
    expect(byKey.get('fullName')?.value).toBe('Петров Пётр Петрович')
    expect(byKey.get('inpatientDays')?.status).toBe('not_found')
    expect(byKey.get('inpatientDays')?.reasonCode).toBe('caption-not-found')
    expect(byKey.get('atrialFibrillationType')?.status).toBe('not_found')
  })

  it('reports a technical failure before the extraction honestly', async () => {
    const job = await runMixedBatch()
    const report = new DiagnosticsService().buildReport(job)
    const entry = report.documents[2]

    expect(entry?.status).toBe('failed')
    expect(entry?.errorMessage).toContain('распознать')
    expect(entry?.fields.every((field) => field.value === null)).toBe(true)
    expect(entry?.fields.every((field) => field.status === 'error')).toBe(true)
    expect(entry?.fields.every((field) => field.reasonCode === 'upstream-stage-failure')).toBe(true)
  })

  it('does not change the structured result while building the report', async () => {
    const job = await runMixedBatch()
    const before = job.documents.map((document) => toExtractionValues(document.extractionResult!))

    const service = new DiagnosticsService()
    service.buildReport(job)
    service.toTextFromJob(job)

    const after = job.documents.map((document) => toExtractionValues(document.extractionResult!))
    expect(after).toEqual(before)
    // The document and its job result still share the very same result object.
    for (const [index, result] of job.results.entries()) {
      expect(result.extractionResult).toBe(job.documents[index]?.extractionResult)
    }
  })

  it('keeps the text report structure and adds the structured outcome', async () => {
    const job = await runMixedBatch()
    const text = new DiagnosticsService().toTextFromJob(job)

    expect(text).toContain('[1] PREPROCESSING')
    expect(text).toContain('[2] OCR RESULT')
    expect(text).toContain('[3] LAYOUT ANALYSIS')
    expect(text).toContain('[4] DOCUMENT SECTIONS')
    expect(text).toContain('[5] FIELD EXTRACTION')
    expect(text).toContain('Field: ФИО')
    expect(text).toContain('Value: Иванов Иван Иванович')
    expect(text).toContain('Status: extracted')
    expect(text).toContain('Status: error')
    expect(text).toContain('Reason code: upstream-stage-failure')
  })
})
