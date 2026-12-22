import { describe, expect, it, vi } from 'vitest'

import {
  OCROrchestratorError,
  OCRWorkerSession,
  isOCROrchestratorAbortError,
  type OCRDocument,
  type OCREngineId,
  type OCRImageSource,
  type OCRProgress,
  type OCRWorkerRequest,
} from '../src/index.ts'

/** Build a recognized document for the given text. */
function document(text: string): OCRDocument {
  return { imageWidth: 800, imageHeight: 1200, text, blocks: [] }
}

/** Build an original image source backed by real, inspectable bytes. */
function imageSource(id: string, bytes: readonly number[] = [1, 2, 3, 4]): OCRImageSource {
  return {
    id,
    name: `${id}.png`,
    blob: new Blob([Uint8Array.from(bytes)], { type: 'image/png' }),
    width: 800,
    height: 1200,
    mimeType: 'image/png',
  }
}

/**
 * Minimal fake OCR Web Worker.
 *
 * It records every request and transfer list and lets a test install a
 * `responder` that reacts by emitting protocol responses through
 * {@link FakeWorker.emit}. The default responder answers `init` with `ready`
 * and every `recognize` with a result whose text is the transferred image id.
 */
class FakeWorker {
  /** Requests received from the session, in order. */
  readonly requests: OCRWorkerRequest[] = []

  /** Transfer lists passed together with each request. */
  readonly transfers: Transferable[][] = []

  /** When `true`, `postMessage` throws to emulate a synchronous send failure. */
  failPost = false

  /** Listeners subscribed by the session, keyed by event type. */
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>()

  /** Reacts to a request; overridden by individual tests. */
  responder: (request: OCRWorkerRequest, worker: FakeWorker) => void = (request, worker) => {
    if (request.type === 'init') {
      worker.emit({ type: 'ready' })
    } else if (request.type === 'recognize' && request.image.kind === 'buffer') {
      worker.emit({ type: 'result', id: request.id, document: document(request.image.id) })
    }
  }

  postMessage = (message: unknown, transfer: Transferable[] = []): void => {
    if (this.failPost) {
      throw new Error('postMessage failed')
    }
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

  /** Number of message listeners currently subscribed. */
  get messageListenerCount(): number {
    return this.listeners.get('message')?.size ?? 0
  }

  /** Deliver a message event to the session. */
  emit = (data: unknown): void => {
    const event = { data } as MessageEvent<unknown>
    for (const listener of [...(this.listeners.get('message') ?? [])]) {
      listener(event)
    }
  }

  /** Deliver a fatal `error` event to the session. */
  emitError = (message = 'worker crashed'): void => {
    const event = { message } as ErrorEvent
    for (const listener of [...(this.listeners.get('error') ?? [])]) {
      listener(event)
    }
  }

  /** Deliver a `messageerror` event to the session. */
  emitMessageError = (message = 'unreadable message'): void => {
    const event = { message } as ErrorEvent
    for (const listener of [...(this.listeners.get('messageerror') ?? [])]) {
      listener(event)
    }
  }
}

/** Create a session over a single fake worker with a counter-based id generator. */
function createHarness(engineId: OCREngineId = 'tesseract'): {
  session: OCRWorkerSession
  fake: FakeWorker
  createWorker: ReturnType<typeof vi.fn>
} {
  const fake = new FakeWorker()
  const createWorker = vi.fn(() => fake as unknown as Worker)
  let counter = 0
  const session = new OCRWorkerSession(engineId, {
    createWorker,
    createRequestId: () => `req-${(counter += 1)}`,
  })
  return { session, fake, createWorker }
}

/** Build a Blob whose bytes are only released on demand. */
function gatedBlob(): { blob: Blob; started: () => boolean; release: () => void } {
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
  return { blob, started: () => started, release }
}

describe('OCRWorkerSession initialize', () => {
  it('does not create a worker before the first use', () => {
    const createWorker = vi.fn(() => new FakeWorker() as unknown as Worker)

    new OCRWorkerSession('tesseract', { createWorker, createRequestId: () => 'req-1' })

    expect(createWorker).not.toHaveBeenCalled()
  })

  it('creates the worker for the engine and reports readiness once', async () => {
    const { session, fake, createWorker } = createHarness('other')

    await session.initialize()

    expect(createWorker).toHaveBeenCalledWith('other')
    expect(fake.requests).toEqual([{ type: 'init', engineId: 'other' }])
    expect(session.isInitialized).toBe(true)
    expect(fake.messageListenerCount).toBe(1)
  })

  it('is a no-op when already initialized', async () => {
    const { session, fake } = createHarness()

    await session.initialize()
    await session.initialize()

    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)
  })

  it('shares a single in-flight initialization', async () => {
    const { session, fake, createWorker } = createHarness()
    fake.responder = () => undefined

    const first = session.initialize()
    const second = session.initialize()

    expect(createWorker).toHaveBeenCalledTimes(1)
    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)

    fake.emit({ type: 'ready' })
    await Promise.all([first, second])

    expect(session.isInitialized).toBe(true)
  })

  it('forwards initialization progress without a request id', async () => {
    const { session, fake } = createHarness()
    const progress: OCRProgress = { status: 'initializing', progress: 0.5 }
    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'progress', id: null, progress })
        worker.emit({ type: 'ready' })
      }
    }
    const seen: OCRProgress[] = []

    await session.initialize((value) => seen.push(value))

    expect(seen).toEqual([progress])
  })

  it('reports an initialization failure and allows a retry on the same worker', async () => {
    const { session, fake, createWorker } = createHarness()
    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({
          type: 'error',
          id: null,
          error: { code: 'initialization_failed', message: 'core unavailable' },
        })
      }
    }

    await expect(session.initialize()).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'initialization_failed',
    })
    expect(session.isInitialized).toBe(false)

    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'ready' })
      }
    }

    await session.initialize()

    expect(session.isInitialized).toBe(true)
    expect(createWorker).toHaveBeenCalledTimes(1)
  })

  it('rejects a pending initialization when the worker crashes', async () => {
    const { session, fake } = createHarness()
    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emitError('cannot load the ONNX Runtime WASM runtime')
      }
    }

    const error = await session.initialize().catch((value: unknown) => value)

    expect(error).toBeInstanceOf(OCROrchestratorError)
    expect(error).toMatchObject({ code: 'initialization_failed' })
    expect((error as Error).message).toContain('cannot load the ONNX Runtime WASM runtime')
    expect(session.isInitialized).toBe(false)
    // The dead worker is detached so a later run starts from a clean state.
    expect(fake.messageListenerCount).toBe(0)
    expect(fake.requests.at(-1)).toEqual({ type: 'terminate' })
  })

  it('rejects a pending initialization on a messageerror', async () => {
    const { session, fake } = createHarness()
    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emitMessageError('unreadable message')
      }
    }

    await expect(session.initialize()).rejects.toMatchObject({
      code: 'initialization_failed',
    })
    expect(session.isInitialized).toBe(false)
  })

  it('rejects when postMessage throws synchronously during initialization', async () => {
    const { session, fake } = createHarness()
    fake.failPost = true

    await expect(session.initialize()).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'initialization_failed',
    })
    expect(session.isInitialized).toBe(false)
  })
})

describe('OCRWorkerSession recognize', () => {
  it('transfers the original bytes with their coordinates and sizes', async () => {
    const { session, fake } = createHarness()
    await session.initialize()

    await session.recognize(imageSource('img-1', [9, 8, 7, 6]))

    const index = fake.requests.findIndex((request) => request.type === 'recognize')
    const request = fake.requests[index]
    expect(request).toMatchObject({
      type: 'recognize',
      id: 'req-1',
      image: {
        kind: 'buffer',
        id: 'img-1',
        name: 'img-1.png',
        mimeType: 'image/png',
        width: 800,
        height: 1200,
      },
    })
    if (request?.type !== 'recognize' || request.image.kind !== 'buffer') {
      throw new Error('expected a buffer recognize request')
    }
    expect([...new Uint8Array(request.image.buffer)]).toEqual([9, 8, 7, 6])
    expect(fake.transfers[index]).toEqual([request.image.buffer])
  })

  it('correlates results by request id', async () => {
    const { session, fake } = createHarness()
    await session.initialize()

    const first = await session.recognize(imageSource('img-1'))
    const second = await session.recognize(imageSource('img-2'))

    expect(first.text).toBe('img-1')
    expect(second.text).toBe('img-2')
    expect(
      fake.requests.filter((request) => request.type === 'recognize').map((request) => request.id),
    ).toEqual(['req-1', 'req-2'])
  })

  it('reuses one initialized worker for several recognitions', async () => {
    const { session, fake, createWorker } = createHarness()

    await session.initialize()
    await session.recognize(imageSource('img-1'))
    await session.recognize(imageSource('img-2'))

    expect(createWorker).toHaveBeenCalledTimes(1)
    expect(fake.requests.filter((request) => request.type === 'init')).toHaveLength(1)
  })

  it('ignores an invalid, unknown or unrequested response', async () => {
    const { session, fake } = createHarness()
    await session.initialize()
    fake.responder = () => undefined

    const recognition = session.recognize(imageSource('img-1'))
    await vi.waitFor(() =>
      expect(fake.requests.some((request) => request.type === 'recognize')).toBe(true),
    )

    fake.emit(null)
    fake.emit({ type: 'bogus' })
    fake.emit({ type: 'result', id: 'unknown', document: document('nope') })
    fake.emit({ type: 'result', id: 'req-1', document: document('ok') })

    await expect(recognition).resolves.toMatchObject({ text: 'ok' })
  })

  it('forwards recognition progress tagged with the request id', async () => {
    const { session, fake } = createHarness()
    const initProgress: OCRProgress = { status: 'initializing', progress: 0.5 }
    const recognizeProgress: OCRProgress = { status: 'recognizing', progress: 0.25 }
    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'progress', id: null, progress: initProgress })
        worker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        worker.emit({ type: 'progress', id: request.id, progress: recognizeProgress })
        worker.emit({ type: 'result', id: request.id, document: document('ok') })
      }
    }
    const seen: OCRProgress[] = []
    await session.initialize((value) => seen.push(value))

    await session.recognize(imageSource('img-1'))

    // Only initialization progress reaches the initialization callback; the
    // per-document fraction is not surfaced separately by the session.
    expect(seen).toEqual([initProgress])
  })

  it('reports a recognition failure from the worker', async () => {
    const { session, fake } = createHarness()
    fake.responder = (request, worker) => {
      if (request.type === 'init') {
        worker.emit({ type: 'ready' })
      } else if (request.type === 'recognize') {
        worker.emit({
          type: 'error',
          id: request.id,
          error: { code: 'unsupported_image', message: 'Cannot rasterize the bitmap' },
        })
      }
    }
    await session.initialize()

    await expect(session.recognize(imageSource('img-1'))).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'unsupported_image',
    })
    // The failure stays on its own request; the session keeps the worker.
    expect(session.isInitialized).toBe(true)
  })

  it('rejects when postMessage throws synchronously during recognition', async () => {
    const { session, fake } = createHarness()
    await session.initialize()
    fake.failPost = true

    await expect(session.recognize(imageSource('img-1'))).rejects.toMatchObject({
      name: 'OCROrchestratorError',
      code: 'recognition_failed',
    })
  })
})

describe('OCRWorkerSession terminate', () => {
  it('is a no-op without a worker', async () => {
    const createWorker = vi.fn(() => new FakeWorker() as unknown as Worker)
    const session = new OCRWorkerSession('tesseract', {
      createWorker,
      createRequestId: () => 'req-1',
    })

    await expect(session.terminate()).resolves.toBeUndefined()
    expect(createWorker).not.toHaveBeenCalled()
  })

  it('detaches listeners, sends terminate and settles a pending recognition', async () => {
    const { session, fake } = createHarness()
    await session.initialize()
    fake.responder = () => undefined

    const recognition = session.recognize(imageSource('img-1'))
    await vi.waitFor(() =>
      expect(fake.requests.some((request) => request.type === 'recognize')).toBe(true),
    )

    const termination = session.terminate()

    const error = await recognition.catch((value: unknown) => value)
    expect(isOCROrchestratorAbortError(error)).toBe(true)
    await termination

    expect(fake.requests.at(-1)).toEqual({ type: 'terminate' })
    expect(fake.messageListenerCount).toBe(0)
    expect(session.isInitialized).toBe(false)
  })

  it('settles a recognition whose image bytes are still being read', async () => {
    const { session, fake } = createHarness()
    await session.initialize()
    const gated = gatedBlob()
    const source: OCRImageSource = { ...imageSource('img-1'), blob: gated.blob }

    const recognition = session.recognize(source)
    await vi.waitFor(() => expect(gated.started()).toBe(true))
    expect(fake.requests.some((request) => request.type === 'recognize')).toBe(false)

    await session.terminate()
    gated.release()

    const error = await recognition.catch((value: unknown) => value)
    expect(isOCROrchestratorAbortError(error)).toBe(true)
  })

  it('can be restarted after termination with a fresh worker', async () => {
    const workers: FakeWorker[] = []
    const createWorker = vi.fn(() => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker as unknown as Worker
    })
    const session = new OCRWorkerSession('tesseract', {
      createWorker,
      createRequestId: () => 'req-1',
    })

    await session.initialize()
    await session.terminate()
    await session.initialize()

    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(workers[0]?.messageListenerCount).toBe(0)
    expect(session.isInitialized).toBe(true)
  })
})

describe('OCRWorkerSession isolation', () => {
  it('does not let a released worker change the state of a new session', async () => {
    const oldWorker = new FakeWorker()
    const released = new OCRWorkerSession('tesseract', {
      createWorker: () => oldWorker as unknown as Worker,
      createRequestId: () => 'req-1',
    })
    await released.initialize()
    await released.terminate()

    const newWorker = new FakeWorker()
    const current = new OCRWorkerSession('tesseract', {
      createWorker: () => newWorker as unknown as Worker,
      createRequestId: () => 'req-1',
    })
    await current.initialize()
    newWorker.responder = () => undefined

    let settled = false
    const recognition = current.recognize(imageSource('img-1')).then((value) => {
      settled = true
      return value
    })
    await vi.waitFor(() =>
      expect(newWorker.requests.some((request) => request.type === 'recognize')).toBe(true),
    )

    // A late result on the released worker is not observed by the new session.
    oldWorker.emit({ type: 'result', id: 'req-1', document: document('stale') })
    await Promise.resolve()
    expect(settled).toBe(false)

    newWorker.emit({ type: 'result', id: 'req-1', document: document('fresh') })
    await expect(recognition).resolves.toMatchObject({ text: 'fresh' })
  })

  it('recreates the worker and recovers after a crash', async () => {
    const workers: FakeWorker[] = []
    const createWorker = vi.fn(() => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker as unknown as Worker
    })
    const session = new OCRWorkerSession('tesseract', {
      createWorker,
      createRequestId: () => 'req-1',
    })
    await session.initialize()
    const first = workers[0]
    if (!first) {
      throw new Error('expected the session to create a worker')
    }
    first.responder = (request, worker) => {
      if (request.type === 'recognize') {
        worker.emitError('worker crashed during recognition')
      }
    }

    await expect(session.recognize(imageSource('img-1'))).rejects.toMatchObject({
      code: 'recognition_failed',
    })
    expect(session.isInitialized).toBe(false)

    await session.initialize()

    expect(createWorker).toHaveBeenCalledTimes(2)
    expect(session.isInitialized).toBe(true)
  })
})
