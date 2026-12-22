import { describe, expect, it } from 'vitest'

import {
  batchReducer,
  DEFAULT_PROCESSING_ERROR_MESSAGE,
  initialBatchState,
  normalizeProcessingError,
  type BatchState,
} from '@/app/state/batchState.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import type { RejectedFile } from '@/shared/types/upload.ts'

/** Build a document without going through the upload service. */
function makeDocument(id: string): Document {
  return {
    id,
    image: {
      id: `${id}-image`,
      name: `${id}.png`,
      blob: new Blob([id]),
      width: 800,
      height: 600,
      mimeType: 'image/png',
    },
    status: 'uploaded',
  }
}

/** Build a rejected-file entry with the given name. */
function makeRejected(fileName: string): RejectedFile {
  return { fileName, errorCode: 'unsupported_format', reason: 'Неподдерживаемый формат' }
}

/** Build a state that already contains the given documents and rejections. */
function stateWith(
  documents: readonly Document[] = [],
  rejected: readonly RejectedFile[] = [],
  isProcessingStarted = false,
  job: ProcessingJob | null = null,
  processingError: string | null = null,
  layoutMode = false,
): BatchState {
  return {
    documents,
    rejected,
    isProcessingStarted,
    job,
    processingError,
    layoutMode,
  }
}

describe('batchReducer', () => {
  it('starts empty and unlocked', () => {
    expect(initialBatchState).toEqual({
      documents: [],
      rejected: [],
      isProcessingStarted: false,
      job: null,
      processingError: null,
      layoutMode: true,
    })
  })

  it('adds accepted documents and rejections to an empty batch', () => {
    const document = makeDocument('a')
    const rejected = makeRejected('bad.gif')

    const next = batchReducer(initialBatchState, {
      type: 'addFiles',
      documents: [document],
      rejected: [rejected],
    })

    expect(next.documents).toEqual([document])
    expect(next.rejected).toEqual([rejected])
  })

  it('appends a second selection instead of replacing the first', () => {
    const first = makeDocument('a')
    const second = makeDocument('b')
    const firstRejected = makeRejected('one.gif')
    const secondRejected = makeRejected('two.gif')

    const afterFirst = batchReducer(initialBatchState, {
      type: 'addFiles',
      documents: [first],
      rejected: [firstRejected],
    })
    const afterSecond = batchReducer(afterFirst, {
      type: 'addFiles',
      documents: [second],
      rejected: [secondRejected],
    })

    expect(afterSecond.documents).toEqual([first, second])
    expect(afterSecond.rejected).toEqual([firstRejected, secondRejected])
  })

  it('returns the same state for an empty add', () => {
    const next = batchReducer(initialBatchState, {
      type: 'addFiles',
      documents: [],
      rejected: [],
    })

    expect(next).toBe(initialBatchState)
  })

  it('removes only the requested document and keeps the order', () => {
    const first = makeDocument('a')
    const second = makeDocument('b')
    const third = makeDocument('c')
    const state = stateWith([first, second, third])

    const next = batchReducer(state, { type: 'removeDocument', documentId: 'b' })

    expect(next.documents).toEqual([first, third])
  })

  it('returns the same state when the document is unknown', () => {
    const state = stateWith([makeDocument('a')])

    const next = batchReducer(state, { type: 'removeDocument', documentId: 'missing' })

    expect(next).toBe(state)
  })

  it('removes only the requested rejection and keeps the rest', () => {
    const first = makeRejected('one.gif')
    const second = makeRejected('two.gif')
    const state = stateWith([], [first, second])

    const next = batchReducer(state, { type: 'removeRejected', rejectedFile: first })

    expect(next.rejected).toEqual([second])
  })

  it('returns the same state when the rejection is unknown', () => {
    const state = stateWith([], [makeRejected('one.gif')])

    const next = batchReducer(state, {
      type: 'removeRejected',
      rejectedFile: makeRejected('other.gif'),
    })

    expect(next).toBe(state)
  })

  it('removes a rejection matched by value even from a different instance', () => {
    const stored = makeRejected('bad.gif')
    const state = stateWith([], [stored])

    const next = batchReducer(state, {
      type: 'removeRejected',
      rejectedFile: { ...stored },
    })

    expect(next.rejected).toEqual([])
  })

  it('clears both documents and rejections', () => {
    const state = stateWith([makeDocument('a')], [makeRejected('bad.gif')])

    const next = batchReducer(state, { type: 'clearBatch' })

    expect(next.documents).toEqual([])
    expect(next.rejected).toEqual([])
  })

  it('returns the same state when clearing an empty batch', () => {
    const next = batchReducer(initialBatchState, { type: 'clearBatch' })

    expect(next).toBe(initialBatchState)
  })

  it('ignores every mutation once processing has started', () => {
    const document = makeDocument('a')
    const rejected = makeRejected('bad.gif')
    const locked = stateWith([document], [rejected], true)

    expect(
      batchReducer(locked, { type: 'addFiles', documents: [makeDocument('b')], rejected: [] }),
    ).toBe(locked)
    expect(batchReducer(locked, { type: 'removeDocument', documentId: 'a' })).toBe(locked)
    expect(batchReducer(locked, { type: 'removeRejected', rejectedFile: rejected })).toBe(locked)
    expect(batchReducer(locked, { type: 'clearBatch' })).toBe(locked)
  })

  it('toggles the processing flag and is stable for the same value', () => {
    const started = batchReducer(initialBatchState, {
      type: 'setProcessingStarted',
      isProcessingStarted: true,
    })
    expect(started.isProcessingStarted).toBe(true)

    const again = batchReducer(started, {
      type: 'setProcessingStarted',
      isProcessingStarted: true,
    })
    expect(again).toBe(started)
  })

  it('stores the processing job and adopts its processed documents', () => {
    const document = makeDocument('a')
    const processed: Document = { ...document, status: 'completed' }
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [processed],
      status: 'completed',
      results: [{ documentId: 'a', status: 'completed' }],
    }
    const state = stateWith([document], [], true)

    const next = batchReducer(state, { type: 'setJob', job })

    expect(next.job).toBe(job)
    expect(next.documents).toEqual([processed])
    expect(next.isProcessingStarted).toBe(true)
  })

  it('is referentially stable when the same job is applied again', () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [makeDocument('a')],
      status: 'completed',
      results: [{ documentId: 'a', status: 'completed' }],
    }
    const state = stateWith(job.documents, [], true, job)

    expect(batchReducer(state, { type: 'setJob', job })).toBe(state)
  })

  it('clears the job without touching the documents', () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [makeDocument('a')],
      status: 'completed',
      results: [{ documentId: 'a', status: 'completed' }],
    }
    const state = stateWith(job.documents, [], true, job)

    const next = batchReducer(state, { type: 'setJob', job: null })

    expect(next.job).toBeNull()
    expect(next.documents).toEqual(job.documents)
  })

  it('drops a stale job when the batch is modified', () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [makeDocument('a')],
      status: 'completed',
      results: [{ documentId: 'a', status: 'completed' }],
    }
    const state = stateWith(job.documents, [], false, job)

    const next = batchReducer(state, {
      type: 'addFiles',
      documents: [makeDocument('b')],
      rejected: [],
    })

    expect(next.job).toBeNull()
  })

  it('surfaces the reason of a whole-batch failure', () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [],
      status: 'failed',
      results: [],
      errorMessage: 'Движок OCR не запустился',
    }
    const state = stateWith([makeDocument('a')], [], true)

    const next = batchReducer(state, { type: 'setJob', job })

    expect(next.processingError).toBe('Движок OCR не запустился')
    // The failed job keeps the original documents, so the batch can be retried.
    expect(next.documents).toEqual([makeDocument('a')])
  })

  it('falls back to the default message when the failed job carries no reason', () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [],
      status: 'failed',
      results: [],
    }
    const state = stateWith([makeDocument('a')], [], true)

    const next = batchReducer(state, { type: 'setJob', job })

    expect(next.processingError).toBe(DEFAULT_PROCESSING_ERROR_MESSAGE)
  })

  it('keeps the unprocessed documents when a failed job returns a partial batch', () => {
    const first = makeDocument('a')
    const second = makeDocument('b')
    const third = makeDocument('c')
    const processedFirst: Document = { ...first, status: 'completed' }
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [processedFirst],
      status: 'failed',
      results: [{ documentId: 'a', status: 'completed' }],
      errorMessage: 'boom',
    }
    const state = stateWith([first, second, third], [], true)

    const next = batchReducer(state, { type: 'setJob', job })

    // The already processed document keeps its result, the rest stay in place
    // so a retry covers the whole batch.
    expect(next.documents).toEqual([processedFirst, second, third])
    expect(next.processingError).toBe('boom')
  })

  it('does not surface an error for a completed job with failed documents', () => {
    const job: ProcessingJob = {
      id: 'job-1',
      documents: [makeDocument('a')],
      status: 'completed',
      results: [{ documentId: 'a', status: 'failed', errorMessage: 'boom' }],
    }
    const state = stateWith([makeDocument('a')], [], true, null, 'старая ошибка')

    const next = batchReducer(state, { type: 'setJob', job })

    expect(next.processingError).toBeNull()
  })

  it('clears the whole-batch error when the batch is modified', () => {
    const state = stateWith([makeDocument('a')], [], false, null, 'старая ошибка')

    const next = batchReducer(state, {
      type: 'addFiles',
      documents: [makeDocument('b')],
      rejected: [],
    })

    expect(next.processingError).toBeNull()
  })

  it('clears the whole-batch error when a document is removed', () => {
    const state = stateWith([makeDocument('a')], [], false, null, 'старая ошибка')

    const next = batchReducer(state, { type: 'removeDocument', documentId: 'a' })

    expect(next.processingError).toBeNull()
  })

  it('clears the whole-batch error when a rejection is removed', () => {
    const rejected = makeRejected('bad.gif')
    const state = stateWith([], [rejected], false, null, 'старая ошибка')

    const next = batchReducer(state, { type: 'removeRejected', rejectedFile: rejected })

    expect(next.processingError).toBeNull()
  })

  it('clears the whole-batch error when the batch is cleared', () => {
    const state = stateWith([makeDocument('a')], [], false, null, 'старая ошибка')

    const next = batchReducer(state, { type: 'clearBatch' })

    expect(next.processingError).toBeNull()
  })

  it('sets and clears the whole-batch error through its own action', () => {
    const failed = batchReducer(initialBatchState, {
      type: 'setProcessingError',
      message: 'boom',
    })
    expect(failed.processingError).toBe('boom')

    const again = batchReducer(failed, { type: 'setProcessingError', message: 'boom' })
    expect(again).toBe(failed)

    const cleared = batchReducer(failed, { type: 'setProcessingError', message: null })
    expect(cleared.processingError).toBeNull()
  })

  it('normalizes a blank or missing failure reason', () => {
    expect(normalizeProcessingError(undefined)).toBe(DEFAULT_PROCESSING_ERROR_MESSAGE)
    expect(normalizeProcessingError('   ')).toBe(DEFAULT_PROCESSING_ERROR_MESSAGE)
    expect(normalizeProcessingError('  причина  ')).toBe('причина')
  })

  it('toggles the layout mode and is stable for the same value', () => {
    const enabled = batchReducer(initialBatchState, { type: 'setLayoutMode', enabled: true })
    expect(enabled.layoutMode).toBe(true)

    const again = batchReducer(enabled, { type: 'setLayoutMode', enabled: true })
    expect(again).toBe(enabled)

    const disabled = batchReducer(enabled, { type: 'setLayoutMode', enabled: false })
    expect(disabled.layoutMode).toBe(false)
  })

  it('applies a layout-mode change while a run is in flight', () => {
    const state = stateWith([], [], true)

    const next = batchReducer(state, { type: 'setLayoutMode', enabled: true })

    expect(next).not.toBe(state)
    expect(next.layoutMode).toBe(true)
  })

  it('keeps the layout mode across batch edits, removals and a clear', () => {
    const enabled = batchReducer(initialBatchState, { type: 'setLayoutMode', enabled: true })
    const document = makeDocument('a')
    const rejected = makeRejected('bad.gif')
    const withFiles = batchReducer(enabled, {
      type: 'addFiles',
      documents: [document, makeDocument('b')],
      rejected: [rejected],
    })
    expect(withFiles.layoutMode).toBe(true)

    const afterRemoveDocument = batchReducer(withFiles, {
      type: 'removeDocument',
      documentId: 'a',
    })
    expect(afterRemoveDocument.layoutMode).toBe(true)

    const afterRemoveRejected = batchReducer(withFiles, {
      type: 'removeRejected',
      rejectedFile: rejected,
    })
    expect(afterRemoveRejected.layoutMode).toBe(true)

    const cleared = batchReducer(withFiles, { type: 'clearBatch' })
    expect(cleared.layoutMode).toBe(true)
    expect(cleared.documents).toEqual([])
  })

  it('keeps the layout mode when a run starts', () => {
    const enabled = batchReducer(initialBatchState, { type: 'setLayoutMode', enabled: true })

    const started = batchReducer(enabled, {
      type: 'setProcessingStarted',
      isProcessingStarted: true,
    })

    expect(started.layoutMode).toBe(true)
  })
})
