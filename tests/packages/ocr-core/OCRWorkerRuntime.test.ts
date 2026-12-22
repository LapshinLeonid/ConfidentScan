import { describe, expect, it, vi } from 'vitest'

import {
  OCRWorkerRuntime,
  type OCRDocument,
  type OCREngine,
  type OCRError,
  type OCRImageSource,
  type OCRProgress,
  type OCRWorkerBufferImage,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

const DOCUMENT: OCRDocument = {
  imageWidth: 800,
  imageHeight: 1200,
  text: 'Иванов',
  blocks: [
    {
      id: 'block-0',
      text: 'Иванов',
      confidence: 93,
      bounds: { x: 10, y: 20, width: 60, height: 20 },
    },
  ],
}

/** A fake worker scope recording every posted response. */
function createFakeScope(): {
  messages: OCRWorkerResponse[]
  close: ReturnType<typeof vi.fn>
  scope: { postMessage: (message: OCRWorkerResponse) => void; close: () => void }
} {
  const messages: OCRWorkerResponse[] = []
  const close = vi.fn()
  return {
    messages,
    close,
    scope: {
      postMessage: (message) => messages.push(message),
      close,
    },
  }
}

/** A fake OCR engine with recorded calls. */
function createFakeEngine(): {
  engine: OCREngine
  initialize: ReturnType<typeof vi.fn>
  recognize: ReturnType<typeof vi.fn>
  terminate: ReturnType<typeof vi.fn>
} {
  const initialize = vi.fn(() => Promise.resolve())
  const recognize = vi.fn(() => Promise.resolve(DOCUMENT))
  const terminate = vi.fn(() => Promise.resolve())
  return { initialize, recognize, terminate, engine: { initialize, recognize, terminate } }
}

/** Build a buffer image payload backed by a real `ArrayBuffer`. */
function bufferImage(): OCRWorkerBufferImage {
  return {
    kind: 'buffer',
    id: 'img-1',
    name: 'scan.png',
    mimeType: 'image/png',
    width: 800,
    height: 1200,
    buffer: new ArrayBuffer(4),
  }
}

describe('OCRWorkerRuntime init', () => {
  it('initializes the engine once and reports readiness', async () => {
    const { engine, initialize } = createFakeEngine()
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'init' })

    expect(initialize).toHaveBeenCalledTimes(1)
    expect(messages).toEqual([{ type: 'ready' }])
  })

  it('reuses the engine without re-initializing it', async () => {
    const { engine, initialize } = createFakeEngine()
    const factory = vi.fn(() => engine)
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, factory)

    await runtime.handleMessage({ type: 'init' })
    await runtime.handleMessage({ type: 'init' })

    expect(factory).toHaveBeenCalledTimes(1)
    expect(initialize).toHaveBeenCalledTimes(1)
    expect(messages).toEqual([{ type: 'ready' }, { type: 'ready' }])
  })

  it('forwards initialization progress without a request id', async () => {
    const progress: OCRProgress = { status: 'initializing', progress: 0.5 }
    const { engine, initialize } = createFakeEngine()
    initialize.mockImplementation((onProgress?: (value: OCRProgress) => void) => {
      onProgress?.(progress)
      return Promise.resolve()
    })
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'init' })

    expect(messages).toEqual([{ type: 'progress', id: null, progress }, { type: 'ready' }])
  })

  it('reports an initialization failure and allows a retry', async () => {
    const { engine, initialize } = createFakeEngine()
    const error: OCRError = { code: 'initialization_failed', message: 'core unavailable' }
    initialize.mockRejectedValueOnce(error)
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'init' })
    expect(messages).toEqual([{ type: 'error', id: null, error }])

    initialize.mockResolvedValueOnce(undefined)
    await runtime.handleMessage({ type: 'init' })
    expect(messages.at(-1)).toEqual({ type: 'ready' })
  })
})

describe('OCRWorkerRuntime engine selection', () => {
  it('creates the engine for the requested identifier', async () => {
    const { engine } = createFakeEngine()
    const factory = vi.fn(() => engine)
    const { scope } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, factory)

    await runtime.handleMessage({ type: 'init', engineId: 'other' })

    expect(factory).toHaveBeenCalledWith('other')
  })

  it('falls back to the default engine when the identifier is omitted', async () => {
    const { engine } = createFakeEngine()
    const factory = vi.fn(() => engine)
    const { scope } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, factory)

    await runtime.handleMessage({ type: 'init' })

    expect(factory).toHaveBeenCalledWith('tesseract')
  })

  it('releases the current engine and creates a new one when the engine changes', async () => {
    const first = createFakeEngine()
    const second = createFakeEngine()
    const factory = vi.fn((engineId: string) =>
      engineId === 'other' ? second.engine : first.engine,
    )
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, factory)

    await runtime.handleMessage({ type: 'init', engineId: 'tesseract' })
    await runtime.handleMessage({ type: 'init', engineId: 'other' })

    expect(factory).toHaveBeenNthCalledWith(1, 'tesseract')
    expect(factory).toHaveBeenNthCalledWith(2, 'other')
    expect(first.terminate).toHaveBeenCalledTimes(1)
    expect(second.initialize).toHaveBeenCalledTimes(1)
    expect(messages).toEqual([{ type: 'ready' }, { type: 'ready' }])
  })

  it('recognizes with the default engine before any initialization', async () => {
    const { engine, recognize } = createFakeEngine()
    const factory = vi.fn(() => engine)
    const { scope } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, factory)

    await runtime.handleMessage({ type: 'recognize', id: 'run-1', image: bufferImage() })

    expect(factory).toHaveBeenCalledWith('tesseract')
    expect(recognize).toHaveBeenCalledTimes(1)
  })
})

describe('OCRWorkerRuntime recognize', () => {
  it('recognizes a bitmap image and returns the document', async () => {
    const { engine, recognize } = createFakeEngine()
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)
    const bitmap = {} as ImageBitmap

    await runtime.handleMessage({ type: 'init' })
    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { kind: 'bitmap', bitmap },
    })

    expect(recognize).toHaveBeenCalledWith(bitmap, expect.any(Function))
    expect(messages.at(-1)).toEqual({ type: 'result', id: 'run-1', document: DOCUMENT })
  })

  it('forwards the preprocessing mode from the request to the engine', async () => {
    const { engine, recognize } = createFakeEngine()
    const { scope } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)
    const bitmap = {} as ImageBitmap

    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { kind: 'bitmap', bitmap },
      preprocessingEnabled: false,
    })

    expect(recognize).toHaveBeenCalledWith(bitmap, expect.any(Function), {
      preprocessingEnabled: false,
    })
  })

  it('rebuilds an ImageSource from a buffer image', async () => {
    const { engine, recognize } = createFakeEngine()
    const { scope } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: bufferImage(),
    })

    const [image] = recognize.mock.calls[0] as [OCRImageSource]
    expect(image.id).toBe('img-1')
    expect(image.name).toBe('scan.png')
    expect(image.mimeType).toBe('image/png')
    expect(image.width).toBe(800)
    expect(image.height).toBe(1200)
    expect(image.blob).toBeInstanceOf(Blob)
    expect(image.blob.type).toBe('image/png')
  })

  it('forwards recognition progress tagged with the request id', async () => {
    const progress: OCRProgress = { status: 'recognizing', progress: 0.25 }
    const { engine, recognize } = createFakeEngine()
    recognize.mockImplementation((_image: unknown, onProgress?: (value: OCRProgress) => void) => {
      onProgress?.(progress)
      return Promise.resolve(DOCUMENT)
    })
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { kind: 'bitmap', bitmap: {} as ImageBitmap },
    })

    expect(messages).toEqual([
      { type: 'progress', id: 'run-1', progress },
      { type: 'result', id: 'run-1', document: DOCUMENT },
    ])
  })

  it('reports a recognition failure with the request id', async () => {
    const { engine, recognize } = createFakeEngine()
    const error: OCRError = { code: 'recognition_failed', message: 'not initialized' }
    recognize.mockRejectedValue(error)
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { kind: 'bitmap', bitmap: {} as ImageBitmap },
    })

    expect(messages).toEqual([{ type: 'error', id: 'run-1', error }])
  })

  it('wraps a non-OCR error with a recognition_failed code', async () => {
    const { engine, recognize } = createFakeEngine()
    recognize.mockRejectedValue(new Error('worker crashed'))
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { kind: 'bitmap', bitmap: {} as ImageBitmap },
    })

    expect(messages).toEqual([
      {
        type: 'error',
        id: 'run-1',
        error: { code: 'recognition_failed', message: 'worker crashed' },
      },
    ])
  })
})

describe('OCRWorkerRuntime terminate', () => {
  it('releases the engine and stops the worker', async () => {
    const { engine, terminate } = createFakeEngine()
    const { scope, close, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'init' })
    await runtime.handleMessage({ type: 'terminate' })

    expect(terminate).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
    expect(messages).toEqual([{ type: 'ready' }])
  })

  it('is a no-op when the engine was never created', async () => {
    const { scope, close } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => {
      throw new Error('must not be called')
    })

    await runtime.handleMessage({ type: 'terminate' })

    expect(close).toHaveBeenCalledTimes(1)
  })

  it('ignores messages received after termination', async () => {
    const { engine, initialize } = createFakeEngine()
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'terminate' })
    await runtime.handleMessage({ type: 'init' })

    expect(initialize).not.toHaveBeenCalled()
    expect(messages).toEqual([])
  })

  it('waits for an in-flight recognition before releasing the engine', async () => {
    const { engine, recognize, terminate } = createFakeEngine()
    let resolveRecognition: (() => void) | undefined
    recognize.mockImplementation(
      () =>
        new Promise<OCRDocument>((resolve) => {
          resolveRecognition = () => resolve(DOCUMENT)
        }),
    )
    const { scope } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    const recognizing = runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { kind: 'bitmap', bitmap: {} as ImageBitmap },
    })
    const terminating = runtime.handleMessage({ type: 'terminate' })

    await vi.waitFor(() => expect(recognize).toHaveBeenCalledTimes(1))
    expect(terminate).not.toHaveBeenCalled()

    resolveRecognition?.()
    await recognizing
    await terminating

    expect(terminate).toHaveBeenCalledTimes(1)
  })
})

describe('OCRWorkerRuntime protocol errors', () => {
  it('reports an unknown message without stopping the worker', async () => {
    const { engine } = createFakeEngine()
    const { scope, messages, close } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'bogus' })
    await runtime.handleMessage({ type: 'init' })

    expect(messages[0]).toEqual({
      type: 'error',
      id: null,
      error: { code: 'unknown_error', message: 'Unrecognized OCR worker message' },
    })
    expect(messages.at(-1)).toEqual({ type: 'ready' })
    expect(close).not.toHaveBeenCalled()
  })
})

describe('OCRWorkerRuntime ordering and isolation', () => {
  it('processes queued recognitions in arrival order and tags each result with its id', async () => {
    const firstDocument: OCRDocument = { ...DOCUMENT, text: 'first' }
    const secondDocument: OCRDocument = { ...DOCUMENT, text: 'second' }
    const { engine, recognize } = createFakeEngine()
    recognize.mockImplementation((image: unknown) => {
      const id = (image as { readonly id?: string }).id
      return Promise.resolve(id === 'img-2' ? secondDocument : firstDocument)
    })
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    const first = runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { ...bufferImage(), id: 'img-1' },
    })
    const second = runtime.handleMessage({
      type: 'recognize',
      id: 'run-2',
      image: { ...bufferImage(), id: 'img-2' },
    })

    await Promise.all([first, second])

    // The runtime serializes the requests, so the results keep the arrival
    // order and each carries the document of its own request.
    expect(messages).toEqual([
      { type: 'result', id: 'run-1', document: firstDocument },
      { type: 'result', id: 'run-2', document: secondDocument },
    ])
    expect(recognize).toHaveBeenCalledTimes(2)
  })

  it('does not leak a failed recognition into the next request', async () => {
    const { engine, recognize } = createFakeEngine()
    const error: OCRError = { code: 'recognition_failed', message: 'boom' }
    recognize.mockRejectedValueOnce(error).mockResolvedValueOnce(DOCUMENT)
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-1',
      image: { kind: 'bitmap', bitmap: {} as ImageBitmap },
    })
    await runtime.handleMessage({
      type: 'recognize',
      id: 'run-2',
      image: { kind: 'bitmap', bitmap: {} as ImageBitmap },
    })

    // The failure stays on its own request; the runtime keeps the engine and
    // answers the next request normally.
    expect(messages).toEqual([
      { type: 'error', id: 'run-1', error },
      { type: 'result', id: 'run-2', document: DOCUMENT },
    ])
  })
})
