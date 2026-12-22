import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  OCROrchestrator as NeutralOCROrchestrator,
  OCRWorkerRuntime,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

import { OCROrchestrator } from '@/application/services/OCROrchestrator.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import { OCR_ERROR_MESSAGES, type OCRDocument } from '@/domain/ocr/index.ts'
import type { OCREngine } from '@confidentscan/ocr-core'

/**
 * Integration coverage for the autonomy, isolation and stability of the OCR
 * engines.
 *
 * The real {@link OCROrchestrator} drives the real {@link OCRWorkerRuntime}
 * through the real worker protocol, so the checks exercise the actual engine
 * switching, batching and shutdown logic. Only the concrete engine is replaced
 * (running Tesseract.js or ONNX Runtime Web in CI is neither deterministic nor
 * available); the replacement never touches the network, so the checks also
 * prove that both engines stay fully local.
 */

/** Build a recognized document carrying the engine and image it came from. */
function recognized(text: string): OCRDocument {
  return { imageWidth: 800, imageHeight: 1200, text, blocks: [] }
}

/** Build an uploaded document backed by real image bytes. */
function document(id: string): Document {
  return {
    id,
    image: {
      id: `img-${id}`,
      name: `${id}.png`,
      blob: new Blob(['pixels'], { type: 'image/png' }),
      width: 800,
      height: 1200,
      mimeType: 'image/png',
    },
    status: 'uploaded',
  }
}

/**
 * A fake OCR engine wired to the real worker runtime.
 *
 * The object behaves like a `Worker` from the orchestrator's point of view: it
 * records the requests and routes each of them to the real
 * {@link OCRWorkerRuntime}, whose responses are delivered back as message
 * events. The runtime owns the fake engine, so the main thread never touches it
 * directly.
 */
interface EngineWorker {
  /** Identifier of the engine this worker was created for. */
  readonly engineId: string

  /** The `Worker` handed to the orchestrator. */
  readonly worker: Worker

  /** Requests received from the orchestrator, in order. */
  readonly requests: OCRWorkerRequest[]

  /** Engine identifiers requested through `init` on the worker side. */
  readonly runtimeEngineIds: string[]

  /** Whether the worker closed itself after releasing the engine. */
  readonly isClosed: () => boolean

  /** Number of message listeners the orchestrator currently holds. */
  readonly listenerCount: () => number

  /** Resolves once every queued request has been handled by the runtime. */
  readonly flush: () => Promise<void>

  /** Mocked engine lifecycle used for assertions. */
  readonly initialize: ReturnType<typeof vi.fn>
  readonly recognize: ReturnType<typeof vi.fn>
  readonly terminate: ReturnType<typeof vi.fn>
}

/** Build an engine worker whose recognition is tagged with the engine id. */
function createEngineWorker(engineId: string): EngineWorker {
  const requests: OCRWorkerRequest[] = []
  const runtimeEngineIds: string[] = []
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const closed = { value: false }
  let emit: (response: OCRWorkerResponse) => void = () => undefined
  let tail: Promise<void> = Promise.resolve()

  const initialize = vi.fn(() => Promise.resolve())
  const recognize = vi.fn((image: ImageSource | ImageBitmap) =>
    Promise.resolve(recognized(`${engineId}:${(image as ImageSource).id}`)),
  )
  const terminate = vi.fn(() => Promise.resolve())
  const engine: OCREngine = { initialize, recognize, terminate }

  const scope = {
    postMessage: (response: OCRWorkerResponse): void => emit(response),
    close: (): void => {
      closed.value = true
    },
  }
  const runtime = new OCRWorkerRuntime(scope, (requestedEngineId) => {
    runtimeEngineIds.push(requestedEngineId)
    return engine
  })

  const worker = {
    postMessage: (message: unknown): void => {
      const request = message as OCRWorkerRequest
      requests.push(request)
      tail = tail.then(() => runtime.handleMessage(request)).catch(() => undefined)
    },
    addEventListener: (type: string, listener: (event: unknown) => void): void => {
      const set = listeners.get(type) ?? new Set<(event: unknown) => void>()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, listener: (event: unknown) => void): void => {
      listeners.get(type)?.delete(listener)
    },
  } as unknown as Worker

  emit = (response: OCRWorkerResponse): void => {
    for (const listener of [...(listeners.get('message') ?? [])]) {
      listener({ data: response })
    }
  }

  return {
    engineId,
    worker,
    requests,
    runtimeEngineIds,
    isClosed: () => closed.value,
    listenerCount: () => listeners.get('message')?.size ?? 0,
    flush: () => tail,
    initialize,
    recognize,
    terminate,
  }
}

/**
 * Build a worker factory that records every worker it creates.
 *
 * The optional `configure` hook runs on each freshly created worker, which lets
 * a test make one engine fail, block or answer differently before the
 * orchestrator starts using it.
 */
function createEngineFarm(configure?: (worker: EngineWorker) => void): {
  createWorker: (engineId: string) => Worker
  created: EngineWorker[]
} {
  const created: EngineWorker[] = []
  const createWorker = (engineId: string): Worker => {
    const engineWorker = createEngineWorker(engineId)
    configure?.(engineWorker)
    created.push(engineWorker)
    return engineWorker.worker
  }
  return { createWorker, created }
}

/** Collect every `recognize` request sent to a worker. */
function recognizeRequests(worker: EngineWorker): OCRWorkerRequest[] {
  return worker.requests.filter((request) => request.type === 'recognize')
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('OCR engine autonomy', () => {
  it('runs both engines without any network access', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('network access is forbidden')))
    const xhrSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.stubGlobal('XMLHttpRequest', xhrSpy)

    const { createWorker } = createEngineFarm()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    const tesseract = await orchestrator.processDocuments([document('t1')], {
      engineId: 'tesseract',
    })
    const paddleocr = await orchestrator.processDocuments([document('p1')], {
      engineId: 'paddleocr',
    })

    expect(tesseract[0]?.ocrDocument?.text).toBe('tesseract:img-t1')
    expect(paddleocr[0]?.ocrDocument?.text).toBe('paddleocr:img-p1')
    // Initializing and recognizing with either engine must never reach out to a
    // CDN or an application server: the models and runtime are served locally.
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(xhrSpy).not.toHaveBeenCalled()
  })
})

describe('OCR engine isolation', () => {
  it('gives every engine its own worker and releases the previous one on switch', async () => {
    const { createWorker, created } = createEngineFarm()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    await orchestrator.processDocuments([document('a')], { engineId: 'tesseract' })
    await orchestrator.processDocuments([document('b')], { engineId: 'paddleocr' })
    await Promise.all(created.map((worker) => worker.flush()))

    expect(created.map((worker) => worker.engineId)).toEqual(['tesseract', 'paddleocr'])
    const [tesseract, paddleocr] = created

    // The replaced engine is released and its worker closed, so two engines are
    // never alive at the same time and the old worker holds no listener.
    expect(tesseract?.runtimeEngineIds).toEqual(['tesseract'])
    expect(tesseract?.requests.at(-1)).toEqual({ type: 'terminate' })
    expect(tesseract?.terminate).toHaveBeenCalledTimes(1)
    expect(tesseract?.isClosed()).toBe(true)
    expect(tesseract?.listenerCount()).toBe(0)

    // The selected engine keeps its own worker alive and untouched.
    expect(paddleocr?.runtimeEngineIds).toEqual(['paddleocr'])
    expect(paddleocr?.requests.some((request) => request.type === 'terminate')).toBe(false)
    expect(paddleocr?.terminate).not.toHaveBeenCalled()
    expect(paddleocr?.isClosed()).toBe(false)
  })

  it('offloads recognition to the worker instead of running it on the main thread', async () => {
    const { createWorker, created } = createEngineFarm()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    await orchestrator.processDocuments([document('a'), document('b')], {
      engineId: 'tesseract',
    })
    await Promise.all(created.map((worker) => worker.flush()))

    const worker = created[0]
    // The main thread drives the engine only through protocol messages: one
    // `recognize` message per document, handled by the worker runtime.
    expect(recognizeRequests(worker as EngineWorker)).toHaveLength(2)
    expect(worker?.recognize).toHaveBeenCalledTimes(2)
  })
})

describe('OCR engine stability', () => {
  it('reuses one worker and loads the engine once across repeated runs', async () => {
    const { createWorker, created } = createEngineFarm()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    for (let index = 0; index < 5; index += 1) {
      await orchestrator.processDocuments([document(`d${index}`)], { engineId: 'tesseract' })
    }
    await Promise.all(created.map((worker) => worker.flush()))

    expect(created).toHaveLength(1)
    expect(created[0]?.initialize).toHaveBeenCalledTimes(1)
    expect(created[0]?.requests.filter((request) => request.type === 'init')).toHaveLength(1)
    expect(created[0]?.requests.some((request) => request.type === 'terminate')).toBe(false)
    expect(created[0]?.isClosed()).toBe(false)
  })

  it('releases every replaced engine when switching back and forth', async () => {
    const { createWorker, created } = createEngineFarm()
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })
    const sequence = ['tesseract', 'paddleocr', 'tesseract', 'paddleocr', 'tesseract', 'paddleocr']

    for (const [index, engineId] of sequence.entries()) {
      await orchestrator.processDocuments([document(`d${index}`)], { engineId })
    }
    await Promise.all(created.map((worker) => worker.flush()))

    expect(created.map((worker) => worker.engineId)).toEqual(sequence)

    const replaced = created.slice(0, -1)
    const last = created.at(-1)
    // Every replaced worker is released exactly once and leaves no listener or
    // live engine behind, so repeated switching cannot accumulate memory.
    for (const worker of replaced) {
      expect(worker.terminate).toHaveBeenCalledTimes(1)
      expect(worker.isClosed()).toBe(true)
      expect(worker.listenerCount()).toBe(0)
    }
    // Only the most recently selected engine stays alive.
    expect(last?.terminate).not.toHaveBeenCalled()
    expect(last?.isClosed()).toBe(false)
  })

  it('keeps an in-flight batch on its engine while a later batch switches', async () => {
    let releaseTesseract: () => void = () => undefined
    const { createWorker, created } = createEngineFarm((worker) => {
      if (worker.engineId === 'tesseract') {
        worker.recognize.mockImplementation(
          (image: ImageSource | ImageBitmap) =>
            new Promise<OCRDocument>((resolve) => {
              releaseTesseract = () => resolve(recognized(`tesseract:${(image as ImageSource).id}`))
            }),
        )
      }
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    const firstBatch = orchestrator.processDocuments([document('a')], { engineId: 'tesseract' })
    await vi.waitFor(() => expect(created).toHaveLength(1))
    await vi.waitFor(() => expect(created[0]?.recognize).toHaveBeenCalledTimes(1))

    // The switch is requested while the first batch is still recognizing; it is
    // queued behind it, so no second engine is created yet.
    const secondBatch = orchestrator.processDocuments([document('b')], { engineId: 'paddleocr' })
    expect(created).toHaveLength(1)

    releaseTesseract()
    const [firstResults, secondResults] = await Promise.all([firstBatch, secondBatch])
    await Promise.all(created.map((worker) => worker.flush()))

    // Each batch keeps the engine it was started with: results are never mixed.
    expect(firstResults[0]?.ocrDocument?.text).toBe('tesseract:img-a')
    expect(secondResults[0]?.ocrDocument?.text).toBe('paddleocr:img-b')
    expect(created.map((worker) => worker.engineId)).toEqual(['tesseract', 'paddleocr'])
    // The switch still released the engine of the finished batch.
    expect(created[0]?.terminate).toHaveBeenCalledTimes(1)
    expect(created[0]?.isClosed()).toBe(true)
  })

  it('reports a clear error when an engine fails to load and stays usable afterwards', async () => {
    const { createWorker, created } = createEngineFarm((worker) => {
      if (worker.engineId === 'paddleocr') {
        worker.initialize.mockRejectedValueOnce({
          code: 'initialization_failed',
          message: 'models missing',
        })
      }
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    await expect(
      orchestrator.processDocuments([document('a')], { engineId: 'paddleocr' }),
    ).rejects.toMatchObject({
      code: 'initialization_failed',
      message: OCR_ERROR_MESSAGES.initialization_failed,
    })

    // A failed load does not leak a half-initialized engine or wedge the batch:
    // the retry reuses the same worker and initializes it once more.
    const results = await orchestrator.processDocuments([document('b')], { engineId: 'paddleocr' })
    await Promise.all(created.map((worker) => worker.flush()))

    expect(results[0]?.status).toBe('completed')
    expect(results[0]?.ocrDocument?.text).toBe('paddleocr:img-b')
    expect(created).toHaveLength(1)
    expect(created[0]?.initialize).toHaveBeenCalledTimes(2)
  })

  it('marks a failed document with a user-facing reason and continues the batch', async () => {
    const { createWorker, created } = createEngineFarm((worker) => {
      worker.recognize.mockImplementation((image: ImageSource | ImageBitmap) => {
        const id = (image as ImageSource).id
        if (id === 'img-bad') {
          const error = new Error('blurred') as Error & { code: string }
          error.code = 'recognition_failed'
          return Promise.reject(error)
        }
        return Promise.resolve(recognized(`${worker.engineId}:${id}`))
      })
    })
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker }),
    })

    const results = await orchestrator.processDocuments(
      [document('good'), document('bad'), document('good2')],
      { engineId: 'paddleocr' },
    )
    await Promise.all(created.map((worker) => worker.flush()))

    expect(results.map((result) => result.status)).toEqual(['completed', 'failed', 'completed'])
    expect(results[1]?.ocrError).toEqual({
      code: 'recognition_failed',
      message: OCR_ERROR_MESSAGES.recognition_failed,
    })
    expect(results[0]?.ocrDocument?.text).toBe('paddleocr:img-good')
    expect(results[2]?.ocrDocument?.text).toBe('paddleocr:img-good2')
  })
})
