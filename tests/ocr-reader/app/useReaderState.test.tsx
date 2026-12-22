// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useReaderState } from '../../../apps/ocr-reader/src/app/state/useReaderState.ts'
import type {
  ReaderProcessOptions,
  ReaderRecognitionPort,
} from '../../../apps/ocr-reader/src/application/ports/ReaderRecognition.ts'
import type { ReaderBatchState } from '../../../apps/ocr-reader/src/application/types/ReaderBatch.ts'
import { MAX_BATCH_SIZE } from '../../../apps/ocr-reader/src/shared/config/upload.ts'
import { OCROrchestratorError } from '@confidentscan/ocr-core'
import type { OCRDocument, OCRTask, OCRTaskOutcome } from '@confidentscan/ocr-core'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** Build a valid-looking file handle; only the name is used by the fakes. */
function file(name: string): File {
  return new File([name], name, { type: 'image/png' })
}

/** Build a neutral document whose text is exactly the given value. */
function document(text: string): OCRDocument {
  return { imageWidth: 10, imageHeight: 20, text, blocks: [{ id: 'block-0', text }] }
}

/** A recognized outcome carrying the given text. */
function recognized(taskId: string, text: string): OCRTaskOutcome {
  return { taskId, result: { status: 'recognized', document: document(text) } }
}

/** A failed outcome carrying the given reason. */
function failed(taskId: string, message = 'boom'): OCRTaskOutcome {
  return { taskId, result: { status: 'failed', error: { code: 'recognition_failed', message } } }
}

/** Upload stub that accepts every file, deriving the id from the file name. */
function acceptingTasks(): (files: readonly File[]) => Promise<ReaderBatchState> {
  return (files) =>
    Promise.resolve({
      accepted: files.map((entry) => ({
        id: `id-${entry.name}`,
        name: entry.name,
        // A deterministic identity derived from the name makes two selections
        // of the same file name duplicates across the accumulated batch.
        size: entry.name.length,
        lastModified: 0,
        mimeType: 'image/png',
        width: 10,
        height: 20,
        blob: entry,
        task: {
          id: `id-${entry.name}`,
          image: {
            id: `img-${entry.name}`,
            name: entry.name,
            blob: entry,
            width: 10,
            height: 20,
            mimeType: 'image/png',
          },
        },
      })),
      rejected: [],
    })
}

/** Build a fake recognition port whose operations are observable. */
function createRecognition() {
  const processTasks =
    vi.fn<
      (
        tasks: readonly OCRTask[],
        options: ReaderProcessOptions,
      ) => Promise<readonly OCRTaskOutcome[]>
    >()
  const initializeEngine = vi.fn<ReaderRecognitionPort['initializeEngine']>(() => Promise.resolve())
  const terminate = vi.fn<ReaderRecognitionPort['terminate']>(() => Promise.resolve())
  const port: ReaderRecognitionPort = { processTasks, initializeEngine, terminate }
  return { port, processTasks, initializeEngine, terminate }
}

/** Options accepted by {@link renderReader}. */
interface RenderReaderOptions {
  readonly recognition: ReaderRecognitionPort
  readonly createTasks?: (files: readonly File[]) => Promise<ReaderBatchState>
}

/** Render {@link useReaderState} with an explicit test composition. */
function renderReader(options: RenderReaderOptions) {
  return renderHook(() =>
    useReaderState({
      recognition: options.recognition,
      createTasks: options.createTasks ?? acceptingTasks(),
    }),
  )
}

/** Flush pending microtasks so a fire-and-forget action settles. */
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

describe('useReaderState', () => {
  it('accepts files, removes them and clears the batch', async () => {
    const { port } = createRecognition()
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png'), file('b.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(2))

    act(() => result.current.removeFile('id-a.png'))
    await waitFor(() => expect(result.current.files.map((entry) => entry.id)).toEqual(['id-b.png']))

    act(() => result.current.clear())
    await waitFor(() => expect(result.current.files).toEqual([]))
  })

  it('rejects a file that duplicates one already in the accumulated batch', async () => {
    const { port } = createRecognition()
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.rejected).toHaveLength(1))

    expect(result.current.files).toHaveLength(1)
    expect(result.current.rejected[0]).toMatchObject({
      fileName: 'a.png',
      code: 'duplicate_file',
    })
  })

  it('caps the accumulated batch at MAX_BATCH_SIZE across selections', async () => {
    const { port } = createRecognition()
    const { result } = renderReader({ recognition: port })

    const first = Array.from({ length: MAX_BATCH_SIZE - 10 }, (_, index) => file(`a-${index}.png`))
    act(() => result.current.addFiles(first))
    await waitFor(() => expect(result.current.files).toHaveLength(MAX_BATCH_SIZE - 10))

    const second = Array.from({ length: 20 }, (_, index) => file(`b-${index}.png`))
    act(() => result.current.addFiles(second))
    await waitFor(() => expect(result.current.files).toHaveLength(MAX_BATCH_SIZE))

    expect(
      result.current.rejected.filter((entry) => entry.code === 'batch_limit_exceeded'),
    ).toHaveLength(10)
  })

  it('does not start a run for an empty batch', async () => {
    const { port, processTasks } = createRecognition()
    const { result } = renderReader({ recognition: port })

    act(() => result.current.start())
    await flush()

    expect(processTasks).not.toHaveBeenCalled()
    expect(result.current.batch.status).toBe('idle')
  })

  it('returns one result per file in upload order', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockImplementation((tasks) =>
      Promise.resolve(tasks.map((task) => recognized(task.id, `text-${task.id}`))),
    )
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png'), file('b.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(2))
    act(() => result.current.start())

    await waitFor(() => expect(result.current.result).not.toBeNull())
    expect(result.current.result?.files.map((entry) => entry.taskId)).toEqual([
      'id-a.png',
      'id-b.png',
    ])
    expect(result.current.result?.files.map((entry) => entry.document?.text)).toEqual([
      'text-id-a.png',
      'text-id-b.png',
    ])
    expect(result.current.batch.status).toBe('completed')
  })

  it('keeps recognizing the remaining files after one fails', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockImplementation((tasks) =>
      Promise.resolve(
        tasks.map((task, index) =>
          index === 1 ? failed(task.id) : recognized(task.id, `text-${task.id}`),
        ),
      ),
    )
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png'), file('b.png'), file('c.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(3))
    act(() => result.current.start())

    await waitFor(() => expect(result.current.result).not.toBeNull())
    expect(result.current.result?.files.map((entry) => entry.status)).toEqual([
      'recognized',
      'failed',
      'recognized',
    ])
    expect(result.current.result?.files.map((entry) => entry.document?.text)).toEqual([
      'text-id-a.png',
      undefined,
      'text-id-c.png',
    ])
    expect(result.current.batch.status).toBe('completed')
  })

  it('snapshots the engine and settings and sends fresh tasks without a stale document', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockImplementation((tasks) =>
      Promise.resolve(tasks.map((task) => recognized(task.id, task.id))),
    )
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.setPreprocessing(false))
    act(() => result.current.start())

    await waitFor(() => expect(processTasks).toHaveBeenCalledTimes(1))
    const [tasks, options] = processTasks.mock.calls[0] as [
      readonly OCRTask[],
      ReaderProcessOptions,
    ]
    expect(options.engineId).toBe('paddleocr')
    expect(options.preprocessingEnabled).toBe(false)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).not.toHaveProperty('ocrDocument')
    expect(tasks[0]).not.toHaveProperty('ocrError')
  })

  it('re-recognizes the current batch on a repeat start', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockImplementation((tasks) =>
      Promise.resolve(tasks.map((task) => recognized(task.id, task.id))),
    )
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.start())
    await waitFor(() => expect(processTasks).toHaveBeenCalledTimes(1))

    act(() => result.current.retry())
    await waitFor(() => expect(processTasks).toHaveBeenCalledTimes(2))
    const [tasks] = processTasks.mock.calls[1] as [readonly OCRTask[], ReaderProcessOptions]
    expect(tasks[0]).not.toHaveProperty('ocrDocument')
  })

  it('invalidates the result and re-runs with the new settings after a change', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockImplementation((tasks) =>
      Promise.resolve(tasks.map((task) => recognized(task.id, task.id))),
    )
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.start())
    await waitFor(() => expect(result.current.result).not.toBeNull())

    act(() => result.current.setPreprocessing(false))
    await waitFor(() => expect(result.current.result).toBeNull())
    expect(result.current.batch.status).toBe('idle')

    act(() => result.current.start())
    await waitFor(() => expect(processTasks).toHaveBeenCalledTimes(2))
    const [, options] = processTasks.mock.calls[1] as [readonly OCRTask[], ReaderProcessOptions]
    expect(options.preprocessingEnabled).toBe(false)
  })

  it('surfaces a batch-wide failure and stays distinct from an empty result', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockRejectedValue(new Error('engine could not load'))
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.start())

    await waitFor(() => expect(result.current.batchError).toBe('engine could not load'))
    expect(result.current.batch.status).toBe('failed')
    expect(result.current.result).toBeNull()
  })

  it('treats an abort rejection as a cancellation, not a failure', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockRejectedValue(new OCROrchestratorError('aborted', 'session released'))
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.start())

    await waitFor(() => expect(result.current.batch.status).toBe('idle'))
    expect(result.current.batchError).toBeNull()
    expect(result.current.result).toBeNull()
  })

  it('cancels the run, releases the worker and publishes no result', async () => {
    const { port, processTasks, terminate } = createRecognition()
    let settle: (outcomes: readonly OCRTaskOutcome[]) => void = () => undefined
    processTasks.mockImplementation(
      () =>
        new Promise<readonly OCRTaskOutcome[]>((resolve) => {
          settle = resolve
        }),
    )
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.start())
    await waitFor(() => expect(processTasks).toHaveBeenCalledTimes(1))

    act(() => result.current.cancel())
    expect(terminate).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(result.current.batch.status).toBe('idle'))

    // A late resolution of the cancelled run must not publish a result.
    await act(async () => {
      settle([recognized('id-a.png', 'late')])
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.result).toBeNull()
  })

  it('ignores stale progress from a superseded run', async () => {
    const { port, processTasks } = createRecognition()
    const progressCallbacks: Array<ReaderProcessOptions['onProgress']> = []
    processTasks.mockImplementation(
      (_tasks, options) =>
        new Promise<readonly OCRTaskOutcome[]>((resolve) => {
          progressCallbacks.push(options.onProgress)
          void resolve
        }),
    )
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.start())
    await waitFor(() => expect(processTasks).toHaveBeenCalledTimes(1))

    act(() => result.current.cancel())
    await waitFor(() => expect(result.current.batch.status).toBe('idle'))

    act(() => {
      progressCallbacks[0]?.({
        status: 'recognizing',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        currentTaskId: 'id-a.png',
      })
    })
    expect(result.current.batch.status).toBe('idle')
  })

  it('ignores a second start while a run is in flight', async () => {
    const { port, processTasks } = createRecognition()
    processTasks.mockImplementation(() => new Promise<readonly OCRTaskOutcome[]>(() => undefined))
    const { result } = renderReader({ recognition: port })

    act(() => result.current.addFiles([file('a.png')]))
    await waitFor(() => expect(result.current.files).toHaveLength(1))
    act(() => result.current.start())
    await waitFor(() => expect(result.current.batch.status).toBe('initializing'))

    act(() => result.current.start())
    await flush()
    expect(processTasks).toHaveBeenCalledTimes(1)
  })

  it('keeps two independent sessions apart', async () => {
    const first = createRecognition()
    const second = createRecognition()
    const { result: firstResult } = renderReader({ recognition: first.port })
    const { result: secondResult } = renderReader({ recognition: second.port })

    act(() => firstResult.current.addFiles([file('a.png')]))
    await waitFor(() => expect(firstResult.current.files).toHaveLength(1))

    expect(secondResult.current.files).toEqual([])
  })

  it('drops an upload that resolves after the batch was cleared', async () => {
    const { port } = createRecognition()
    let settle: (batch: ReaderBatchState) => void = () => undefined
    const createTasks = vi.fn(
      () =>
        new Promise<ReaderBatchState>((resolve) => {
          settle = resolve
        }),
    )
    const { result } = renderReader({ recognition: port, createTasks })

    act(() => result.current.addFiles([file('a.png')]))
    // Let the queued selection start before the batch is cleared, so the late
    // completion is the real race the guard protects against.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => result.current.clear())

    await act(async () => {
      settle(await acceptingTasks()([file('a.png')]))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.files).toEqual([])
  })
})
