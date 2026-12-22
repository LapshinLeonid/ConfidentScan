import { describe, expect, it, vi } from 'vitest'

import {
  OCRWorkerRuntime,
  type OCRDocument,
  type OCREngine,
  type OCRWorkerBufferImage,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

const DOCUMENT: OCRDocument = {
  imageWidth: 800,
  imageHeight: 1200,
  text: 'neutral',
  blocks: [
    {
      id: 'block-0',
      text: 'neutral',
      confidence: 90,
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

/** A fake neutral OCR engine with recorded calls. */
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

describe('reader neutral worker runtime', () => {
  it('initializes the engine once and reports readiness', async () => {
    const { engine, initialize } = createFakeEngine()
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'init', engineId: 'paddleocr' })

    expect(initialize).toHaveBeenCalledTimes(1)
    expect(messages).toEqual([{ type: 'ready' }])
  })

  it('recognizes an image with the initialized engine', async () => {
    const { engine, recognize } = createFakeEngine()
    const { scope, messages } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'init', engineId: 'tesseract' })
    await runtime.handleMessage({ type: 'recognize', id: 'req-1', image: bufferImage() })

    expect(recognize).toHaveBeenCalledTimes(1)
    expect(messages).toEqual([
      { type: 'ready' },
      { type: 'result', id: 'req-1', document: DOCUMENT },
    ])
  })

  it('releases the engine and closes the scope on terminate', async () => {
    const { engine, terminate } = createFakeEngine()
    const { scope, close } = createFakeScope()
    const runtime = new OCRWorkerRuntime(scope, () => engine)

    await runtime.handleMessage({ type: 'init', engineId: 'tesseract' })
    await runtime.handleMessage({ type: 'terminate' })

    expect(terminate).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })
})
