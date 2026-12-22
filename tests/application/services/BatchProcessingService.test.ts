import { describe, expect, it, vi } from 'vitest'

import type {
  BatchOCROrchestrator,
  ProcessDocumentsOptions,
} from '@/application/ports/OCROrchestrator.ts'
import {
  analyzeDocumentSections,
  analyzeDocumentLayout,
  BatchProcessingService,
  extractDocumentFields,
  type BatchFieldExtractor,
  type BatchProcessingProgress,
  type BatchStructureAnalyzer,
} from '@/application/services/BatchProcessingService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import {
  createUpstreamFailureResult,
  extractorFailureField,
  toExtractionValues,
  type ExtractionResult,
} from '@/domain/extraction/index.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'
import type { OCRDocument, TextBlock } from '@/domain/ocr/index.ts'
import {
  EMPTY_EXTRACTION_VALUES,
  emptyExtractionSnapshot,
  makeExtractionResult,
} from '../../helpers/extractionResultFixtures.ts'

/** A structured extraction result with every field not found. */
const EMPTY_EXTRACTION_RESULT = makeExtractionResult()

/** A target-extraction detail with every field not found and an empty snapshot. */
const EMPTY_EXTRACTION_DETAIL = {
  result: EMPTY_EXTRACTION_RESULT,
  snapshot: emptyExtractionSnapshot(),
}

/** Build an {@link ImageSource} backed by a real blob. */
function imageSource(id: string): ImageSource {
  return {
    id,
    name: `${id}.png`,
    blob: new Blob(['pixels'], { type: 'image/png' }),
    width: 800,
    height: 1200,
    mimeType: 'image/png',
  }
}

/** Build an uploaded document with the given identifier. */
function makeDocument(id: string): Document {
  return { id, image: imageSource(`img-${id}`), status: 'uploaded' }
}

/** Build an OCR result with the given text. */
function ocrDocument(text: string): OCRDocument {
  return { imageWidth: 800, imageHeight: 1200, text, blocks: [] }
}

/** Mark a document as recognized. */
function recognized(document: Document): Document {
  return { ...document, status: 'completed', ocrDocument: ocrDocument(document.id) }
}

/** Mark a document as failed at the OCR stage. */
function ocrFailed(document: Document): Document {
  return {
    ...document,
    status: 'failed',
    ocrError: { code: 'recognition_failed', message: 'engine exploded' },
  }
}

/** Build a section with the given type. */
function section(type: DocumentSection['type']): DocumentSection {
  return { type, title: type, text: `${type} body`, bounds: { x: 0, y: 0, width: 10, height: 10 } }
}

/**
 * Fake OCR orchestrator that recognizes every document without a worker.
 *
 * It records the batches it receives so a test can assert that the service
 * feeds documents one at a time and in order, and it counts the `terminate`
 * calls so resource release can be observed.
 */
class FakeOrchestrator implements BatchOCROrchestrator {
  /** Batches passed to {@link FakeOrchestrator.processDocuments}, in order. */
  readonly calls: (readonly Document[])[] = []

  /** Options passed to {@link FakeOrchestrator.processDocuments}, in order. */
  readonly options: (ProcessDocumentsOptions | undefined)[] = []

  /** Number of times {@link FakeOrchestrator.terminate} was called. */
  terminateCalls = 0

  /** Engine identifiers passed to {@link FakeOrchestrator.initializeEngine}. */
  readonly initializeEngineCalls: string[] = []

  /** Error rejected by every recognition, when set. */
  private readonly failure: Error | undefined

  /** Error rejected by every {@link FakeOrchestrator.terminate}, when set. */
  private readonly terminateFailure: Error | undefined

  /** Per-document recognition used when no batch-wide failure is set. */
  private readonly recognize: (document: Document) => Document

  constructor(
    options: {
      readonly failure?: Error
      readonly recognize?: (document: Document) => Document
      readonly terminateFailure?: Error
    } = {},
  ) {
    this.failure = options.failure
    this.recognize = options.recognize ?? recognized
    this.terminateFailure = options.terminateFailure
  }

  processDocuments = (
    documents: readonly Document[],
    options?: ProcessDocumentsOptions,
  ): Promise<readonly Document[]> => {
    this.calls.push(documents)
    this.options.push(options)
    if (this.failure) {
      return Promise.reject(this.failure)
    }
    return Promise.resolve(documents.map((document) => this.recognize(document)))
  }

  terminate = (): Promise<void> => {
    this.terminateCalls += 1
    if (this.terminateFailure) {
      return Promise.reject(this.terminateFailure)
    }
    return Promise.resolve()
  }

  initializeEngine = (engineId: string): Promise<void> => {
    this.initializeEngineCalls.push(engineId)
    return Promise.resolve()
  }
}

/**
 * Fake OCR orchestrator whose recognitions stay pending until the test decides.
 *
 * Every {@link DeferredOrchestrator.processDocuments} call returns a fresh
 * promise that is only settled when the test calls
 * {@link DeferredOrchestrator.recognizeNext} or
 * {@link DeferredOrchestrator.terminate}. This mirrors the real orchestrator,
 * whose in-flight recognitions are rejected with the `aborted` code when the
 * engine is terminated.
 *
 * From the service's point of view a `terminate` during initialization and a
 * `terminate` during recognition are indistinguishable: both reject the
 * in-flight `processDocuments` call with the `aborted` code, and the service
 * handles the rejection the same way. The orchestrator-level distinction is
 * covered by `OCROrchestrator.test.ts`.
 */
class DeferredOrchestrator implements BatchOCROrchestrator {
  /** Batches passed to {@link DeferredOrchestrator.processDocuments}, in order. */
  readonly calls: (readonly Document[])[] = []

  /** Number of times {@link DeferredOrchestrator.terminate} was called. */
  terminateCalls = 0

  /** Error rejected by every {@link DeferredOrchestrator.terminate}, when set. */
  private readonly terminateFailure: Error | undefined

  /** In-flight recognitions, oldest first. */
  private pending: {
    readonly documents: readonly Document[]
    readonly resolve: (documents: readonly Document[]) => void
    readonly reject: (error: unknown) => void
  }[] = []

  constructor(options: { readonly terminateFailure?: Error } = {}) {
    this.terminateFailure = options.terminateFailure
  }

  processDocuments = (documents: readonly Document[]): Promise<readonly Document[]> => {
    this.calls.push(documents)
    return new Promise((resolve, reject) => {
      this.pending.push({ documents, resolve, reject })
    })
  }

  /** Resolve the oldest in-flight recognition with recognized documents. */
  recognizeNext = (): void => {
    const next = this.pending.shift()
    next?.resolve(next.documents.map((document) => recognized(document)))
  }

  terminate = (): Promise<void> => {
    this.terminateCalls += 1
    const pending = this.pending
    this.pending = []
    for (const entry of pending) {
      entry.reject({ code: 'aborted', message: 'terminated' })
    }
    if (this.terminateFailure) {
      return Promise.reject(this.terminateFailure)
    }
    return Promise.resolve()
  }
}

/** Yield to the event loop so pending service continuations can run. */
function flush(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0)
  })
}

describe('BatchProcessingService', () => {
  it('returns a completed empty job without touching the OCR engine', async () => {
    const orchestrator = new FakeOrchestrator()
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

  it('recognizes documents sequentially and preserves the upload order', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(orchestrator.calls.map((batch) => batch.map((document) => document.id))).toEqual([
      ['a'],
      ['b'],
      ['c'],
    ])
    expect(job.status).toBe('completed')
    expect(job.documents.map((document) => document.id)).toEqual(['a', 'b', 'c'])
    expect(job.results.map((result) => result.documentId)).toEqual(['a', 'b', 'c'])
    expect(job.results.every((result) => result.status === 'completed')).toBe(true)
    for (const result of job.results) {
      expect(toExtractionValues(result.extractionResult!)).toEqual(EMPTY_EXTRACTION_VALUES)
    }
    expect(orchestrator.terminateCalls).toBe(1)
  })

  it('forwards an explicit preprocessing mode to the orchestrator and the job', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const job = await service.process([makeDocument('a'), makeDocument('b')], {
      preprocessingEnabled: false,
    })

    expect(orchestrator.options).toEqual([
      { preprocessingEnabled: false },
      { preprocessingEnabled: false },
    ])
    expect(job.preprocessingEnabled).toBe(false)
  })

  it('defaults the preprocessing mode to true when it is not provided', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a')])

    expect(orchestrator.options).toEqual([{ preprocessingEnabled: true }])
    expect(job.preprocessingEnabled).toBe(true)
  })

  it('uses the mode captured at the start of each run independently', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })

    await service.process([makeDocument('a')], { preprocessingEnabled: false })
    await service.process([makeDocument('b')], { preprocessingEnabled: true })

    expect(orchestrator.options).toEqual([
      { preprocessingEnabled: false },
      { preprocessingEnabled: true },
    ])
  })

  it('forwards the layout mode to the structure analyzer and the field extractor', async () => {
    const orchestrator = new FakeOrchestrator()
    const sections = [section('diagnosis')]
    const analyzeStructure = vi.fn(() => sections)
    const extractFields = vi.fn<BatchFieldExtractor>(() => EMPTY_EXTRACTION_DETAIL)
    const service = new BatchProcessingService({ orchestrator, analyzeStructure, extractFields })

    await service.process([makeDocument('a')], { layoutMode: 'tesseract' })

    expect(analyzeStructure).toHaveBeenCalledWith(expect.anything(), 'tesseract')
    expect(extractFields).toHaveBeenCalledWith(expect.anything(), sections, 'tesseract')
  })

  it('defaults the layout mode to the native tesseract segmentation', async () => {
    const orchestrator = new FakeOrchestrator()
    const analyzeStructure = vi.fn(() => [])
    const extractFields = vi.fn<BatchFieldExtractor>(() => EMPTY_EXTRACTION_DETAIL)
    const service = new BatchProcessingService({ orchestrator, analyzeStructure, extractFields })

    await service.process([makeDocument('a')])

    expect(analyzeStructure).toHaveBeenCalledWith(expect.anything(), 'tesseract')
    expect(extractFields).toHaveBeenCalledWith(expect.anything(), [], 'tesseract')
  })

  it('records the layout mode of the run on the job', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a')], { layoutMode: 'tesseract' })

    expect(job.layoutMode).toBe('tesseract')
  })

  it('defaults the recorded layout mode to the native tesseract segmentation', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a')])

    expect(job.layoutMode).toBe('tesseract')
  })

  it('uses the layout mode captured at the start of each run independently', async () => {
    const orchestrator = new FakeOrchestrator()
    const analyzeStructure = vi.fn<BatchStructureAnalyzer>(() => [])
    const service = new BatchProcessingService({ orchestrator, analyzeStructure })

    await service.process([makeDocument('a')], { layoutMode: 'tesseract' })
    await service.process([makeDocument('b')], { layoutMode: 'geometric' })

    expect(analyzeStructure.mock.calls.map((call) => call[1])).toEqual(['tesseract', 'geometric'])
  })

  it('re-analyzes an already recognized document with the chosen mode without running OCR', async () => {
    const orchestrator = new FakeOrchestrator()
    const analyzeStructure = vi.fn<BatchStructureAnalyzer>(() => [section('diagnosis')])
    const service = new BatchProcessingService({ orchestrator, analyzeStructure })
    const alreadyRecognized: Document = {
      ...recognized(makeDocument('a')),
      sections: [section('patientInfo')],
    }

    await service.process([alreadyRecognized], { layoutMode: 'tesseract' })

    expect(orchestrator.calls).toEqual([])
    // The analyzer receives the recognized document without the sections left
    // over from the previous run, so a new run never reuses stale structure.
    expect(analyzeStructure).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a', ocrDocument: alreadyRecognized.ocrDocument }),
      'tesseract',
    )
    expect(analyzeStructure.mock.calls[0]?.[0].sections).toBeUndefined()
  })

  it('produces exactly one result per document', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b')])

    expect(job.results).toHaveLength(job.documents.length)
    expect(new Set(job.results.map((result) => result.documentId))).toEqual(new Set(['a', 'b']))
  })

  it('attaches the sections returned by the analyzer and marks documents completed', async () => {
    const orchestrator = new FakeOrchestrator()
    const analyzeStructure = vi.fn(() => [section('diagnosis')])
    const service = new BatchProcessingService({ orchestrator, analyzeStructure })

    const job = await service.process([makeDocument('a'), makeDocument('b')])

    expect(analyzeStructure).toHaveBeenCalledTimes(2)
    expect(job.documents.map((document) => document.sections)).toEqual([
      [section('diagnosis')],
      [section('diagnosis')],
    ])
    expect(job.documents.every((document) => document.status === 'completed')).toBe(true)
  })

  it('attaches the extraction result to completed documents and their results', async () => {
    const orchestrator = new FakeOrchestrator()
    const extraction = makeExtractionResult({
      fullName: 'Иванов Иван Иванович',
      medicalHistory: 'Анамнез заболевания.',
      inpatientDays: 12,
      atrialFibrillationType: 'фибрилляция предсердий',
    })
    const service = new BatchProcessingService({
      orchestrator,
      extractFields: () => ({ result: extraction, snapshot: emptyExtractionSnapshot() }),
    })

    const job = await service.process([makeDocument('a')])

    expect(job.results).toHaveLength(1)
    // The document and its result share the very same immutable result object.
    expect(job.results[0]?.extractionResult).toBe(extraction)
    expect(job.documents[0]?.extractionResult).toBe(extraction)
  })

  it('passes the recognized sections to the extractor', async () => {
    const orchestrator = new FakeOrchestrator()
    const sections = [section('diagnosis')]
    const extractFields = vi.fn<BatchFieldExtractor>(() => EMPTY_EXTRACTION_DETAIL)
    const service = new BatchProcessingService({
      orchestrator,
      analyzeStructure: () => sections,
      extractFields,
    })

    await service.process([makeDocument('a')])

    expect(extractFields).toHaveBeenCalledTimes(1)
    expect(extractFields.mock.calls[0]?.[1]).toEqual(sections)
  })

  it('keeps a document with a failed extraction and continues the batch', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({
      orchestrator,
      extractFields: (document) => {
        if (document.id === 'b') {
          throw new Error('extraction failed')
        }
        return EMPTY_EXTRACTION_DETAIL
      },
    })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'failed', 'completed'])
    expect(job.results[1]?.documentId).toBe('b')
    expect(job.results[1]?.status).toBe('failed')
    expect(job.results[1]?.errorMessage).toBe('extraction failed')
    expect(job.results[1]?.extractionResult).toEqual(
      createUpstreamFailureResult('extraction failed'),
    )
    // The failed document and its result share the very same typed failure.
    expect(job.documents[1]?.extractionResult).toBe(job.results[1]?.extractionResult)
    expect(job.documents[1]?.status).toBe('failed')
    expect(job.documents[1]?.processingError).toBe('extraction failed')
  })

  it('keeps a completed document whose field carries an error instead of failing the document', async () => {
    const orchestrator = new FakeOrchestrator()
    const extraction: ExtractionResult = {
      ...makeExtractionResult({ fullName: 'Иванов Иван Иванович' }),
      medicalHistory: extractorFailureField('extractor exploded'),
    }
    const service = new BatchProcessingService({
      orchestrator,
      extractFields: () => ({ result: extraction, snapshot: emptyExtractionSnapshot() }),
    })

    const job = await service.process([makeDocument('a')])

    // A field-level error is isolated: the document and its result stay completed.
    expect(job.results[0]?.status).toBe('completed')
    expect(job.documents[0]?.status).toBe('completed')
    expect(job.results[0]?.extractionResult?.medicalHistory.status).toBe('error')
    expect(job.documents[0]?.extractionResult).toBe(job.results[0]?.extractionResult)
  })

  it('keeps a document with a failed recognition and continues the batch', async () => {
    const orchestrator = new FakeOrchestrator({
      recognize: (document) => (document.id === 'b' ? ocrFailed(document) : recognized(document)),
    })
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'failed', 'completed'])
    expect(toExtractionValues(job.results[0]!.extractionResult!)).toEqual(EMPTY_EXTRACTION_VALUES)
    expect(toExtractionValues(job.results[2]!.extractionResult!)).toEqual(EMPTY_EXTRACTION_VALUES)
    // The failed document carries a typed upstream failure, not four "not found".
    expect(job.results[1]?.extractionResult).toEqual(
      createUpstreamFailureResult('Не удалось распознать текст на этом изображении.'),
    )
    expect(job.results[1]?.errorMessage).toBe('Не удалось распознать текст на этом изображении.')
    expect(job.documents[1]?.extractionResult).toBe(job.results[1]?.extractionResult)
    expect(job.documents[1]?.status).toBe('failed')
  })

  it('does not interrupt the batch when the first and last documents fail at OCR', async () => {
    const orchestrator = new FakeOrchestrator({
      recognize: (document) => (document.id === 'b' ? recognized(document) : ocrFailed(document)),
    })
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['failed', 'completed', 'failed'])
    expect(job.results[0]?.status).toBe('failed')
    expect(job.results[2]?.status).toBe('failed')
  })

  it('keeps processing several consecutive OCR failures', async () => {
    const orchestrator = new FakeOrchestrator({
      recognize: (document) => (document.id === 'a' ? recognized(document) : ocrFailed(document)),
    })
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'failed', 'failed'])
    expect(job.results.slice(1).every((result) => result.extractionResult !== undefined)).toBe(true)
  })

  it('records a failed result when the structural analysis throws', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({
      orchestrator,
      analyzeStructure: () => {
        throw new Error('layout failed')
      },
    })

    const job = await service.process([makeDocument('a')])

    expect(job.status).toBe('completed')
    expect(job.results).toHaveLength(1)
    expect(job.results[0]?.documentId).toBe('a')
    expect(job.results[0]?.status).toBe('failed')
    expect(job.results[0]?.errorMessage).toBe('layout failed')
    expect(job.results[0]?.extractionResult).toEqual(createUpstreamFailureResult('layout failed'))
    expect(job.documents[0]?.extractionResult).toBe(job.results[0]?.extractionResult)
    expect(job.documents[0]?.status).toBe('failed')
    expect(job.documents[0]?.processingError).toBe('layout failed')
  })

  it('reports the extracting phase when the structural analysis fails', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({
      orchestrator,
      analyzeStructure: () => {
        throw new Error('layout failed')
      },
    })
    const progress: BatchProcessingProgress[] = []

    await service.process([makeDocument('a')], { onProgress: (event) => progress.push(event) })

    // The document reached the analysis stage, so its outcome stays in the
    // `extracting` phase even though the analysis failed.
    expect(progress.map((event) => event.phase)).toEqual([
      'recognizing',
      'extracting',
      'extracting',
      'completed',
    ])
  })

  it('reports the recognizing phase when the OCR stage fails', async () => {
    const orchestrator = new FakeOrchestrator({ recognize: ocrFailed })
    const service = new BatchProcessingService({ orchestrator })
    const progress: BatchProcessingProgress[] = []

    await service.process([makeDocument('a')], { onProgress: (event) => progress.push(event) })

    // A document that never reached the analysis stage stays in `recognizing`.
    expect(progress.map((event) => event.phase)).toEqual([
      'recognizing',
      'recognizing',
      'completed',
    ])
  })

  it('fails a partially recognized document whose analysis throws', async () => {
    const partiallyRecognized: Document = {
      ...makeDocument('a'),
      status: 'completed',
      ocrDocument: ocrDocument('partial'),
    }
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({
      orchestrator,
      analyzeStructure: () => {
        throw new Error('structure analysis exploded')
      },
    })

    const job = await service.process([partiallyRecognized])

    expect(orchestrator.calls).toEqual([])
    expect(job.documents[0]?.ocrDocument).toBe(partiallyRecognized.ocrDocument)
    expect(job.documents[0]?.status).toBe('failed')
    expect(job.documents[0]?.processingError).toBe('structure analysis exploded')
    expect(job.results[0]?.extractionResult).toEqual(
      createUpstreamFailureResult('structure analysis exploded'),
    )
  })

  it('completes the job even when every document fails at OCR', async () => {
    const orchestrator = new FakeOrchestrator({ recognize: ocrFailed })
    const service = new BatchProcessingService({ orchestrator })

    const job = await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')])

    expect(job.status).toBe('completed')
    expect(job.results.every((result) => result.status === 'failed')).toBe(true)
    expect(job.documents.every((document) => document.status === 'failed')).toBe(true)
  })

  it('skips OCR for documents that already carry a recognition result', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })
    const alreadyRecognized = recognized(makeDocument('a'))

    const job = await service.process([alreadyRecognized, makeDocument('b')])

    expect(orchestrator.calls.map((batch) => batch.map((document) => document.id))).toEqual([['b']])
    expect(job.results.map((result) => result.status)).toEqual(['completed', 'completed'])
  })

  it('marks the whole job failed when the OCR engine cannot run', async () => {
    const orchestrator = new FakeOrchestrator({ failure: new Error('engine unavailable') })
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })
    const progress: BatchProcessingProgress[] = []

    const job = await service.process([makeDocument('a')], {
      onProgress: (event) => progress.push(event),
    })

    expect(job.status).toBe('failed')
    expect(job.errorMessage).toBe('engine unavailable')
    expect(job.results).toEqual([])
    expect(orchestrator.terminateCalls).toBe(1)
    expect(progress.at(-1)).toEqual({
      phase: 'failed',
      progress: 0,
      completedCount: 0,
      totalCount: 1,
      succeededCount: 0,
      failedCount: 0,
      currentDocumentId: null,
    })
  })

  it('releases the OCR engine even when the batch fails', async () => {
    const orchestrator = new FakeOrchestrator({ failure: new Error('boom') })
    const service = new BatchProcessingService({ orchestrator })

    await service.process([makeDocument('a')])

    expect(orchestrator.terminateCalls).toBe(1)
  })

  it('cancels an in-flight run, releases the engine and keeps the processed documents', async () => {
    const orchestrator = new DeferredOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const promise = service.process([makeDocument('a'), makeDocument('b')])
    await flush()

    // Finish the first document so the run reaches the second one, then cancel
    // while the second recognition is still in flight.
    orchestrator.recognizeNext()
    await flush()
    service.cancel()

    const job = await promise

    expect(job.status).toBe('failed')
    expect(job.errorMessage).toBe('Распознавание было прервано.')
    expect(job.results).toHaveLength(1)
    expect(job.results[0]).toMatchObject({ documentId: 'a', status: 'completed' })
    // One terminate from the cancellation and one from the always-on release.
    expect(orchestrator.terminateCalls).toBe(2)
  })

  it('stops between documents when cancelled after a document has finished', async () => {
    const orchestrator = new DeferredOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const promise = service.process([makeDocument('a'), makeDocument('b')])
    await flush()

    // Resolve the first document and cancel before the service can start the
    // second one, so the cancellation is observed at the document boundary.
    orchestrator.recognizeNext()
    service.cancel()

    const job = await promise

    expect(job.status).toBe('failed')
    expect(job.errorMessage).toBe('Распознавание было прервано.')
    expect(job.results).toHaveLength(1)
    expect(orchestrator.calls).toHaveLength(1)
  })

  it('is a no-op when cancelled before a run has started', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    service.cancel()

    const job = await service.process([makeDocument('a')])

    expect(job.status).toBe('completed')
    // Only the release at the end of the run; the early cancellation is ignored.
    expect(orchestrator.terminateCalls).toBe(1)
  })

  it('treats an aborted rejection from the engine as a cancellation', async () => {
    // A terminate that fires while the engine is still initializing rejects the
    // in-flight `processDocuments` with the `aborted` code, exactly like a
    // terminate during recognition; the service cannot and need not tell the
    // two apart.
    const aborted = Object.assign(new Error('terminated'), { code: 'aborted' as const })
    const orchestrator = new FakeOrchestrator({ failure: aborted })
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const job = await service.process([makeDocument('a')])

    expect(job.status).toBe('failed')
    expect(job.errorMessage).toBe('Распознавание было прервано.')
    expect(job.results).toEqual([])
    expect(orchestrator.terminateCalls).toBe(1)
  })

  it('tolerates repeated cancellation of the same run', async () => {
    const orchestrator = new DeferredOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const promise = service.process([makeDocument('a')])
    await flush()

    service.cancel()
    service.cancel()

    const job = await promise

    expect(job.status).toBe('failed')
    // One terminate from the first cancellation, one from the release.
    expect(orchestrator.terminateCalls).toBe(2)
  })

  it('releases the engine in order when a run is cancelled', async () => {
    const orchestrator = new DeferredOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const promise = service.process([makeDocument('a')])
    await flush()

    // The cancellation releases the engine first, while the run is still in
    // flight; the always-on release in `finally` follows once the run stops.
    service.cancel()
    expect(orchestrator.terminateCalls).toBe(1)

    const job = await promise

    expect(job.status).toBe('failed')
    expect(orchestrator.terminateCalls).toBe(2)
  })

  it('keeps the accumulated results when releasing the engine fails', async () => {
    const orchestrator = new FakeOrchestrator({ terminateFailure: new Error('release failed') })
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const job = await service.process([makeDocument('a')])

    // A failed shutdown is best-effort and must not discard the run result.
    expect(job.status).toBe('completed')
    expect(job.results).toHaveLength(1)
    expect(job.documents).toHaveLength(1)
    expect(orchestrator.terminateCalls).toBe(1)
  })

  it('does not surface an unhandled rejection when a cancelled run releases a failing engine', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)

    try {
      const orchestrator = new DeferredOrchestrator({
        terminateFailure: new Error('release failed'),
      })
      const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

      const promise = service.process([makeDocument('a')])
      await flush()

      service.cancel()
      const job = await promise
      await flush()

      expect(job.status).toBe('failed')
      // One terminate from the cancellation, one from the always-on release.
      expect(orchestrator.terminateCalls).toBe(2)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('leaves the result untouched when cancelled right after the run finished', async () => {
    const orchestrator = new DeferredOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const promise = service.process([makeDocument('a')])
    await flush()

    // Finish the only document, then cancel before the continuation runs: the
    // run has no next document to check, so it still completes.
    orchestrator.recognizeNext()
    service.cancel()

    const job = await promise

    expect(job.status).toBe('completed')
    expect(job.results).toHaveLength(1)
  })

  it('can run again after a cancelled run', async () => {
    const orchestrator = new DeferredOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    const cancelled = service.process([makeDocument('a')])
    await flush()
    service.cancel()
    await cancelled

    const rerun = service.process([makeDocument('b')])
    await flush()
    orchestrator.recognizeNext()

    const job = await rerun

    expect(job.status).toBe('completed')
    expect(job.results).toHaveLength(1)
    expect(job.results[0]?.documentId).toBe('b')
  })

  it('publishes recognizing, extracting and completed progress in order', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })
    const progress: BatchProcessingProgress[] = []

    await service.process([makeDocument('a'), makeDocument('b')], {
      onProgress: (event) => progress.push(event),
    })

    expect(progress.map((event) => event.phase)).toEqual([
      'recognizing',
      'extracting',
      'extracting',
      'recognizing',
      'extracting',
      'extracting',
      'completed',
    ])
    expect(progress.map((event) => event.progress)).toEqual([0, 0, 0.5, 0.5, 0.5, 1, 1])
    expect(progress.at(-1)).toEqual({
      phase: 'completed',
      progress: 1,
      completedCount: 2,
      totalCount: 2,
      succeededCount: 2,
      failedCount: 0,
      currentDocumentId: null,
    })
  })

  it('publishes the successful and failed counts as documents are processed', async () => {
    const orchestrator = new FakeOrchestrator({
      recognize: (document) => (document.id === 'b' ? ocrFailed(document) : recognized(document)),
    })
    const service = new BatchProcessingService({ orchestrator })
    const progress: BatchProcessingProgress[] = []

    await service.process([makeDocument('a'), makeDocument('b'), makeDocument('c')], {
      onProgress: (event) => progress.push(event),
    })

    const completedCounts = progress.map((event) => event.completedCount)
    expect(completedCounts).toEqual([0, 0, 1, 1, 2, 2, 2, 3, 3])
    expect(progress.at(-1)).toEqual({
      phase: 'completed',
      progress: 1,
      completedCount: 3,
      totalCount: 3,
      succeededCount: 2,
      failedCount: 1,
      currentDocumentId: null,
    })
  })

  it('names the current document while it is being recognized and analyzed', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator })
    const progress: BatchProcessingProgress[] = []

    await service.process([makeDocument('a')], {
      onProgress: (event) => progress.push(event),
    })

    expect(progress[0]).toMatchObject({ phase: 'recognizing', currentDocumentId: 'a' })
    expect(progress[1]).toMatchObject({ phase: 'extracting', currentDocumentId: 'a' })
  })

  it('re-analyzes a document from its OCR result instead of reusing cached sections', () => {
    const stale = [section('patientInfo')]
    const document: Document = { ...makeDocument('a'), sections: stale }

    // The layout mode is a per-run choice, so sections left over from a
    // previous run are not returned; the document has no OCR result here.
    expect(analyzeDocumentSections(document)).toEqual([])
  })

  it('returns no sections for a document without an OCR result', () => {
    expect(analyzeDocumentSections(makeDocument('a'))).toEqual([])
  })

  it('reconstructs the layout once per OCR result and mode', () => {
    const document = recognized(makeDocument('a'))

    const first = analyzeDocumentLayout(document, 'geometric')
    const second = analyzeDocumentLayout(document, 'geometric')
    const native = analyzeDocumentLayout(document, 'tesseract')

    expect(first).not.toBeNull()
    // The structural analysis and the field extraction share one reconstruction
    // of the same OCR result instead of running the layout algorithm twice.
    expect(second).toBe(first)
    expect(native).not.toBeNull()
    expect(native).not.toBe(first)
  })

  it('forwards a non-default engine to the orchestrator', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    await service.process([makeDocument('a')], { engineId: 'other' })

    expect(orchestrator.options).toEqual([{ preprocessingEnabled: true, engineId: 'other' }])
  })

  it('does not forward the default engine to the orchestrator', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    await service.process([makeDocument('a')], { engineId: 'tesseract' })

    expect(orchestrator.options).toEqual([{ preprocessingEnabled: true }])
  })

  it('loads the selected engine ahead of a batch', async () => {
    const orchestrator = new FakeOrchestrator()
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    await service.initializeEngine('other')

    expect(orchestrator.initializeEngineCalls).toEqual(['other'])
  })

  it('treats an orchestrator without an engine loader as ready', async () => {
    const orchestrator: BatchOCROrchestrator = {
      processDocuments: () => Promise.resolve([]),
      terminate: () => Promise.resolve(),
    }
    const service = new BatchProcessingService({ orchestrator, createJobId: () => 'job-1' })

    await expect(service.initializeEngine('other')).resolves.toBeUndefined()
  })

  describe('reprocessing a completed document', () => {
    /** Build a completed document that carries the derived state of a prior run. */
    function previouslyProcessed(): Document {
      return {
        ...recognized(makeDocument('a')),
        status: 'completed',
        sections: [section('patientInfo')],
        processingError: 'старая ошибка',
        extractionResult: makeExtractionResult({ fullName: 'Старое Имя' }),
        extractionSnapshot: emptyExtractionSnapshot(),
      }
    }

    it('replaces the previous result, snapshot and sections on a successful rerun', async () => {
      const previous = previouslyProcessed()
      const sections = [section('diagnosis')]
      const newResult = makeExtractionResult({ fullName: 'Новое Имя' })
      const newSnapshot = emptyExtractionSnapshot()
      const service = new BatchProcessingService({
        orchestrator: new FakeOrchestrator(),
        analyzeStructure: () => sections,
        extractFields: () => ({ result: newResult, snapshot: newSnapshot }),
      })

      const job = await service.process([previous])
      const document = job.documents[0]

      expect(job.results[0]?.status).toBe('completed')
      expect(document?.extractionResult).toBe(newResult)
      expect(document?.extractionSnapshot).toBe(newSnapshot)
      expect(document?.sections).toEqual(sections)
      expect(document?.processingError).toBeUndefined()
      // The document and its job result share the very same new result.
      expect(document?.extractionResult).toBe(job.results[0]?.extractionResult)
    })

    it('drops the previous state when the structural analysis fails', async () => {
      const previous = previouslyProcessed()
      const service = new BatchProcessingService({
        orchestrator: new FakeOrchestrator(),
        analyzeStructure: () => {
          throw new Error('structure analysis exploded')
        },
      })

      const job = await service.process([previous])
      const document = job.documents[0]
      const result = job.results[0]

      expect(result?.status).toBe('failed')
      expect(result?.errorMessage).toBe('structure analysis exploded')
      expect(result?.extractionResult).toEqual(
        createUpstreamFailureResult('structure analysis exploded'),
      )
      expect(document?.extractionResult).toBe(result?.extractionResult)
      expect(document?.extractionSnapshot).toBeUndefined()
      expect(document?.sections).toBeUndefined()
      expect(document?.processingError).toBe('structure analysis exploded')
      expect(toExtractionValues(document!.extractionResult!).fullName).toBeNull()
    })

    it('drops the previous state when the field extraction fails', async () => {
      const previous = previouslyProcessed()
      const service = new BatchProcessingService({
        orchestrator: new FakeOrchestrator(),
        analyzeStructure: () => [section('diagnosis')],
        extractFields: () => {
          throw new Error('extraction failed')
        },
      })

      const job = await service.process([previous])
      const document = job.documents[0]
      const result = job.results[0]

      expect(result?.status).toBe('failed')
      expect(result?.extractionResult).toEqual(createUpstreamFailureResult('extraction failed'))
      expect(document?.extractionResult).toBe(result?.extractionResult)
      expect(document?.extractionSnapshot).toBeUndefined()
      expect(document?.sections).toBeUndefined()
      expect(document?.processingError).toBe('extraction failed')
    })

    it('drops the previous state when OCR fails on a document without a recognition result', async () => {
      const previous: Document = {
        ...makeDocument('a'),
        status: 'completed',
        sections: [section('patientInfo')],
        processingError: 'старая ошибка',
        extractionResult: makeExtractionResult({ fullName: 'Старое Имя' }),
        extractionSnapshot: emptyExtractionSnapshot(),
      }
      const service = new BatchProcessingService({
        orchestrator: new FakeOrchestrator({ recognize: ocrFailed }),
      })

      const job = await service.process([previous])
      const document = job.documents[0]

      expect(job.results[0]?.status).toBe('failed')
      expect(document?.status).toBe('failed')
      expect(document?.extractionSnapshot).toBeUndefined()
      expect(document?.sections).toBeUndefined()
      expect(document?.processingError).toBeUndefined()
      expect(document?.extractionResult).toEqual(
        createUpstreamFailureResult('Не удалось распознать текст на этом изображении.'),
      )
      expect(document?.extractionResult).toBe(job.results[0]?.extractionResult)
    })
  })
})

/**
 * Regression coverage that the Excel extraction path and the diagnostic report
 * describe the same values for both OCR metadata paths.
 *
 * The fixtures use made-up names, phrases and numbers only. The two paths share
 * {@link describeTargetFields}, so a drift between the exported value and the
 * reported value would fail here.
 */
describe('BatchProcessingService diagnostic value sync', () => {
  /** Build one OCR block with explicit geometry. */
  function block(id: string, text: string, bounds: TextBounds, confidence = 90): TextBlock {
    return { id, text, bounds, confidence }
  }

  /** Fitted bottom-interface band placed under the clinical text. */
  const BAND = {
    rasterWidth: 2480,
    rasterHeight: 3508,
    xFrom: 0,
    xTo: 2480,
    intercept: 3300,
    slope: 0,
    sampleCount: 6,
    medianResidual: 1,
    maxResidual: 2,
    upperMedian: 200,
    lowerMedian: 35,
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

  /** Build a synthetic discharge with an optional clock line on the band. */
  function discharge(withBand: boolean, withEvidence: boolean): OCRDocument {
    const diagnosis = block(
      'v-diagnosis',
      withEvidence ? DIAGNOSIS_BODY : 'I48.0 Пароксизмальная фибрилляция предсердий',
      { x: 200, y: 600, width: 1400, height: 30 },
    )
    const blocks: TextBlock[] = [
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
      withEvidence ? { ...diagnosis, prefixRetry: RETRY_EVIDENCE } : diagnosis,
      block('h-history', 'Анамнез заболевания', { x: 200, y: 660, width: 600, height: 40 }, 95),
      block('v-history', 'Пациент болеет в течение 5 лет.', {
        x: 200,
        y: 720,
        width: 800,
        height: 30,
      }),
    ]

    if (withBand) {
      blocks.push(block('v-clock', '12:30', { x: 2200, y: 3350, width: 160, height: 30 }, 40))
    }

    return {
      imageWidth: 2480,
      imageHeight: 3508,
      text: blocks.map((entry) => entry.text).join('\n'),
      blocks,
      ...(withBand
        ? {
            preprocessing: {
              applied: true,
              steps: ['grayscale'],
              scale: 1,
              sourceRaster: { width: 2480, height: 3508 },
              analysisRaster: { width: 2480, height: 3508 },
              outputRaster: { width: 2480, height: 3508 },
              deskew: null,
              bottomInterfaceBand: { status: 'detected' as const, band: BAND, reason: null },
            },
          }
        : {}),
    }
  }

  /** Analyze a synthetic discharge through the real pipeline helpers. */
  function analyzed(id: string, ocrDocument: OCRDocument): Document {
    const base: Document = {
      id,
      image: imageSource(id),
      status: 'completed',
      ocrDocument,
    }
    const sections = analyzeDocumentSections(base)
    const withSections = { ...base, sections }
    const { result: extractionResult, snapshot: extractionSnapshot } = extractDocumentFields(
      withSections,
      sections,
    )
    return { ...withSections, extractionResult, extractionSnapshot }
  }

  /** Build a completed job over one analyzed document. */
  function jobOf(document: Document): ProcessingJob {
    return {
      id: 'job-1',
      status: 'completed',
      documents: [document],
      results: [
        {
          documentId: document.id,
          status: 'completed',
          extractionResult: document.extractionResult,
          extractionSnapshot: document.extractionSnapshot,
        },
      ],
    }
  }

  /** Report field values keyed by field key. */
  function reportedValues(document: Document): Record<string, string | null> {
    const service = new DiagnosticsService({
      applicationVersion: '9.9.9',
      applicationCommit: 'abc1234',
      now: () => new Date('2024-05-06T07:08:09.000Z'),
    })
    const values: Record<string, string | null> = {}
    for (const field of service.buildReport(jobOf(document)).documents[0]?.fields ?? []) {
      values[field.key] = field.value
    }
    return values
  }

  it('matches the report values to the exported values for the band path', () => {
    const document = analyzed('band', discharge(true, false))
    const values = reportedValues(document)
    const exported = toExtractionValues(document.extractionResult!)

    expect(values.medicalHistory).toBe(exported.medicalHistory)
    expect(values.medicalHistory).not.toContain('12:30')
    expect(values.fullName).toBe(exported.fullName)
    expect(values.inpatientDays).toBe(String(exported.inpatientDays))
    expect(values.atrialFibrillationType).toBe(exported.atrialFibrillationType)
  })

  it('matches the report values to the exported values for the retry path', () => {
    const document = analyzed('retry', discharge(false, true))
    const values = reportedValues(document)
    const exported = toExtractionValues(document.extractionResult!)

    expect(values.atrialFibrillationType).toBe(
      'I48.1 Персистирующая форма атипичного трепетания предсердий',
    )
    expect(values.atrialFibrillationType).toBe(exported.atrialFibrillationType)
    expect(values.medicalHistory).toBe(exported.medicalHistory)
    expect(values.fullName).toBe(exported.fullName)
    expect(values.inpatientDays).toBe(String(exported.inpatientDays))
  })
})
