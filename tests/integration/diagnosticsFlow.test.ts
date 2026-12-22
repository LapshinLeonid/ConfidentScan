import { describe, expect, it } from 'vitest'

import type { BatchOCROrchestrator } from '@/application/ports/OCROrchestrator.ts'
import { BatchProcessingService } from '@/application/services/BatchProcessingService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'

import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  completeDischargeOCRDocument,
  incompleteDischargeOCRDocument,
  noisyDischargeOCRDocument,
  structurelessOCRDocument,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * Integration coverage for the diagnostic report flow.
 *
 * The whole path is exercised for real: a mixed batch of documents is driven
 * through the real {@link BatchProcessingService} (only the OCR engine is
 * replaced, because Tesseract.js is neither deterministic nor available in CI),
 * and the aggregated {@link ProcessingJob} is turned into a diagnostic text
 * report by the real {@link DiagnosticsService}. The checks verify that the
 * report keeps one group per image, in processing order, and that it describes
 * the stages of both successfully processed and failed documents.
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

/** Fake OCR orchestrator that recognizes documents from prepared fixtures. */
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

describe('diagnostics integration (batch → processing job → text report)', () => {
  it('describes every document of a mixed batch, in processing order', async () => {
    const documents = [
      makeDocument('first'),
      makeDocument('second'),
      makeDocument('third'),
      makeDocument('fourth'),
    ]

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
      if (document.id === 'third') {
        return withOCR(document, noisyDischargeOCRDocument())
      }
      return withOCR(document, incompleteDischargeOCRDocument())
    })

    const job = await new BatchProcessingService({ orchestrator }).process(documents)
    const report = new DiagnosticsService({
      applicationVersion: '1.2.3',
      now: () => new Date('2024-01-02T03:04:05.000Z'),
    }).toTextFromJob(job)

    // One group per image, in processing order.
    expect(report.match(/^FILE: /gmu)).toHaveLength(4)
    expect(report.indexOf('FILE: first.png')).toBeLessThan(report.indexOf('FILE: second.png'))
    expect(report.indexOf('FILE: second.png')).toBeLessThan(report.indexOf('FILE: third.png'))
    expect(report.indexOf('FILE: third.png')).toBeLessThan(report.indexOf('FILE: fourth.png'))

    // The header carries the injected version and date.
    expect(report).toContain('Application version: 1.2.3')
    expect(report).toContain('Processing date: 2024-01-02T03:04:05.000Z')
    expect(report).toContain('Preprocessing: enabled')

    // The failed document is described with its reason and without an OCR result.
    const failedMessage = 'Не удалось распознать текст на этом изображении.'
    expect(report).toContain(`Error: ${failedMessage}`)
    expect(report).toContain(`Not available: ${failedMessage}`)

    // The extracted full name of the complete discharge is present.
    expect(report).toContain('Value: Иванов Иван Иванович')

    // A document whose extraction never ran reports the technical failure of
    // the stage that stopped it, instead of a reason recomputed after the fact.
    expect(report).toContain('Status: error')
    expect(report).toContain('Reason code: upstream-stage-failure')
  })

  it('describes a document without any recognized section', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, structurelessOCRDocument()),
    )

    const job = await new BatchProcessingService({ orchestrator }).process([makeDocument('plain')])
    const report = new DiagnosticsService().toTextFromJob(job)

    expect(report).toContain('FILE: plain.png')
    expect(report).toContain('Section: patientInfo')
    expect(report).toContain('Found: false')
    expect(report).toContain('Field: ФИО')
    // The analyzed document reports the four fields with an honest reason.
    expect(report).toContain('Reason: Раздел «Сведения о пациенте» не найден')
  })

  it('records the preprocessing mode the run was started with', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, completeDischargeOCRDocument()),
    )

    const job = await new BatchProcessingService({ orchestrator }).process(
      [makeDocument('first')],
      { preprocessingEnabled: false },
    )
    const report = new DiagnosticsService().toTextFromJob(job)

    expect(job.preprocessingEnabled).toBe(false)
    expect(report).toContain('Preprocessing: disabled')
  })

  it('records the layout mode the run was started with', async () => {
    const orchestrator = new FixtureOrchestrator((document) =>
      withOCR(document, completeDischargeOCRDocument()),
    )

    const job = await new BatchProcessingService({ orchestrator }).process(
      [makeDocument('first')],
      { layoutMode: 'tesseract' },
    )
    const report = new DiagnosticsService().toTextFromJob(job)

    expect(job.layoutMode).toBe('tesseract')
    expect(report).toContain('Mode: tesseract')
  })
})
