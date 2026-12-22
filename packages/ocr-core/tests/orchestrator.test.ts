import { describe, expect, it, vi } from 'vitest'

import {
  OCROrchestrator,
  type OCRBatchProgress,
  type OCRDocument,
  type OCRImageSource,
  type OCRTask,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '../src/index.ts'

/** Build an {@link OCRImageSource} backed by a real blob. */
function imageSource(id: string): OCRImageSource {
  return {
    id,
    name: `${id}.png`,
    blob: new Blob(['pixels'], { type: 'image/png' }),
    width: 800,
    height: 1200,
    mimeType: 'image/png',
  }
}

/** Build a neutral task carrying the given image. */
function task(id: string): OCRTask {
  return { id, image: imageSource(`img-${id}`) }
}

/** Build a recognized neutral document for the given text. */
function recognized(text: string): OCRDocument {
  return { imageWidth: 800, imageHeight: 1200, text, blocks: [] }
}

/**
 * Minimal fake OCR Web Worker.
 *
 * It records every request and lets a test install a `responder` that reacts by
 * emitting protocol responses through {@link FakeWorker.emit}. The default
 * responder answers `init` with `ready` and every `recognize` with a result
 * whose text is the transferred image id.
 */
class FakeWorker {
  /** Requests received from the orchestrator, in order. */
  readonly requests: OCRWorkerRequest[] = []

  /** Transfer lists passed together with each request. */
  readonly transfers: Transferable[][] = []

  /** Number of times the worker was stopped. */
  terminateCalls = 0

  /** Listeners subscribed by the orchestrator, keyed by event type. */
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  /** Reacts to a request; overridden by individual tests. */
  responder: (request: OCRWorkerRequest, worker: FakeWorker) => void = (request, worker) => {
    if (request.type === 'init') {
      worker.emit({ type: 'ready' })
    } else if (request.type === 'recognize' && request.image.kind === 'buffer') {
      worker.emit({ type: 'result', id: request.id, document: recognized(request.image.id) })
    }
  }

  postMessage = (message: unknown, transfer: Transferable[] = []): void => {
    const request = message as OCRWorkerRequest
    this.requests.push(request)
    this.transfers.push(transfer)
    this.responder(request, this)
  }

  addEventListener = (type: string, listener: (event: unknown) => void): void => {
    const listeners = this.listeners.get(type) ?? new Set<(event: unknown) => void>()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }

  removeEventListener = (type: string, listener: (event: unknown) => void): void => {
    this.listeners.get(type)?.delete(listener)
  }

  terminate = (): void => {
    this.terminateCalls += 1
  }

  /** Deliver a response to the orchestrator. */
  emit = (response: OCRWorkerResponse): void => {
    const event = { data: response } as MessageEvent<unknown>
    for (const listener of [...(this.listeners.get('message') ?? [])]) {
      listener(event)
    }
  }
}

/** Create a fake worker and a counter-based request-id generator. */
function createHarness(): {
  worker: Worker
  fake: FakeWorker
  createRequestId: () => string
} {
  const fake = new FakeWorker()
  let counter = 0
  return {
    worker: fake as unknown as Worker,
    fake,
    createRequestId: () => `req-${(counter += 1)}`,
  }
}

/** Collect every recognition request sent to the fake worker. */
function recognizeRequests(fake: FakeWorker): Extract<OCRWorkerRequest, { type: 'recognize' }>[] {
  return fake.requests.filter(
    (request): request is Extract<OCRWorkerRequest, { type: 'recognize' }> =>
      request.type === 'recognize',
  )
}

describe('OCROrchestrator batch processing', () => {
  it('recognizes tasks sequentially and preserves the input order', async () => {
    const { worker, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    const outcomes = await orchestrator.processTasks([task('a'), task('b'), task('c')])

    expect(outcomes.map((outcome) => outcome.taskId)).toEqual(['a', 'b', 'c'])
    expect(outcomes.map((outcome) => outcome.result)).toEqual([
      { status: 'recognized', document: recognized('img-a') },
      { status: 'recognized', document: recognized('img-b') },
      { status: 'recognized', document: recognized('img-c') },
    ])
  })

  it('forwards the preprocessing mode to every recognize request of the batch', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    await orchestrator.processTasks([task('a'), task('b')], { preprocessingEnabled: true })

    for (const request of recognizeRequests(fake)) {
      expect(request.preprocessingEnabled).toBe(true)
    }
  })

  it('omits the preprocessing mode from recognize requests when it is not provided', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    await orchestrator.processTasks([task('a')])

    expect(recognizeRequests(fake)[0]).not.toHaveProperty('preprocessingEnabled')
  })

  it('reuses a single worker and initializes the engine once across batches', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const createWorker = vi.fn(() => worker)
    const orchestrator = new OCROrchestrator({ createWorker, createRequestId })

    await orchestrator.processTasks([task('a'), task('b')])
    await orchestrator.processTasks([task('c')])

    expect(createWorker).toHaveBeenCalledTimes(1)
    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)
  })

  it('serializes overlapping batches so the second starts after the first finishes', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })
    const order: string[] = []

    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'ready' })
      } else if (request.type === 'recognize' && request.image.kind === 'buffer') {
        const imageId = request.image.id
        order.push(`start:${imageId}`)
        queueMicrotask(() => {
          order.push(`finish:${imageId}`)
          worker.emit({ type: 'result', id: request.id, document: recognized(imageId) })
        })
      }
    }

    const first = orchestrator.processTasks([task('a')])
    const second = orchestrator.processTasks([task('b')])

    await Promise.all([first, second])

    expect(order).toEqual(['start:img-a', 'finish:img-a', 'start:img-b', 'finish:img-b'])
  })

  it('produces a failed outcome for one task and continues with the rest', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'ready' })
      } else if (request.type === 'recognize' && request.image.kind === 'buffer') {
        if (request.image.id === 'img-bad') {
          worker.emit({
            type: 'error',
            id: request.id,
            error: { code: 'recognition_failed', message: 'blurred' },
          })
        } else {
          worker.emit({ type: 'result', id: request.id, document: recognized('ok') })
        }
      }
    }

    const outcomes = await orchestrator.processTasks([task('good'), task('bad'), task('good2')])

    expect(outcomes.map((outcome) => outcome.result.status)).toEqual([
      'recognized',
      'failed',
      'recognized',
    ])
    expect(outcomes[1]?.result).toEqual({
      status: 'failed',
      error: { code: 'recognition_failed', message: 'blurred' },
    })
  })

  it('wraps an unexpected recognition failure with unknown_error', async () => {
    const { worker, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })
    const failing = {
      ...task('a'),
      image: { ...imageSource('img-a'), blob: null as unknown as Blob },
    }

    const outcomes = await orchestrator.processTasks([failing])

    expect(outcomes[0]?.result).toMatchObject({
      status: 'failed',
      error: { code: 'unknown_error' },
    })
  })

  it('skips tasks that already carry an ocrDocument', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })
    const cached: OCRTask = { ...task('a'), ocrDocument: recognized('cached') }

    const outcomes = await orchestrator.processTasks([cached, task('b')])

    expect(recognizeRequests(fake).map((request) => request.id)).toEqual(['req-1'])
    expect(outcomes[0]).toEqual({
      taskId: 'a',
      result: { status: 'recognized', document: recognized('cached') },
    })
    expect(outcomes[1]?.result).toEqual({
      status: 'recognized',
      document: recognized('img-b'),
    })
  })

  it('does not create a worker when every task is already recognized', async () => {
    const createWorker = vi.fn(() => {
      throw new Error('must not create a worker')
    })
    const orchestrator = new OCROrchestrator({ createWorker })
    const cached: OCRTask = { ...task('a'), ocrDocument: recognized('cached') }
    const progress: OCRBatchProgress[] = []

    const outcomes = await orchestrator.processTasks([cached], {
      onProgress: (value) => progress.push(value),
    })

    expect(createWorker).not.toHaveBeenCalled()
    expect(outcomes).toEqual([
      { taskId: 'a', result: { status: 'recognized', document: recognized('cached') } },
    ])
    expect(progress).toEqual([
      { status: 'completed', progress: 1, completedCount: 1, totalCount: 1, currentTaskId: null },
    ])
  })

  it('returns an empty result for an empty batch without creating a worker', async () => {
    const createWorker = vi.fn(() => {
      throw new Error('must not create a worker')
    })
    const orchestrator = new OCROrchestrator({ createWorker })
    const progress: OCRBatchProgress[] = []

    const outcomes = await orchestrator.processTasks([], {
      onProgress: (value) => progress.push(value),
    })

    expect(outcomes).toEqual([])
    expect(createWorker).not.toHaveBeenCalled()
    expect(progress).toEqual([
      { status: 'completed', progress: 1, completedCount: 0, totalCount: 0, currentTaskId: null },
    ])
  })
})

describe('OCROrchestrator progress', () => {
  it('publishes the overall progress and the current task', async () => {
    const { worker, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })
    const progress: OCRBatchProgress[] = []

    await orchestrator.processTasks([task('a'), task('b')], {
      onProgress: (value) => progress.push(value),
    })

    expect(progress).toEqual([
      {
        status: 'initializing',
        progress: 0,
        completedCount: 0,
        totalCount: 2,
        currentTaskId: null,
      },
      { status: 'recognizing', progress: 0, completedCount: 0, totalCount: 2, currentTaskId: 'a' },
      {
        status: 'recognizing',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        currentTaskId: null,
      },
      {
        status: 'recognizing',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        currentTaskId: 'b',
      },
      { status: 'recognizing', progress: 1, completedCount: 2, totalCount: 2, currentTaskId: null },
      { status: 'completed', progress: 1, completedCount: 2, totalCount: 2, currentTaskId: null },
    ])
  })
})

describe('OCROrchestrator lifecycle', () => {
  it('releases the worker on terminate and can be used again', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const createWorker = vi.fn(() => worker)
    const orchestrator = new OCROrchestrator({ createWorker, createRequestId })

    await orchestrator.processTasks([task('a')])
    await orchestrator.terminate()

    expect(fake.requests.at(-1)).toEqual({ type: 'terminate' })

    await orchestrator.processTasks([task('b')])
    expect(createWorker).toHaveBeenCalledTimes(2)
  })

  it('settles an in-flight batch when terminated instead of hanging forever', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'ready' })
      }
      // `recognize` is intentionally never answered.
    }

    const batch = orchestrator.processTasks([task('a'), task('b')])
    await vi.waitFor(() => expect(recognizeRequests(fake)).toHaveLength(1))
    await orchestrator.terminate()

    await expect(batch).rejects.toMatchObject({ code: 'aborted' })
  })

  it('rejects the batch as aborted when terminated while initializing', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    fake.responder = () => undefined

    const batch = orchestrator.processTasks([task('a')])
    await vi.waitFor(() =>
      expect(fake.requests.some((request) => request.type === 'init')).toBe(true),
    )
    await orchestrator.terminate()

    await expect(batch).rejects.toMatchObject({ code: 'aborted' })
  })

  it('recovers the queue after an aborted batch', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'ready' })
      }
    }

    const aborted = orchestrator.processTasks([task('a')])
    await vi.waitFor(() => expect(recognizeRequests(fake)).toHaveLength(1))
    await orchestrator.terminate()
    await expect(aborted).rejects.toMatchObject({ code: 'aborted' })

    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'ready' })
      } else if (request.type === 'recognize' && request.image.kind === 'buffer') {
        worker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }

    const outcomes = await orchestrator.processTasks([task('b')])
    expect(outcomes[0]?.result).toEqual({ status: 'recognized', document: recognized('ok') })
  })

  it('rejects the batch when the engine cannot be initialized', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({
          type: 'error',
          id: null,
          error: { code: 'initialization_failed', message: 'models missing' },
        })
      }
    }

    await expect(orchestrator.processTasks([task('a')])).rejects.toMatchObject({
      code: 'initialization_failed',
    })
  })
})

describe('OCROrchestrator engine selection', () => {
  it('runs a batch with the requested engine', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({ createWorker: () => worker, createRequestId })

    await orchestrator.processTasks([task('a')], { engineId: 'other' })

    expect(fake.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'other',
    })
  })

  it('creates a fresh worker and releases the previous one when switching engines', async () => {
    const workers: FakeWorker[] = []
    const createWorker = vi.fn(() => {
      const fake = new FakeWorker()
      workers.push(fake)
      return fake as unknown as Worker
    })
    const orchestrator = new OCROrchestrator({ createWorker })

    await orchestrator.processTasks([task('a')], { engineId: 'tesseract' })
    await orchestrator.processTasks([task('b')], { engineId: 'paddleocr' })

    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(createWorker).toHaveBeenNthCalledWith(1, 'tesseract')
    expect(createWorker).toHaveBeenNthCalledWith(2, 'paddleocr')
    // The engine that was replaced is released before the new one is loaded.
    expect(workers[0]?.requests.at(-1)).toEqual({ type: 'terminate' })
    expect(workers[1]?.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'paddleocr',
    })
  })

  it('does not load a queued engine after the orchestrator is terminated', async () => {
    const first = new FakeWorker()
    // The first initialization never becomes ready, so the second stays queued.
    first.responder = () => undefined
    const createWorker = vi.fn(() => first as unknown as Worker)
    const orchestrator = new OCROrchestrator({ createWorker })

    const firstRun = orchestrator.initializeEngine('tesseract')
    await vi.waitFor(() => expect(createWorker).toHaveBeenCalledTimes(1))
    const secondRun = orchestrator.initializeEngine('paddleocr')

    await orchestrator.terminate()

    await expect(firstRun).rejects.toMatchObject({ code: 'aborted' })
    await expect(secondRun).rejects.toMatchObject({ code: 'aborted' })
    expect(createWorker).toHaveBeenCalledTimes(1)
  })
})
