// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type {
  BatchProcessor,
  BatchProcessingProgress,
  ProcessBatchOptions,
} from '@/application/services/BatchProcessingService.ts'
import type { BatchUploadResult } from '@/application/types/BatchUploadResult.ts'
import { DEFAULT_PROCESSING_ERROR_MESSAGE } from '@/app/state/batchState.ts'
import { useBatchState } from '@/app/state/useBatchState.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import type { RejectedFile } from '@/shared/types/upload.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** Build a document that wraps the given file. */
function documentFrom(file: File): Document {
  return {
    id: `doc-${file.name}`,
    image: {
      id: `img-${file.name}`,
      name: file.name,
      blob: file,
      width: 800,
      height: 600,
      mimeType: 'image/png',
    },
    status: 'uploaded',
  }
}

/** Build a rejected-file entry with the given name. */
function rejectedFile(fileName: string): RejectedFile {
  return { fileName, errorCode: 'unsupported_format', reason: 'Неподдерживаемый формат' }
}

/** Build a valid-looking file handle; only the name is used by the fakes. */
function file(name: string): File {
  return new File([name], name, { type: 'image/png' })
}

/** Service stub that accepts every file and reports the given rejections. */
function acceptingService(
  rejected: readonly RejectedFile[] = [],
): (files: readonly File[]) => Promise<BatchUploadResult> {
  return (files) => Promise.resolve({ documents: files.map(documentFrom), rejected })
}

/** Flush the microtask queue so a fire-and-forget `addFiles` settles. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** Build a completed job over the given documents. */
function completedJob(documents: readonly Document[]): ProcessingJob {
  return {
    id: 'job-1',
    documents,
    status: 'completed',
    results: documents.map((document) => ({ documentId: document.id, status: 'completed' })),
  }
}

/** A processor that never runs, for tests that do not start a batch. */
const idleProcessor: BatchProcessor = {
  process: () => Promise.resolve(completedJob([])),
  cancel: () => undefined,
}

/** Options accepted by {@link renderBatchState}. */
interface RenderBatchStateOptions {
  readonly createDocuments?: (files: readonly File[]) => Promise<BatchUploadResult>
  readonly batchProcessor?: BatchProcessor
}

/**
 * Render {@link useBatchState} with an explicit test composition.
 *
 * The processor is an injected port, so the hook never builds a production
 * service in tests. A test overrides only the port it exercises.
 */
function renderBatchState(options: RenderBatchStateOptions = {}) {
  return renderHook(() =>
    useBatchState({
      createDocuments: options.createDocuments,
      batchProcessor: options.batchProcessor ?? idleProcessor,
    }),
  )
}

/**
 * Build a processor stub that resolves with the given job.
 *
 * The mock is returned separately so tests can assert on it without taking an
 * unbound reference to the object's `process` method.
 */
function resolvingProcessor(job: ProcessingJob): {
  readonly processor: BatchProcessor
  readonly process: ReturnType<typeof vi.fn>
  readonly cancel: ReturnType<typeof vi.fn>
} {
  const process = vi.fn<
    (documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>
  >(() => Promise.resolve(job))
  const cancel = vi.fn()
  return { processor: { process, cancel }, process, cancel }
}

/**
 * Build a processor stub whose runs stay pending until the test resolves them.
 *
 * Every call to `process` returns a fresh promise, so a test can start a run,
 * observe the intermediate state and only then decide how the run finishes.
 */
function deferredProcessor(): {
  readonly processor: BatchProcessor
  readonly process: ReturnType<typeof vi.fn>
  readonly cancel: ReturnType<typeof vi.fn>
  readonly resolveNext: (job: ProcessingJob) => void
} {
  const resolvers: ((job: ProcessingJob) => void)[] = []
  const process = vi.fn(
    () =>
      new Promise<ProcessingJob>((resolve) => {
        resolvers.push(resolve)
      }),
  )
  const cancel = vi.fn()
  return {
    processor: { process, cancel },
    process,
    cancel,
    resolveNext: (job) => resolvers.shift()?.(job),
  }
}

describe('useBatchState', () => {
  it('starts empty and unlocked', () => {
    const { result } = renderBatchState({ createDocuments: acceptingService() })

    expect(result.current.documents).toEqual([])
    expect(result.current.rejected).toEqual([])
    expect(result.current.isProcessingStarted).toBe(false)
    expect(result.current.job).toBeNull()
    expect(result.current.processingError).toBeNull()
    expect(result.current.processingProgress).toBeNull()
    expect(result.current.layoutMode).toBe(true)
  })

  it('toggles the layout mode through its action', () => {
    const { result } = renderBatchState({ createDocuments: acceptingService() })

    act(() => {
      result.current.setLayoutMode(true)
    })
    expect(result.current.layoutMode).toBe(true)

    act(() => {
      result.current.setLayoutMode(false)
    })
    expect(result.current.layoutMode).toBe(false)
  })

  it('appends accepted files to the batch', async () => {
    const createDocuments = vi.fn(acceptingService())
    const { result } = renderBatchState({ createDocuments })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    expect(result.current.documents[0]?.image.name).toBe('a.png')
    expect(createDocuments).toHaveBeenCalledTimes(1)
  })

  it('appends a second selection to the first', async () => {
    const { result } = renderBatchState({ createDocuments: acceptingService() })

    act(() => {
      result.current.addFiles([file('a.png'), file('b.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(2))

    act(() => {
      result.current.addFiles([file('c.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(3))

    expect(result.current.documents.map((document) => document.image.name)).toEqual([
      'a.png',
      'b.png',
      'c.png',
    ])
  })

  it('keeps the rejections reported by the service', async () => {
    const rejected = rejectedFile('bad.gif')
    const { result } = renderBatchState({ createDocuments: acceptingService([rejected]) })

    act(() => {
      result.current.addFiles([file('bad.gif')])
    })
    await waitFor(() => expect(result.current.rejected).toHaveLength(1))

    expect(result.current.rejected[0]).toBe(rejected)
  })

  it('removes a single document', async () => {
    const { result } = renderBatchState({ createDocuments: acceptingService() })

    act(() => {
      result.current.addFiles([file('a.png'), file('b.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(2))

    act(() => {
      result.current.removeDocument('doc-a.png')
    })

    expect(result.current.documents.map((document) => document.image.name)).toEqual(['b.png'])
  })

  it('clears documents and rejections together', async () => {
    const { result } = renderBatchState({
      createDocuments: acceptingService([rejectedFile('bad.gif')]),
    })

    act(() => {
      result.current.addFiles([file('a.png'), file('bad.gif')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(2))

    act(() => {
      result.current.clearBatch()
    })

    expect(result.current.documents).toEqual([])
    expect(result.current.rejected).toEqual([])
  })

  it('does not call the service while the batch is frozen', async () => {
    const createDocuments = vi.fn(acceptingService())
    const { result } = renderBatchState({ createDocuments })

    act(() => {
      result.current.setProcessingStarted(true)
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await flush()

    expect(createDocuments).not.toHaveBeenCalled()
    expect(result.current.documents).toEqual([])
  })

  it('accepts files again after processing stops', async () => {
    const createDocuments = vi.fn(acceptingService())
    const { result } = renderBatchState({ createDocuments })

    act(() => {
      result.current.setProcessingStarted(true)
    })
    act(() => {
      result.current.addFiles([file('blocked.png')])
    })
    await flush()
    expect(result.current.documents).toEqual([])

    act(() => {
      result.current.setProcessingStarted(false)
    })
    act(() => {
      result.current.addFiles([file('allowed.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    expect(result.current.documents[0]?.image.name).toBe('allowed.png')
  })

  it('blocks removing files while processing has started', async () => {
    const { result } = renderBatchState({ createDocuments: acceptingService() })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.setProcessingStarted(true)
    })
    act(() => {
      result.current.removeDocument('doc-a.png')
      result.current.clearBatch()
    })

    expect(result.current.documents).toHaveLength(1)
  })

  it('does not repopulate the batch when a pending selection resolves after clearing', async () => {
    const pending: ((result: BatchUploadResult) => void)[] = []
    const createDocuments = vi.fn(
      () =>
        new Promise<BatchUploadResult>((resolve) => {
          pending.push(resolve)
        }),
    )
    const { result } = renderBatchState({ createDocuments })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(createDocuments).toHaveBeenCalledTimes(1))

    act(() => {
      result.current.clearBatch()
    })

    await act(async () => {
      pending[0]?.({ documents: [documentFrom(file('a.png'))], rejected: [] })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(result.current.documents).toEqual([])
    expect(result.current.rejected).toEqual([])
  })

  it('leaves the batch untouched when the service fails unexpectedly', async () => {
    const createDocuments = vi.fn(() => Promise.reject(new Error('boom')))
    const { result } = renderBatchState({ createDocuments })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await flush()

    expect(result.current.documents).toEqual([])
    expect(result.current.rejected).toEqual([])
  })

  it('forwards the fixed engine and preprocessing settings to the processor', async () => {
    const document = documentFrom(file('a.png'))
    const { processor, process } = resolvingProcessor(completedJob([document]))
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(process).toHaveBeenCalledTimes(1))

    expect(process.mock.calls[0]?.[1]).toMatchObject({
      preprocessingEnabled: true,
      engineId: 'paddleocr',
    })
  })

  it('forwards the default native tesseract layout mode to the processor', async () => {
    const document = documentFrom(file('a.png'))
    const { processor, process } = resolvingProcessor(completedJob([document]))
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(process).toHaveBeenCalledTimes(1))

    expect(process.mock.calls[0]?.[1]).toMatchObject({ layoutMode: 'tesseract' })
  })

  it('forwards the native tesseract layout mode to the processor', async () => {
    const document = documentFrom(file('a.png'))
    const { processor, process } = resolvingProcessor(completedJob([document]))
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.setLayoutMode(true)
    })
    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(process).toHaveBeenCalledTimes(1))

    expect(process.mock.calls[0]?.[1]).toMatchObject({ layoutMode: 'tesseract' })
  })

  it('forwards the fixed settings to every run of the same batch', async () => {
    const document = documentFrom(file('a.png'))
    let resolveRun: (job: ProcessingJob) => void = () => undefined
    const process = vi.fn<
      (documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>
    >(
      () =>
        new Promise<ProcessingJob>((resolve) => {
          resolveRun = resolve
        }),
    )
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(process).toHaveBeenCalledTimes(1))

    expect(process.mock.calls[0]?.[1]).toMatchObject({
      preprocessingEnabled: true,
      engineId: 'paddleocr',
    })

    act(() => {
      resolveRun(completedJob([document]))
    })

    await waitFor(() => expect(result.current.isProcessingStarted).toBe(false))

    // Clearing and re-adding the batch does not change the fixed settings.
    act(() => {
      result.current.clearBatch()
    })
    act(() => {
      result.current.addFiles([file('b.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(process).toHaveBeenCalledTimes(2))

    expect(process.mock.calls[1]?.[1]).toMatchObject({
      preprocessingEnabled: true,
      engineId: 'paddleocr',
    })
  })

  it('runs the batch through the processor and applies the resulting job', async () => {
    const processed: Document = { ...documentFrom(file('a.png')), status: 'completed' }
    const { processor, process } = resolvingProcessor(completedJob([processed]))
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).not.toBeNull())

    expect(process).toHaveBeenCalledTimes(1)
    expect(result.current.documents).toEqual([processed])
    // The run has settled, so the batch is unfrozen again.
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('freezes the batch while a run is in flight and unfreezes it afterwards', async () => {
    let resolveRun: (job: ProcessingJob) => void = () => undefined
    const process = vi.fn(
      (): Promise<ProcessingJob> =>
        new Promise<ProcessingJob>((resolve) => {
          resolveRun = resolve
        }),
    )
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(true))

    act(() => {
      resolveRun(completedJob([documentFrom(file('a.png'))]))
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(false))
  })

  it('publishes the processing progress while the batch runs', async () => {
    const document = documentFrom(file('a.png'))
    const progress: BatchProcessingProgress = {
      phase: 'extracting',
      progress: 0.5,
      completedCount: 1,
      totalCount: 2,
      succeededCount: 1,
      failedCount: 0,
      currentDocumentId: 'doc-a.png',
    }
    const process = vi.fn(
      (_documents: readonly Document[], options?: ProcessBatchOptions): Promise<ProcessingJob> => {
        options?.onProgress?.(progress)
        return Promise.resolve(completedJob([document]))
      },
    )
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).not.toBeNull())

    expect(result.current.processingProgress).toEqual(progress)
  })

  it('does not start processing an empty batch', async () => {
    const { processor, process } = resolvingProcessor(completedJob([]))
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.startProcessing()
    })
    await flush()

    expect(process).not.toHaveBeenCalled()
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('does not start a second run while a batch is already being processed', async () => {
    const { processor, process } = resolvingProcessor(completedJob([documentFrom(file('a.png'))]))
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).not.toBeNull())

    expect(process).toHaveBeenCalledTimes(1)
  })
  it('cancels a run in flight and unfreezes the batch without applying the partial job', async () => {
    const { processor, cancel, resolveNext } = deferredProcessor()
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(true))

    act(() => {
      result.current.cancelProcessing()
    })
    expect(cancel).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveNext({
        id: 'job-1',
        documents: [],
        status: 'failed',
        results: [],
        errorMessage: 'Распознавание было прервано.',
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => expect(result.current.isProcessingStarted).toBe(false))
    expect(result.current.job).toBeNull()
    expect(result.current.processingProgress).toBeNull()
    expect(result.current.documents.map((document) => document.image.name)).toEqual(['a.png'])
  })

  it('does nothing when cancelling before a run has started', async () => {
    const { processor, cancel } = deferredProcessor()
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.cancelProcessing()
    })

    expect(cancel).not.toHaveBeenCalled()
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('tolerates repeated cancellation of the same run', async () => {
    const { processor, resolveNext } = deferredProcessor()
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(true))

    act(() => {
      result.current.cancelProcessing()
      result.current.cancelProcessing()
    })

    await act(async () => {
      resolveNext({ id: 'job-1', documents: [], status: 'failed', results: [] })
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => expect(result.current.isProcessingStarted).toBe(false))
    expect(result.current.job).toBeNull()
  })

  it('allows a new run after a cancelled one', async () => {
    const { processor, process, resolveNext } = deferredProcessor()
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(true))

    act(() => {
      result.current.cancelProcessing()
    })
    await act(async () => {
      resolveNext({ id: 'job-1', documents: [], status: 'failed', results: [] })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(false))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(process).toHaveBeenCalledTimes(2))

    await act(async () => {
      resolveNext(completedJob([documentFrom(file('a.png'))]))
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => expect(result.current.job).not.toBeNull())
  })

  it('runs the batch again after the previous run has settled', async () => {
    const first = completedJob([{ ...documentFrom(file('a.png')), status: 'completed' }])
    const second = completedJob([{ ...documentFrom(file('a.png')), status: 'completed' }])
    const process = vi
      .fn<
        (documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>
      >()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).toBe(first))
    expect(result.current.isProcessingStarted).toBe(false)

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).toBe(second))

    // The second run replaces the previous job and is not blocked by the
    // settled first run.
    expect(process).toHaveBeenCalledTimes(2)
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('unfreezes the batch after a run whose whole job failed', async () => {
    const failedDocument: Document = {
      ...documentFrom(file('a.png')),
      status: 'failed',
      processingError: 'boom',
    }
    const failedJob: ProcessingJob = {
      id: 'job-1',
      documents: [failedDocument],
      status: 'failed',
      results: [{ documentId: failedDocument.id, status: 'failed', errorMessage: 'boom' }],
    }
    const { processor } = resolvingProcessor(failedJob)
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job?.status).toBe('failed'))

    // A failed run still releases the batch so it can be edited or retried.
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('unfreezes the batch when the processor rejects unexpectedly', async () => {
    const process = vi.fn<
      (documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>
    >(() => Promise.reject(new Error('boom')))
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await flush()

    // The rejection leaves the batch untouched but must not leave it frozen.
    expect(process).toHaveBeenCalledTimes(1)
    expect(result.current.job).toBeNull()
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('clears the settled job when the batch is edited after the run', async () => {
    const processed: Document = { ...documentFrom(file('a.png')), status: 'completed' }
    const { processor } = resolvingProcessor(completedJob([processed]))
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).not.toBeNull())
    expect(result.current.isProcessingStarted).toBe(false)

    act(() => {
      result.current.removeDocument('doc-a.png')
    })

    expect(result.current.job).toBeNull()
    expect(result.current.documents).toEqual([])
  })

  it('surfaces the whole-batch failure message of a failed job', async () => {
    const failedDocument: Document = {
      ...documentFrom(file('a.png')),
      status: 'failed',
      processingError: 'Движок OCR не запустился',
    }
    const failedJob: ProcessingJob = {
      id: 'job-1',
      documents: [failedDocument],
      status: 'failed',
      results: [{ documentId: failedDocument.id, status: 'failed', errorMessage: 'boom' }],
      errorMessage: 'Движок OCR не запустился',
    }
    const { processor } = resolvingProcessor(failedJob)
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.processingError).not.toBeNull())

    expect(result.current.processingError).toBe('Движок OCR не запустился')
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('falls back to the default message when a failed job carries no reason', async () => {
    const failedJob: ProcessingJob = {
      id: 'job-1',
      documents: [],
      status: 'failed',
      results: [],
    }
    const { processor } = resolvingProcessor(failedJob)
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.processingError).not.toBeNull())

    expect(result.current.processingError).toBe(DEFAULT_PROCESSING_ERROR_MESSAGE)
    // The failed job did not carry documents, so the batch is still retryable.
    expect(result.current.documents).toHaveLength(1)
  })

  it('does not surface a whole-batch error for a completed job with failed documents', async () => {
    const failedDocument: Document = {
      ...documentFrom(file('a.png')),
      status: 'failed',
      processingError: 'boom',
    }
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [failedDocument],
      status: 'completed',
      results: [{ documentId: failedDocument.id, status: 'failed', errorMessage: 'boom' }],
    }
    const { processor } = resolvingProcessor(job)
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).not.toBeNull())

    expect(result.current.job?.status).toBe('completed')
    expect(result.current.processingError).toBeNull()
  })

  it('fails the progress and shows a general error when the processor rejects', async () => {
    const process = vi.fn<
      (documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>
    >(() => Promise.reject(new Error('boom')))
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.processingError).not.toBeNull())

    expect(result.current.processingError).toBe(DEFAULT_PROCESSING_ERROR_MESSAGE)
    expect(result.current.processingProgress?.phase).toBe('failed')
    // The rejection must not leave the interface stuck in the processing state.
    expect(result.current.isProcessingStarted).toBe(false)
  })

  it('clears the error when the batch is run again', async () => {
    const failedJob: ProcessingJob = {
      id: 'job-failed',
      documents: [],
      status: 'failed',
      results: [],
      errorMessage: 'boom',
    }
    const successJob = completedJob([{ ...documentFrom(file('a.png')), status: 'completed' }])
    const process = vi
      .fn<
        (documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>
      >()
      .mockResolvedValueOnce(failedJob)
      .mockResolvedValueOnce(successJob)
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.processingError).toBe('boom'))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).toBe(successJob))

    expect(result.current.processingError).toBeNull()
  })

  it('clears the whole-batch error when the batch is edited after a failure', async () => {
    const failedJob: ProcessingJob = {
      id: 'job-failed',
      documents: [{ ...documentFrom(file('a.png')), status: 'failed' }],
      status: 'failed',
      results: [{ documentId: 'doc-a.png', status: 'failed', errorMessage: 'boom' }],
      errorMessage: 'boom',
    }
    const { processor } = resolvingProcessor(failedJob)
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.processingError).toBe('boom'))

    act(() => {
      result.current.removeDocument('doc-a.png')
    })

    expect(result.current.processingError).toBeNull()
    expect(result.current.documents).toEqual([])
  })

  it('re-runs the whole batch after a partial whole-batch failure', async () => {
    const first = documentFrom(file('a.png'))
    const second = documentFrom(file('b.png'))
    const processedFirst: Document = { ...first, status: 'completed' }
    const failedJob: ProcessingJob = {
      id: 'job-failed',
      documents: [processedFirst],
      status: 'failed',
      results: [{ documentId: first.id, status: 'completed' }],
      errorMessage: 'boom',
    }
    const successJob = completedJob([
      { ...first, status: 'completed' },
      { ...second, status: 'completed' },
    ])
    const process = vi
      .fn<
        (documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>
      >()
      .mockResolvedValueOnce(failedJob)
      .mockResolvedValueOnce(successJob)
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png'), file('b.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(2))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.processingError).toBe('boom'))

    // The unprocessed document was not dropped from the batch.
    expect(result.current.documents.map((document) => document.image.name)).toEqual([
      'a.png',
      'b.png',
    ])

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(process).toHaveBeenCalledTimes(2))

    // The retry processes the whole batch, not just the surviving subset.
    expect(process.mock.calls[1]?.[0].map((document) => document.image.name)).toEqual([
      'a.png',
      'b.png',
    ])
  })

  it('publishes the progress events of a run in order and keeps the latest one', async () => {
    const documents = [documentFrom(file('a.png')), documentFrom(file('b.png'))]
    const first: BatchProcessingProgress = {
      phase: 'recognizing',
      progress: 0,
      completedCount: 0,
      totalCount: 2,
      succeededCount: 0,
      failedCount: 0,
      currentDocumentId: 'doc-a.png',
    }
    const second: BatchProcessingProgress = {
      phase: 'extracting',
      progress: 0.5,
      completedCount: 1,
      totalCount: 2,
      succeededCount: 1,
      failedCount: 0,
      currentDocumentId: 'doc-b.png',
    }
    const process = vi.fn(
      (_documents: readonly Document[], options?: ProcessBatchOptions): Promise<ProcessingJob> => {
        options?.onProgress?.(first)
        options?.onProgress?.(second)
        return Promise.resolve(completedJob(documents))
      },
    )
    const processor: BatchProcessor = { process, cancel: vi.fn() }
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png'), file('b.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(2))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.job).not.toBeNull())

    expect(result.current.processingProgress).toBe(second)
  })

  it('accepts new files again after a cancelled run', async () => {
    const { processor, resolveNext } = deferredProcessor()
    const { result } = renderBatchState({
      createDocuments: acceptingService(),
      batchProcessor: processor,
    })

    act(() => {
      result.current.addFiles([file('a.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(1))

    act(() => {
      result.current.startProcessing()
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(true))

    act(() => {
      result.current.cancelProcessing()
    })
    await act(async () => {
      resolveNext({ id: 'job-1', documents: [], status: 'failed', results: [] })
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => expect(result.current.isProcessingStarted).toBe(false))

    act(() => {
      result.current.addFiles([file('b.png')])
    })
    await waitFor(() => expect(result.current.documents).toHaveLength(2))
    expect(result.current.documents.map((document) => document.image.name)).toEqual([
      'a.png',
      'b.png',
    ])
  })
})
