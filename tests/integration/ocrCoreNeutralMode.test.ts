import { describe, expect, it } from 'vitest'

import {
  OCROrchestrator,
  OCRWorkerRuntime,
  mapPaddleOcrResultToOCRDocument,
  type OCREngine,
  type OCRImageSource,
  type OCRTask,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

/**
 * Integration coverage for the neutral OCR Core mode.
 *
 * A neutral consumer drives the public main-thread orchestration
 * ({@link OCROrchestrator}) of `@confidentscan/ocr-core`; the orchestrator talks the
 * worker protocol to a real {@link OCRWorkerRuntime} whose recognition is
 * mapped by the real neutral `mapPaddleOcrResultToOCRDocument`. Nothing here
 * imports the Medical Parser, so the run proves that the neutral core produces
 * a usable, ordered result — and that no medical field leaks into it — without
 * the application.
 */

/** Build an {@link OCRImageSource} backed by real bytes. */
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

/** Build a fake engine whose recognition uses the real neutral mapping. */
function createNeutralEngine(label: string): OCREngine {
  return {
    initialize: () => Promise.resolve(),
    recognize: (image) =>
      Promise.resolve(
        mapPaddleOcrResultToOCRDocument(
          [
            {
              text: label,
              box: { x: 10, y: 20, width: 100, height: 20, score: 1 },
              confidence: 0.9,
            },
          ],
          { width: image.width, height: image.height },
        ),
      ),
    terminate: () => Promise.resolve(),
  }
}

/** Wire a runtime to a message listener like the real worker bootstrap. */
function createNeutralWorker(engineId: string): {
  worker: Worker
  requests: OCRWorkerRequest[]
} {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const requests: OCRWorkerRequest[] = []
  let tail: Promise<void> = Promise.resolve()

  const runtime = new OCRWorkerRuntime(
    {
      postMessage: (response: OCRWorkerResponse) => {
        for (const listener of [...(listeners.get('message') ?? [])]) {
          listener({ data: response })
        }
      },
    },
    () => createNeutralEngine(`${engineId}:${engineId}`),
  )

  const worker = {
    postMessage: (message: unknown) => {
      const request = message as OCRWorkerRequest
      requests.push(request)
      tail = tail.then(() => runtime.handleMessage(request)).catch(() => undefined)
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      const set = listeners.get(type) ?? new Set<(event: unknown) => void>()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener)
    },
  } as unknown as Worker

  return { worker, requests }
}

/** Counter-based request-id generator that keeps the run deterministic. */
function createRequestId(): () => string {
  let counter = 0
  return () => `req-${(counter += 1)}`
}

describe('neutral OCR core integration', () => {
  it('recognizes a batch through the public main-thread orchestration', async () => {
    const workers: ReturnType<typeof createNeutralWorker>[] = []
    const orchestrator = new OCROrchestrator({
      createWorker: (engineId) => {
        const neutral = createNeutralWorker(engineId)
        workers.push(neutral)
        return neutral.worker
      },
      createRequestId: createRequestId(),
    })

    const outcomes = await orchestrator.processTasks([task('a'), task('b')], {
      engineId: 'paddleocr',
    })

    expect(outcomes.map((outcome) => outcome.taskId)).toEqual(['a', 'b'])
    expect(outcomes.map((outcome) => outcome.result)).toEqual([
      {
        status: 'recognized',
        document: {
          imageWidth: 800,
          imageHeight: 1200,
          text: 'paddleocr:paddleocr',
          blocks: [
            {
              id: 'block-0',
              text: 'paddleocr:paddleocr',
              confidence: 90,
              bounds: { x: 10, y: 20, width: 100, height: 20 },
            },
          ],
        },
      },
      {
        status: 'recognized',
        document: {
          imageWidth: 800,
          imageHeight: 1200,
          text: 'paddleocr:paddleocr',
          blocks: [
            {
              id: 'block-0',
              text: 'paddleocr:paddleocr',
              confidence: 90,
              bounds: { x: 10, y: 20, width: 100, height: 20 },
            },
          ],
        },
      },
    ])
    // The neutral document carries no medical field.
    const first = outcomes[0]?.result
    if (first?.status === 'recognized') {
      expect(first.document.blocks[0]).not.toHaveProperty('prefixRetry')
      expect(first.document).not.toHaveProperty('preprocessing')
    }
  })

  it('runs both engines through their own fake factories without mixing results', async () => {
    const orchestrator = new OCROrchestrator({
      createWorker: (engineId) => createNeutralWorker(engineId).worker,
      createRequestId: createRequestId(),
    })

    const tesseract = await orchestrator.processTasks([task('t1')], { engineId: 'tesseract' })
    const paddleocr = await orchestrator.processTasks([task('p1')], { engineId: 'paddleocr' })

    expect(tesseract[0]?.result).toMatchObject({
      status: 'recognized',
      document: { text: 'tesseract:tesseract' },
    })
    expect(paddleocr[0]?.result).toMatchObject({
      status: 'recognized',
      document: { text: 'paddleocr:paddleocr' },
    })
  })

  it('forwards the preprocessing mode to the worker for the whole batch', async () => {
    const workers: ReturnType<typeof createNeutralWorker>[] = []
    const orchestrator = new OCROrchestrator({
      createWorker: (engineId) => {
        const neutral = createNeutralWorker(engineId)
        workers.push(neutral)
        return neutral.worker
      },
      createRequestId: createRequestId(),
    })

    await orchestrator.processTasks([task('a')], { preprocessingEnabled: true })
    await orchestrator.processTasks([task('b')], { preprocessingEnabled: false })

    const recognizeRequests = workers[0]?.requests.filter(
      (request): request is Extract<OCRWorkerRequest, { type: 'recognize' }> =>
        request.type === 'recognize',
    )
    expect(recognizeRequests?.map((request) => request.preprocessingEnabled)).toEqual([true, false])
  })
})
