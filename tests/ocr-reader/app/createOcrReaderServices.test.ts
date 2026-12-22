import { describe, expect, it, vi } from 'vitest'

import { createOcrReaderServices } from '../../../apps/ocr-reader/src/app/composition/createOcrReaderServices.ts'
import { createReaderTasks } from '../../../apps/ocr-reader/src/application/services/createReaderTasks.ts'
import {
  OCRWorkerRuntime,
  type OCREngine,
  type OCRImageSource,
  type OCRTask,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

/** Build a neutral task backed by real bytes. */
function task(id: string): OCRTask {
  const image: OCRImageSource = {
    id: `img-${id}`,
    name: `${id}.png`,
    blob: new Blob(['pixels'], { type: 'image/png' }),
    width: 800,
    height: 1200,
    mimeType: 'image/png',
  }
  return { id, image }
}

/** Build a fake engine whose recognition echoes the engine id and image name. */
function createFakeEngine(engineId: string): OCREngine {
  return {
    initialize: () => Promise.resolve(),
    recognize: (image) => {
      const name = 'name' in image ? image.name : 'bitmap'
      const width = 'width' in image ? image.width : 0
      const height = 'height' in image ? image.height : 0
      return Promise.resolve({
        imageWidth: width,
        imageHeight: height,
        text: `${engineId}:${name}`,
        blocks: [],
      })
    },
    terminate: () => Promise.resolve(),
  }
}

/** Wire a real runtime to a message listener like the real worker bootstrap. */
function createFakeWorker(engineId: string): Worker {
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  let tail: Promise<void> = Promise.resolve()

  const runtime = new OCRWorkerRuntime(
    {
      postMessage: (response: OCRWorkerResponse) => {
        for (const listener of [...(listeners.get('message') ?? [])]) {
          listener({ data: response })
        }
      },
    },
    () => createFakeEngine(engineId),
  )

  return {
    postMessage: (message: unknown) => {
      const request = message as OCRWorkerRequest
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
}

describe('createOcrReaderServices', () => {
  it('creates no worker while the graph is assembled', () => {
    const createWorker = vi.fn<(engineId: string) => Worker>()

    const services = createOcrReaderServices({ createWorker })

    expect(services).toBeDefined()
    expect(createWorker).not.toHaveBeenCalled()
  })

  it('exposes the reader upload service and independent graphs', () => {
    const first = createOcrReaderServices({ createWorker: () => createFakeWorker('tesseract') })
    const second = createOcrReaderServices({ createWorker: () => createFakeWorker('tesseract') })

    expect(first.createTasks).toBe(createReaderTasks)
    expect(first).not.toBe(second)
  })

  it('recognizes a batch through the neutral orchestrator with a fake worker', async () => {
    const createWorker = vi.fn((engineId: string) => createFakeWorker(engineId))
    const services = createOcrReaderServices({ createWorker })

    const outcomes = await services.processTasks([task('a'), task('b')], {
      engineId: 'tesseract',
      preprocessingEnabled: true,
    })

    expect(createWorker).toHaveBeenCalledTimes(1)
    expect(createWorker).toHaveBeenCalledWith('tesseract')
    expect(outcomes.map((outcome) => outcome.taskId)).toEqual(['a', 'b'])
    expect(outcomes.map((outcome) => outcome.result)).toMatchObject([
      { status: 'recognized', document: { text: 'tesseract:a.png' } },
      { status: 'recognized', document: { text: 'tesseract:b.png' } },
    ])

    await services.terminate()
  })

  it('loads a selected engine without recognizing anything', async () => {
    const createWorker = vi.fn((engineId: string) => createFakeWorker(engineId))
    const services = createOcrReaderServices({ createWorker })

    await services.initializeEngine('paddleocr')

    expect(createWorker).toHaveBeenCalledWith('paddleocr')

    await services.terminate()
  })
})
