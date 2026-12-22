import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  OCROrchestrator as NeutralOCROrchestrator,
  OCRWorkerRuntime,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

import type { OCRBatchProgress } from '@/application/ports/OCROrchestrator.ts'
import { analyzeDocumentSections } from '@/application/services/BatchProcessingService.ts'
import { createDocuments } from '@/application/services/DocumentService.ts'
import { OCROrchestrator } from '@/application/services/OCROrchestrator.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import type { OCREngine, OCRProgressCallback } from '@confidentscan/ocr-core'
import { mapTesseractPageToOCRDocument } from '@confidentscan/ocr-core/tesseract-page-mapping'

import { decodeTo, imageFile, pngBytes } from '../helpers/imageFixtures.ts'
import { bbox, block, line, page, paragraph, word } from '../helpers/tesseractFixtures.ts'

/**
 * Integration coverage for the stage 2 OCR flow.
 *
 * Unlike the component tests, nothing on the OCR path is faked here: the real
 * {@link OCROrchestrator} talks the real worker protocol to the real
 * {@link OCRWorkerRuntime}, and the recognized page is mapped by the real
 * {@link mapTesseractPageToOCRDocument}. Only the recognition engine itself is
 * replaced, because running Tesseract.js in CI is neither deterministic nor
 * available; the replacement never touches the network, so the checks also
 * prove that initialization and recognition stay fully local.
 */

/** A synthetic Tesseract page with two words and their coordinates. */
const RECOGNIZED_PAGE = page(
  [
    block(
      [
        paragraph(
          [
            line(
              [word('Иванов', 95, bbox(10, 20, 70, 40)), word('И.И.', 88, bbox(80, 20, 110, 40))],
              'Иванов И.И.',
              92,
              bbox(10, 20, 110, 40),
            ),
          ],
          'Иванов И.И.',
          92,
          bbox(10, 20, 110, 40),
        ),
      ],
      'Иванов И.И.',
      92,
      bbox(10, 20, 110, 40),
    ),
  ],
  'Иванов И.И.',
)

/** A synthetic Tesseract page carrying a recognizable section heading. */
const SECTION_PAGE = page(
  [
    block(
      [
        paragraph(
          [
            line(
              [
                word('Сведения', 92, bbox(10, 20, 120, 44)),
                word('о', 92, bbox(130, 20, 150, 44)),
                word('пациенте', 92, bbox(160, 20, 270, 44)),
              ],
              'Сведения о пациенте',
              92,
              bbox(10, 20, 270, 44),
            ),
            line([word('Иванов', 92, bbox(10, 60, 120, 84))], 'Иванов', 92, bbox(10, 60, 120, 84)),
          ],
          'Сведения о пациенте\nИванов',
          92,
          bbox(10, 20, 270, 84),
        ),
      ],
      'Сведения о пациенте Иванов',
      92,
      bbox(10, 20, 270, 84),
    ),
  ],
  'Сведения о пациенте\nИванов',
)

/** A fixture engine whose recognition is mocked but whose mapping is real. */
function createFixtureEngine(): {
  engine: OCREngine
  initialize: ReturnType<typeof vi.fn>
  recognize: ReturnType<typeof vi.fn>
  terminate: ReturnType<typeof vi.fn>
} {
  const initialize = vi.fn(() => Promise.resolve())
  const recognize = vi.fn((image: ImageSource | ImageBitmap, onProgress?: OCRProgressCallback) => {
    onProgress?.({ status: 'recognizing', progress: 1 })
    return Promise.resolve(
      mapTesseractPageToOCRDocument(RECOGNIZED_PAGE, {
        width: image.width,
        height: image.height,
      }),
    )
  })
  const terminate = vi.fn(() => Promise.resolve())

  return { engine: { initialize, recognize, terminate }, initialize, recognize, terminate }
}

/**
 * Wire the orchestrator and the worker runtime together in-process.
 *
 * The returned object behaves like a `Worker` from the orchestrator's point of
 * view: it records the requests and transfer lists, and routes each request to
 * the real {@link OCRWorkerRuntime}, whose responses are delivered back as
 * message events. No real worker thread, and therefore no network, is used.
 */
function createPipeline(engine: OCREngine): {
  worker: Worker
  requests: OCRWorkerRequest[]
  transfers: Transferable[][]
  isClosed: () => boolean
  listenerCount: () => number
  flush: () => Promise<void>
  emit: (response: OCRWorkerResponse) => void
} {
  const requests: OCRWorkerRequest[] = []
  const transfers: Transferable[][] = []
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  const closedState = { value: false }
  let emit: (response: OCRWorkerResponse) => void = () => undefined
  let tail: Promise<void> = Promise.resolve()

  const scope = {
    postMessage: (response: OCRWorkerResponse): void => emit(response),
    close: (): void => {
      closedState.value = true
    },
  }
  const runtime = new OCRWorkerRuntime(scope, () => engine)

  const worker = {
    postMessage: (message: unknown, transfer: Transferable[] = []): void => {
      const request = message as OCRWorkerRequest
      requests.push(request)
      transfers.push(transfer)
      tail = tail.then(() => runtime.handleMessage(request)).catch(() => {})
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
    worker,
    requests,
    transfers,
    isClosed: () => closedState.value,
    listenerCount: () => listeners.get('message')?.size ?? 0,
    flush: () => tail,
    emit,
  }
}

/** Counter-based request-id generator that keeps the test deterministic. */
function createRequestIdGenerator(): () => string {
  let counter = 0
  return () => `req-${(counter += 1)}`
}

/** Build a document from a synthetic PNG, exercising the real upload path. */
async function uploadFixtureDocument(): Promise<Awaited<ReturnType<typeof createDocuments>>> {
  const file = imageFile('vypiska.png', 'image/png', pngBytes(800, 1200))
  return createDocuments([file], { decodeImage: decodeTo(800, 1200) })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('OCR pipeline integration (upload → OCRDocument)', () => {
  it('turns an uploaded image into an OCRDocument with blocks and coordinates', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('network access is forbidden')))
    vi.stubGlobal('fetch', fetchSpy)

    const upload = await uploadFixtureDocument()
    expect(upload.documents).toHaveLength(1)
    expect(upload.rejected).toEqual([])

    const { engine, initialize, recognize } = createFixtureEngine()
    const pipeline = createPipeline(engine)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({
        createWorker: () => pipeline.worker,
        createRequestId: createRequestIdGenerator(),
      }),
    })

    const [result] = await orchestrator.processDocuments(upload.documents)

    expect(initialize).toHaveBeenCalledTimes(1)
    expect(recognize).toHaveBeenCalledTimes(1)
    expect(result?.status).toBe('completed')
    expect(result?.ocrError).toBeUndefined()
    expect(result?.ocrDocument).toEqual({
      imageWidth: 800,
      imageHeight: 1200,
      text: 'Иванов И.И.',
      blocks: [
        {
          id: 'block-0',
          text: 'Иванов',
          confidence: 95,
          bounds: { x: 10, y: 20, width: 60, height: 20 },
        },
        {
          id: 'block-1',
          text: 'И.И.',
          confidence: 88,
          bounds: { x: 80, y: 20, width: 30, height: 20 },
        },
      ],
      nativeStructure: {
        blocks: [
          {
            id: 'native-block-0',
            text: 'Иванов И.И.',
            order: 0,
            confidence: 92,
            bounds: { x: 10, y: 20, width: 100, height: 20 },
            paragraphs: [
              {
                id: 'native-paragraph-0',
                text: 'Иванов И.И.',
                order: 0,
                confidence: 92,
                bounds: { x: 10, y: 20, width: 100, height: 20 },
                lines: [
                  {
                    id: 'native-line-0',
                    text: 'Иванов И.И.',
                    order: 0,
                    confidence: 92,
                    bounds: { x: 10, y: 20, width: 100, height: 20 },
                  },
                ],
              },
            ],
          },
        ],
      },
    })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('performs no network requests while initializing and recognizing', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new Error('network access is forbidden')))
    const xhrSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    vi.stubGlobal('XMLHttpRequest', xhrSpy)

    const upload = await uploadFixtureDocument()
    const { engine, recognize } = createFixtureEngine()
    const pipeline = createPipeline(engine)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => pipeline.worker }),
    })

    await orchestrator.initialize()
    const results = await orchestrator.processDocuments(upload.documents)

    expect(recognize).toHaveBeenCalledTimes(1)
    expect(results[0]?.status).toBe('completed')
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(xhrSpy).not.toHaveBeenCalled()
  })

  it('releases the engine and stops the worker on terminate', async () => {
    const upload = await uploadFixtureDocument()
    const { engine, terminate } = createFixtureEngine()
    const pipeline = createPipeline(engine)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => pipeline.worker }),
    })

    await orchestrator.processDocuments(upload.documents)
    expect(terminate).not.toHaveBeenCalled()
    expect(pipeline.listenerCount()).toBe(1)
    expect(pipeline.isClosed()).toBe(false)

    await orchestrator.terminate()
    await pipeline.flush()

    expect(terminate).toHaveBeenCalledTimes(1)
    expect(pipeline.isClosed()).toBe(true)
    expect(pipeline.listenerCount()).toBe(0)
    expect(pipeline.requests.at(-1)).toEqual({ type: 'terminate' })
  })

  it('forwards batch progress from initialization to completion', async () => {
    const upload = await uploadFixtureDocument()
    const { engine } = createFixtureEngine()
    const pipeline = createPipeline(engine)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => pipeline.worker }),
    })
    const progress: OCRBatchProgress[] = []

    await orchestrator.processDocuments(upload.documents, {
      onProgress: (value) => progress.push(value),
    })

    expect(progress.map((value) => value.status)).toEqual([
      'initializing',
      'recognizing',
      'recognizing',
      'completed',
    ])
    expect(progress.at(-1)).toEqual({
      status: 'completed',
      progress: 1,
      completedCount: 1,
      totalCount: 1,
      currentDocumentId: null,
    })
  })

  it('hands the original image bytes to the worker through a transfer list', async () => {
    const upload = await uploadFixtureDocument()
    const { engine } = createFixtureEngine()
    const pipeline = createPipeline(engine)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({
        createWorker: () => pipeline.worker,
        createRequestId: createRequestIdGenerator(),
      }),
    })

    await orchestrator.processDocuments(upload.documents)

    const recognizeIndex = pipeline.requests.findIndex((request) => request.type === 'recognize')
    expect(recognizeIndex).toBeGreaterThanOrEqual(0)
    expect(pipeline.transfers[recognizeIndex]).toHaveLength(1)
    expect(pipeline.transfers[recognizeIndex]?.[0]).toBeInstanceOf(ArrayBuffer)
  })

  it('analyzes the mapped native hierarchy in both layout modes', async () => {
    const upload = await uploadFixtureDocument()
    const engine: OCREngine = {
      initialize: vi.fn(() => Promise.resolve()),
      recognize: vi.fn((image: ImageSource) =>
        Promise.resolve(
          mapTesseractPageToOCRDocument(SECTION_PAGE, {
            width: image.width,
            height: image.height,
          }),
        ),
      ),
      terminate: vi.fn(() => Promise.resolve()),
    }
    const pipeline = createPipeline(engine)
    const orchestrator = new OCROrchestrator({
      orchestrator: new NeutralOCROrchestrator({ createWorker: () => pipeline.worker }),
    })

    const [recognized] = await orchestrator.processDocuments(upload.documents)
    const document = recognized as Document

    // The native hierarchy produced by the real OCR pipeline is consumable by
    // the native layout mode, and both modes agree on the recovered structure.
    expect(analyzeDocumentSections(document, 'tesseract').map((section) => section.type)).toEqual([
      'patientInfo',
    ])
    expect(analyzeDocumentSections(document, 'geometric').map((section) => section.type)).toEqual([
      'patientInfo',
    ])
  })
})
