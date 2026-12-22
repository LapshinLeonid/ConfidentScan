import { describe, expect, it } from 'vitest'

import {
  initialReaderState,
  readerReducer,
  type ReaderState,
} from '../../../apps/ocr-reader/src/app/state/readerState.ts'
import type {
  ReaderAcceptedImage,
  ReaderRejectedFile,
} from '../../../apps/ocr-reader/src/application/types/ReaderBatch.ts'
import type { ReaderRunResult } from '../../../apps/ocr-reader/src/application/types/ReaderResult.ts'
import { DEFAULT_READER_ENGINE_ID } from '../../../apps/ocr-reader/src/shared/config/readerDefaults.ts'
import { MAX_BATCH_SIZE } from '../../../apps/ocr-reader/src/shared/config/upload.ts'
import type { OCRTask } from '@confidentscan/ocr-core'

/** Build an accepted image with the given identifier. */
function accepted(id: string): ReaderAcceptedImage {
  const task: OCRTask = {
    id,
    image: {
      id: `img-${id}`,
      name: `${id}.png`,
      blob: new Blob(['pixels'], { type: 'image/png' }),
      width: 10,
      height: 20,
      mimeType: 'image/png',
    },
  }

  return {
    id,
    name: `${id}.png`,
    size: 6,
    lastModified: 0,
    mimeType: 'image/png',
    width: 10,
    height: 20,
    blob: task.image.blob,
    task,
  }
}

/** Build a rejected entry with the given file name. */
function rejected(fileName: string): ReaderRejectedFile {
  return { fileName, code: 'unsupported_format' }
}

/** Build a trivial aggregated result over the given task identifiers. */
function result(...taskIds: readonly string[]): ReaderRunResult {
  return {
    files: taskIds.map((taskId) => ({
      taskId,
      status: 'recognized',
      document: { imageWidth: 10, imageHeight: 20, text: taskId, blocks: [] },
      error: null,
    })),
  }
}

/** Reduce a sequence of actions onto the initial state. */
function reduce(...actions: Parameters<typeof readerReducer>[1][]): ReaderState {
  return actions.reduce(readerReducer, initialReaderState)
}

describe('readerReducer', () => {
  it('starts idle with the default engine and no result', () => {
    expect(initialReaderState.files).toEqual([])
    expect(initialReaderState.rejected).toEqual([])
    expect(initialReaderState.engineId).toBe(DEFAULT_READER_ENGINE_ID)
    expect(initialReaderState.engineId).toBe('paddleocr')
    expect(initialReaderState.engineStatus).toBe('idle')
    expect(initialReaderState.preprocessingEnabled).toBe(true)
    expect(initialReaderState.batch.status).toBe('idle')
    expect(initialReaderState.result).toBeNull()
    expect(initialReaderState.batchError).toBeNull()
  })

  it('appends accepted files and rejections without replacing the batch', () => {
    const state = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
      { type: 'addFiles', accepted: [accepted('b')], rejected: [rejected('bad.gif')] },
    )

    expect(state.files.map((file) => file.id)).toEqual(['a', 'b'])
    expect(state.rejected.map((file) => file.fileName)).toEqual(['bad.gif'])
  })

  it('rejects a file that duplicates one already in the accumulated batch', () => {
    const state = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
    )

    expect(state.files.map((file) => file.id)).toEqual(['a'])
    expect(state.rejected).toEqual([{ fileName: 'a.png', code: 'duplicate_file' }])
  })

  it('caps the accumulated batch at MAX_BATCH_SIZE across selections', () => {
    const first = Array.from({ length: MAX_BATCH_SIZE - 10 }, (_, index) => accepted(`a-${index}`))
    const second = Array.from({ length: 20 }, (_, index) => accepted(`b-${index}`))
    const state = reduce(
      { type: 'addFiles', accepted: first, rejected: [] },
      { type: 'addFiles', accepted: second, rejected: [] },
    )

    expect(state.files).toHaveLength(MAX_BATCH_SIZE)
    expect(state.rejected.filter((file) => file.code === 'batch_limit_exceeded')).toHaveLength(10)
  })

  it('drops a stale result and batch error when the batch changes', () => {
    const withResult = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
      { type: 'startRun', totalCount: 1 },
      { type: 'setResult', result: result('a') },
    )
    expect(withResult.result).not.toBeNull()
    expect(withResult.batch.status).toBe('completed')

    const afterAdd = readerReducer(withResult, {
      type: 'addFiles',
      accepted: [accepted('b')],
      rejected: [],
    })
    expect(afterAdd.result).toBeNull()
    expect(afterAdd.batch.status).toBe('idle')
  })

  it('ignores batch edits, engine and setting changes while a run is in flight', () => {
    const running = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
      { type: 'startRun', totalCount: 1 },
    )
    expect(running.batch.status).toBe('initializing')

    expect(
      readerReducer(running, { type: 'addFiles', accepted: [accepted('b')], rejected: [] }),
    ).toBe(running)
    expect(readerReducer(running, { type: 'removeFile', fileId: 'a' })).toBe(running)
    expect(readerReducer(running, { type: 'clear' })).toBe(running)
    expect(readerReducer(running, { type: 'setEngine', engineId: 'paddleocr' })).toBe(running)
    expect(readerReducer(running, { type: 'setPreprocessing', enabled: false })).toBe(running)
  })

  it('removes a file by id and a rejected entry by value', () => {
    const state = reduce(
      { type: 'addFiles', accepted: [accepted('a'), accepted('b')], rejected: [rejected('x')] },
      { type: 'removeFile', fileId: 'a' },
      { type: 'removeRejected', rejectedFile: rejected('x') },
    )

    expect(state.files.map((file) => file.id)).toEqual(['b'])
    expect(state.rejected).toEqual([])
  })

  it('ignores an unknown file or rejection without changing the state', () => {
    const state = reduce({ type: 'addFiles', accepted: [accepted('a')], rejected: [] })

    expect(readerReducer(state, { type: 'removeFile', fileId: 'missing' })).toBe(state)
    expect(readerReducer(state, { type: 'removeRejected', rejectedFile: rejected('x') })).toBe(
      state,
    )
  })

  it('switches the engine and resets its lifecycle', () => {
    const ready = readerReducer(
      reduce({ type: 'addFiles', accepted: [accepted('a')], rejected: [] }),
      { type: 'setEngineStatus', status: 'ready', error: null },
    )

    const switched = readerReducer(ready, { type: 'setEngine', engineId: 'tesseract' })

    expect(switched.engineId).toBe('tesseract')
    expect(switched.engineStatus).toBe('idle')
    expect(switched.engineError).toBeNull()
  })

  it('records the engine lifecycle status and its error', () => {
    const failedEngine = readerReducer(initialReaderState, {
      type: 'setEngineStatus',
      status: 'error',
      error: 'boom',
    })

    expect(failedEngine.engineStatus).toBe('error')
    expect(failedEngine.engineError).toBe('boom')
  })

  it('clears the batch and its result', () => {
    const state = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [rejected('x')] },
      { type: 'setResult', result: result('a') },
      { type: 'clear' },
    )

    expect(state.files).toEqual([])
    expect(state.rejected).toEqual([])
    expect(state.result).toBeNull()
  })

  it('completes a run with the result and a completed phase', () => {
    const state = reduce(
      { type: 'addFiles', accepted: [accepted('a'), accepted('b')], rejected: [] },
      { type: 'startRun', totalCount: 2 },
      {
        type: 'setProgress',
        progress: {
          status: 'recognizing',
          progress: 0.5,
          completedCount: 1,
          totalCount: 2,
          currentTaskId: 'b',
        },
      },
      { type: 'setResult', result: result('a', 'b') },
    )

    expect(state.result?.files.map((file) => file.taskId)).toEqual(['a', 'b'])
    expect(state.result?.files.map((file) => file.document?.text)).toEqual(['a', 'b'])
    expect(state.batch).toEqual({
      status: 'completed',
      progress: 1,
      completedCount: 2,
      totalCount: 2,
      currentTaskId: null,
    })
    expect(state.batchError).toBeNull()
  })

  it('records a batch-wide failure and keeps the phase distinct', () => {
    const state = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
      { type: 'startRun', totalCount: 1 },
      { type: 'setBatchError', message: 'engine failed' },
    )

    expect(state.batchError).toBe('engine failed')
    expect(state.batch.status).toBe('failed')
    expect(state.result).toBeNull()
  })

  it('resets the run phase to idle without publishing a result', () => {
    const state = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
      { type: 'startRun', totalCount: 1 },
      { type: 'resetRun' },
    )

    expect(state.batch.status).toBe('idle')
    expect(state.result).toBeNull()
  })

  it('keeps progress referentially stable when nothing changed', () => {
    const running = reduce(
      { type: 'addFiles', accepted: [accepted('a')], rejected: [] },
      { type: 'startRun', totalCount: 1 },
    )
    const progress = {
      status: 'recognizing' as const,
      progress: 0,
      completedCount: 0,
      totalCount: 1,
      currentTaskId: 'a',
    }
    const applied = readerReducer(running, { type: 'setProgress', progress })

    expect(readerReducer(applied, { type: 'setProgress', progress: { ...progress } })).toBe(applied)
  })
})
