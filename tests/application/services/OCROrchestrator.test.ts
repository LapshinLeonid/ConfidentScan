import { describe, expect, it, vi } from 'vitest'

import {
  OCROrchestrator as NeutralOCROrchestrator,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

import type { OCRBatchProgress } from '@/application/ports/OCROrchestrator.ts'
import { OCROrchestrator } from '@/application/services/OCROrchestrator.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import { OCR_ERROR_MESSAGES, type OCRDocument } from '@/domain/ocr/index.ts'
import type { OCRProgress } from '@confidentscan/ocr-core'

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

/** Build an uploaded document carrying the given image. */
function document(id: string, status: Document['status'] = 'uploaded'): Document {
  return { id, image: imageSource(`img-${id}`), status }
}

/**
 * Build a document whose image bytes are only released on demand.
 *
 * The returned `started` flag flips once the orchestrator has begun reading the
 * bytes, and `release` lets a test unblock that read, which makes the
 * `terminate`-during-read window observable.
 */
function gatedDocument(id: string): {
  document: Document
  started: () => boolean
  release: () => void
} {
  let started = false
  let release: () => void = () => undefined
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const blob = {
    arrayBuffer: () => {
      started = true
      return gate.then(() => new ArrayBuffer(4))
    },
  } as unknown as Blob

  return {
    document: {
      id,
      image: {
        id: `img-${id}`,
        name: `img-${id}.png`,
        blob,
        width: 800,
        height: 1200,
        mimeType: 'image/png',
      },
      status: 'uploaded',
    },
    started: () => started,
    release,
  }
}

/** Build a recognized document for the given image. */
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
  private listeners = new Map<string, Set<(event: unknown) => void>>()

  /** Reacts to a request; overridden by individual tests. */
  responder: (request: OCRWorkerRequest, worker: FakeWorker) => void = (request, worker) => {
    if (request.type === 'init') {
      worker.emit({ type: 'ready' })
    } else if (request.type === 'recognize' && request.image.kind === 'buffer') {
      worker.emit({
        type: 'result',
        id: request.id,
        document: recognized(request.image.id),
      })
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

  /** Number of message listeners currently subscribed. */
  get listenerCount(): number {
    return this.listeners.get('message')?.size ?? 0
  }

  /** Deliver a response to the orchestrator. */
  emit = (response: OCRWorkerResponse): void => {
    const event = { data: response } as MessageEvent<unknown>
    for (const listener of [...(this.listeners.get('message') ?? [])]) {
      listener(event)
    }
  }

  /** Deliver a fatal error event to the orchestrator. */
  emitError = (message = 'worker crashed'): void => {
    const event = { message } as ErrorEvent
    for (const listener of [...(this.listeners.get('error') ?? [])]) {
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
  it('processes documents sequentially and preserves the input order', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({
        createWorker: () => worker,
        createRequestId,
      }),
    })
    const documents = [document('a'), document('b'), document('c')]

    const results = await orchestrator.processDocuments(documents)

    expect(results.map((result) => result.id)).toEqual(['a', 'b', 'c'])
    expect(recognizeRequests(fake).map((request) => request.id)).toEqual([
      'req-1',
      'req-2',
      'req-3',
    ])
  })

  it('forwards the preprocessing mode to every recognize request of the batch', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a'), document('b')], {
      preprocessingEnabled: false,
    })

    expect(recognizeRequests(fake).map((request) => request.preprocessingEnabled)).toEqual([
      false,
      false,
    ])
  })

  it('omits the preprocessing mode from recognize requests when it is not provided', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a')])

    expect(recognizeRequests(fake)[0]).not.toHaveProperty('preprocessingEnabled')
  })

  it('reuses a single worker and initializes the engine once', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const createWorker = vi.fn(() => worker)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a'), document('b')])
    await orchestrator.processDocuments([document('c')])

    expect(createWorker).toHaveBeenCalledTimes(1)
    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)
    expect(fake.listenerCount).toBe(1)
  })

  it('reuses the worker without re-initializing when the mode changes between batches', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const createWorker = vi.fn(() => worker)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a')], { preprocessingEnabled: false })
    await orchestrator.processDocuments([document('b')], { preprocessingEnabled: true })

    expect(createWorker).toHaveBeenCalledTimes(1)
    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)
    expect(recognizeRequests(fake).map((request) => request.preprocessingEnabled)).toEqual([
      false,
      true,
    ])
  })

  it('serializes overlapping batches so the second starts after the first finishes', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const started: string[] = []
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        started.push(request.id)
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const first = orchestrator.processDocuments([document('a')])
    const second = orchestrator.processDocuments([document('b')])

    // Only the first batch is in flight; the second waits for it to finish.
    await vi.waitFor(() => expect(started).toEqual(['req-1']))
    fake.emit({ type: 'result', id: 'req-1', document: recognized('a') })
    await first

    await vi.waitFor(() => expect(started).toEqual(['req-1', 'req-2']))
    fake.emit({ type: 'result', id: 'req-2', document: recognized('b') })
    await second
  })

  it('fills ocrDocument and moves the status to completed on success', async () => {
    const { worker, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const [result] = await orchestrator.processDocuments([document('a')])

    expect(result?.status).toBe('completed')
    expect(result?.ocrDocument?.text).toBe('img-a')
  })

  it('marks a failed document and continues with the rest of the batch', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize' && request.id === 'req-2') {
        fakeWorker.emit({
          type: 'error',
          id: request.id,
          error: { code: 'recognition_failed', message: 'blurred' },
        })
      } else if (request.type === 'recognize') {
        fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const results = await orchestrator.processDocuments([
      document('a'),
      document('b'),
      document('c'),
    ])

    expect(results.map((result) => result.status)).toEqual(['completed', 'failed', 'completed'])
    expect(results[1]?.ocrDocument).toBeUndefined()
    expect(results[2]?.ocrDocument?.text).toBe('ok')
  })

  it('attaches a human-readable reason to a failed document', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize' && request.id === 'req-2') {
        fakeWorker.emit({
          type: 'error',
          id: request.id,
          error: { code: 'unsupported_image', message: 'Cannot rasterize the bitmap' },
        })
      } else if (request.type === 'recognize') {
        fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const results = await orchestrator.processDocuments([
      document('a'),
      document('b'),
      document('c'),
    ])

    expect(results[1]?.status).toBe('failed')
    expect(results[1]?.ocrError).toEqual({
      code: 'unsupported_image',
      message: OCR_ERROR_MESSAGES.unsupported_image,
    })
    // The technical engine detail is not leaked into the user-facing message.
    expect(results[1]?.ocrError?.message).not.toContain('rasterize')
    // The remaining documents are still processed.
    expect(results[2]?.status).toBe('completed')
  })

  it('marks a document failed with unknown_error when recognition throws unexpectedly', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const failing: Document = {
      id: 'broken',
      image: {
        id: 'img-broken',
        name: 'broken.png',
        blob: {
          arrayBuffer: () => Promise.reject(new Error('read failed')),
        } as unknown as Blob,
        width: 800,
        height: 1200,
        mimeType: 'image/png',
      },
      status: 'uploaded',
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const results = await orchestrator.processDocuments([failing, document('b')])

    expect(results[0]?.status).toBe('failed')
    expect(results[0]?.ocrError?.code).toBe('unknown_error')
    expect(results[0]?.ocrError?.message).toContain(OCR_ERROR_MESSAGES.unknown_error)
    expect(results[1]?.status).toBe('completed')
    // No recognition request was ever sent for the document whose bytes could
    // not be read.
    expect(recognizeRequests(fake)).toHaveLength(1)
  })

  it('clears a stale reason when a previously failed document succeeds on retry', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        fakeWorker.emit({
          type: 'error',
          id: request.id,
          error: { code: 'recognition_failed', message: 'blurred' },
        })
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const failedResults = await orchestrator.processDocuments([document('a')])
    expect(failedResults[0]?.status).toBe('failed')
    expect(failedResults[0]?.ocrError?.code).toBe('recognition_failed')

    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }

    const retriedResults = await orchestrator.processDocuments(failedResults)

    expect(retriedResults[0]?.status).toBe('completed')
    expect(retriedResults[0]?.ocrDocument?.text).toBe('ok')
    // The stale reason is removed as an own property, not merely set to
    // `undefined`, so `'ocrError' in document` is false again.
    expect(retriedResults[0]).not.toHaveProperty('ocrError')
  })

  it('skips documents that already carry an ocrDocument', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })
    const alreadyRecognized: Document = {
      ...document('a'),
      status: 'completed',
      ocrDocument: recognized('cached'),
    }

    const results = await orchestrator.processDocuments([alreadyRecognized, document('b')])

    expect(recognizeRequests(fake).map((request) => request.id)).toEqual(['req-1'])
    expect(results[0]).toBe(alreadyRecognized)
    expect(results[1]?.ocrDocument?.text).toBe('img-b')
  })

  it('does not create a worker when every document is already recognized', async () => {
    const createWorker = vi.fn(() => {
      throw new Error('must not create a worker')
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })
    const cached: Document = {
      ...document('a'),
      status: 'completed',
      ocrDocument: recognized('cached'),
    }
    const progress: OCRBatchProgress[] = []

    const results = await orchestrator.processDocuments([cached], {
      onProgress: (value) => progress.push(value),
    })

    expect(createWorker).not.toHaveBeenCalled()
    expect(results).toEqual([cached])
    expect(progress).toEqual([
      {
        status: 'completed',
        progress: 1,
        completedCount: 1,
        totalCount: 1,
        currentDocumentId: null,
      },
    ])
  })

  it('returns an empty result for an empty batch without creating a worker', async () => {
    const createWorker = vi.fn(() => {
      throw new Error('must not create a worker')
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })
    const progress: OCRBatchProgress[] = []

    const results = await orchestrator.processDocuments([], {
      onProgress: (value) => progress.push(value),
    })

    expect(results).toEqual([])
    expect(createWorker).not.toHaveBeenCalled()
    expect(progress).toEqual([
      {
        status: 'completed',
        progress: 1,
        completedCount: 0,
        totalCount: 0,
        currentDocumentId: null,
      },
    ])
  })
})

describe('OCROrchestrator progress', () => {
  it('publishes the overall progress and the current document', async () => {
    const { worker, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })
    const progress: OCRBatchProgress[] = []

    await orchestrator.processDocuments([document('a'), document('b')], {
      onProgress: (value) => progress.push(value),
    })

    expect(progress).toEqual([
      {
        status: 'initializing',
        progress: 0,
        completedCount: 0,
        totalCount: 2,
        currentDocumentId: null,
      },
      {
        status: 'recognizing',
        progress: 0,
        completedCount: 0,
        totalCount: 2,
        currentDocumentId: 'a',
      },
      {
        status: 'recognizing',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        currentDocumentId: null,
      },
      {
        status: 'recognizing',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        currentDocumentId: 'b',
      },
      {
        status: 'recognizing',
        progress: 1,
        completedCount: 2,
        totalCount: 2,
        currentDocumentId: null,
      },
      {
        status: 'completed',
        progress: 1,
        completedCount: 2,
        totalCount: 2,
        currentDocumentId: null,
      },
    ])
  })

  it('forwards initialization progress while the engine loads', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const initProgress: OCRProgress = { status: 'initializing', progress: 0.5 }
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'progress', id: null, progress: initProgress })
        fakeWorker.emit({ type: 'ready' })
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })
    const seen: OCRProgress[] = []

    await orchestrator.initialize((value) => seen.push(value))

    expect(seen).toEqual([initProgress])
  })
})

describe('OCROrchestrator lifecycle', () => {
  it('is a no-op when initialized twice', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.initialize()
    await orchestrator.initialize()

    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)
  })

  it('releases the worker on terminate and can be used again', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a')])
    await orchestrator.terminate()

    expect(fake.requests.at(-1)).toEqual({ type: 'terminate' })
    // The typed message is handed to the worker, which releases the engine and
    // closes itself; the thread is never stopped synchronously.
    expect(fake.terminateCalls).toBe(0)
    expect(fake.listenerCount).toBe(0)

    await orchestrator.processDocuments([document('b')])
    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(2)
  })

  it('is a no-op when terminated before initialization', async () => {
    const createWorker = vi.fn(() => {
      throw new Error('must not create a worker')
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    await expect(orchestrator.terminate()).resolves.toBeUndefined()
    expect(createWorker).not.toHaveBeenCalled()
  })

  it('is idempotent when terminated twice', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a')])

    await orchestrator.terminate()
    await expect(orchestrator.terminate()).resolves.toBeUndefined()

    // The second terminate has no session to release, so it sends no request.
    expect(fake.requests.filter((request) => request.type === 'terminate')).toHaveLength(1)
  })

  it('settles an in-flight batch when terminated instead of hanging forever', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      }
      // The recognition never gets a response, so it stays in flight.
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const batch = orchestrator.processDocuments([document('a'), document('b')])
    await vi.waitFor(() => expect(recognizeRequests(fake)).toHaveLength(1))

    await orchestrator.terminate()

    await expect(batch).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'aborted',
    })
  })

  it('rejects the batch as aborted when terminated while initializing', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      // Only recognitions respond; the initialization stays in flight until
      // `terminate` rejects it, which is the window this test exercises.
      if (request.type === 'recognize') {
        fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const batch = orchestrator.processDocuments([document('a')])
    await vi.waitFor(() =>
      expect(fake.requests.some((request) => request.type === 'init')).toBe(true),
    )

    await orchestrator.terminate()

    await expect(batch).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'aborted',
    })
    // The batch stops before any document is recognized, so no document is
    // marked as failed.
    expect(recognizeRequests(fake)).toHaveLength(0)
  })

  it('settles the batch when terminated while the image bytes are being read', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const gated = gatedDocument('a')
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const batch = orchestrator.processDocuments([gated.document])
    await vi.waitFor(() => expect(gated.started()).toBe(true))
    expect(recognizeRequests(fake)).toHaveLength(0)

    await orchestrator.terminate()
    gated.release()

    await expect(batch).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'aborted',
    })
  })

  it('recovers the queue after an aborted batch', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      }
      // The recognition never gets a response, so it stays in flight.
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const aborted = orchestrator.processDocuments([document('a')])
    await vi.waitFor(() => expect(recognizeRequests(fake)).toHaveLength(1))
    await orchestrator.terminate()
    await expect(aborted).rejects.toMatchObject({ code: 'aborted' })

    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }

    const results = await orchestrator.processDocuments([document('b')])

    expect(results[0]?.status).toBe('completed')
    expect(results[0]?.ocrDocument?.text).toBe('ok')
  })

  it('rejects the batch when the engine cannot be initialized', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({
          type: 'error',
          id: null,
          error: { code: 'initialization_failed', message: 'core unavailable' },
        })
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    const rejection = orchestrator.processDocuments([document('a')])

    await expect(rejection).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'initialization_failed',
      message: OCR_ERROR_MESSAGES.initialization_failed,
    })
    // A failed engine stops the whole batch before any document is recognized.
    expect(recognizeRequests(fake)).toHaveLength(0)
  })

  it('allows a retry after a failed initialization without wedging the queue', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({
          type: 'error',
          id: null,
          error: { code: 'initialization_failed', message: 'models unavailable' },
        })
      }
    }
    const createWorker = vi.fn(() => worker)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker, createRequestId }),
    })

    await expect(orchestrator.processDocuments([document('a')])).rejects.toMatchObject({
      code: 'initialization_failed',
    })

    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }

    const results = await orchestrator.processDocuments([document('a')])

    expect(results[0]?.status).toBe('completed')
    expect(results[0]?.ocrDocument?.text).toBe('ok')
    // The engine is not re-created on retry; the same worker is reused.
    expect(createWorker).toHaveBeenCalledTimes(1)
  })

  it('rejects a pending initialization when the worker crashes', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        // The worker dies before it can answer `init`, as it would when it
        // cannot load its bundle or the ONNX Runtime WASM runtime.
        fakeWorker.emitError('cannot load the ONNX Runtime WASM runtime')
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await expect(orchestrator.processDocuments([document('a')])).rejects.toMatchObject({
      code: 'initialization_failed',
    })
    // The engine never became ready, so no document was recognized.
    expect(recognizeRequests(fake)).toHaveLength(0)
  })

  it('fails the batch when the worker crashes during recognition', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        fakeWorker.emitError('worker crashed during recognition')
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    // A worker that crashes while recognizing is a batch-wide engine failure:
    // the batch stops so the caller retries it from scratch, instead of failing
    // every remaining document on an uninitialized worker.
    await expect(orchestrator.processDocuments([document('a')])).rejects.toMatchObject({
      code: 'initialization_failed',
    })
  })

  it('aborts the batch when the worker crashes after the first document', async () => {
    const { worker, fake, createRequestId } = createHarness()
    let recognitions = 0
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        recognitions += 1
        if (recognitions === 1) {
          fakeWorker.emitError('worker crashed during recognition')
        } else {
          fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
        }
      }
    }
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await expect(
      orchestrator.processDocuments([document('a'), document('b')]),
    ).rejects.toMatchObject({ code: 'initialization_failed' })
    // The rest of the batch must not run on a fresh, uninitialized worker.
    expect(recognizeRequests(fake)).toHaveLength(1)
  })

  it('releases a crashed worker so the next run recreates it', async () => {
    const { worker, fake, createRequestId } = createHarness()
    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emitError('worker crashed')
      }
    }
    const createWorker = vi.fn(() => worker)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker, createRequestId }),
    })

    await expect(orchestrator.processDocuments([document('a')])).rejects.toMatchObject({
      code: 'initialization_failed',
    })
    expect(createWorker).toHaveBeenCalledTimes(1)

    fake.responder = (request, fakeWorker) => {
      if (request.type === 'init') {
        fakeWorker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        fakeWorker.emit({ type: 'result', id: request.id, document: recognized('ok') })
      }
    }

    const results = await orchestrator.processDocuments([document('a')])

    expect(results[0]?.status).toBe('completed')
    expect(createWorker).toHaveBeenCalledTimes(2)
  })

  it('transfers the original image bytes to the worker', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a')])

    const request = recognizeRequests(fake)[0]
    expect(request?.image).toMatchObject({
      kind: 'buffer',
      id: 'img-a',
      name: 'img-a.png',
      mimeType: 'image/png',
      width: 800,
      height: 1200,
    })
    if (request?.image.kind === 'buffer') {
      expect(fake.transfers[1]).toEqual([request.image.buffer])
    }
  })
})

describe('OCROrchestrator engine selection', () => {
  it('sends the requested engine identifier on initialization', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.initializeEngine('other')

    expect(fake.requests.find((request) => request.type === 'init')).toEqual({
      type: 'init',
      engineId: 'other',
    })
  })

  it('reuses the worker when the same engine is initialized again', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const createWorker = vi.fn(() => worker)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker, createRequestId }),
    })

    await orchestrator.initializeEngine('tesseract')
    await orchestrator.initializeEngine('tesseract')

    expect(createWorker).toHaveBeenCalledTimes(1)
    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)
  })

  it('creates a fresh worker and releases the previous one when switching engines', async () => {
    const workers: FakeWorker[] = []
    const createWorker = vi.fn(() => {
      const fake = new FakeWorker()
      workers.push(fake)
      return fake as unknown as Worker
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    await orchestrator.initializeEngine('tesseract')
    await orchestrator.initializeEngine('other')

    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(createWorker).toHaveBeenNthCalledWith(1, 'tesseract')
    expect(createWorker).toHaveBeenNthCalledWith(2, 'other')
    // The engine that was replaced is released before the new one is loaded.
    expect(workers[0]?.requests.at(-1)).toEqual({ type: 'terminate' })
    expect(workers[1]?.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'other',
    })
  })

  it('runs a batch with the requested engine', async () => {
    const { worker, fake, createRequestId } = createHarness()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => worker, createRequestId }),
    })

    await orchestrator.processDocuments([document('a')], { engineId: 'other' })

    expect(fake.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'other',
    })
  })

  it('switches the worker when a later batch selects another engine', async () => {
    const workers: FakeWorker[] = []
    const createWorker = vi.fn(() => {
      const fake = new FakeWorker()
      workers.push(fake)
      return fake as unknown as Worker
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    await orchestrator.processDocuments([document('a')], { engineId: 'first' })
    await orchestrator.processDocuments([document('b')], { engineId: 'second' })

    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(workers[0]?.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'first',
    })
    expect(workers[1]?.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'second',
    })
  })

  it('keeps the loaded worker consistent when two engines are initialized concurrently', async () => {
    const workers: FakeWorker[] = []
    const createWorker = vi.fn(() => {
      const fake = new FakeWorker()
      workers.push(fake)
      return fake as unknown as Worker
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    await Promise.all([
      orchestrator.initializeEngine('first'),
      orchestrator.initializeEngine('second'),
    ])

    // The two requests are serialized, so the second engine replaces the first
    // and the worker that is finally loaded matches the engine that was
    // requested last.
    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(workers[0]?.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'first',
    })
    expect(workers[1]?.requests.find((request) => request.type === 'init')).toMatchObject({
      engineId: 'second',
    })

    // A batch that selects the last engine reuses its worker instead of running
    // on the worker that loaded the other engine.
    await orchestrator.processDocuments([document('c')], { engineId: 'second' })

    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(recognizeRequests(workers[1] as FakeWorker)).toHaveLength(1)
    expect(recognizeRequests(workers[0] as FakeWorker)).toHaveLength(0)
  })

  it('does not load a queued engine after the orchestrator is terminated', async () => {
    const first = new FakeWorker()
    // The first initialization never becomes ready, so the second stays queued.
    first.responder = () => undefined
    const createWorker = vi.fn(() => first as unknown as Worker)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    const firstRun = orchestrator.initializeEngine('first')
    // Let the first queued task start and create its worker before the second
    // request is queued and the orchestrator is terminated.
    await vi.waitFor(() => expect(createWorker).toHaveBeenCalledTimes(1))
    const secondRun = orchestrator.initializeEngine('second')

    await orchestrator.terminate()

    await expect(firstRun).rejects.toMatchObject({ code: 'aborted' })
    await expect(secondRun).rejects.toMatchObject({ code: 'aborted' })
    expect(createWorker).toHaveBeenCalledTimes(1)
  })
})
