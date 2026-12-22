// @vitest-environment jsdom

// The realm fix must be imported before anything that pulls in fflate, so that
// the real Excel exporter can build a workbook under jsdom.
import '../helpers/textEncoderRealm.ts'

import '@testing-library/jest-dom/vitest'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LoggerMessage, Page } from 'tesseract.js'

import {
  OCRWorkerRuntime,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

import { TesseractEngine } from '@/infrastructure/ocr/TesseractEngine.ts'
import App from '@/app/App.tsx'

import { imageFile, pngBytes } from '../helpers/imageFixtures.ts'
import { A4_HEIGHT_300DPI, A4_WIDTH_300DPI } from '../helpers/ocrDocumentFixtures.ts'
import { bbox, block, line, page, paragraph, word } from '../helpers/tesseractFixtures.ts'

/**
 * End-to-end coverage for the fixed medical preprocessing setting.
 *
 * The whole chain is exercised for real: the {@link App} is wired to the real
 * `useBatchState` hook, the real `BatchProcessingService`, the real
 * `OCROrchestrator`, the real worker protocol and the real
 * {@link OCRWorkerRuntime}, which owns the real {@link TesseractEngine}. Only
 * two seams are replaced, because neither a real Web Worker nor the real
 * Tesseract.js engine is available in `jsdom`:
 *
 *   * `createOCRWorker` is replaced by a lightweight in-process worker that
 *     bridges messages to a real {@link OCRWorkerRuntime};
 *   * `tesseract.js`'s `createWorker` is replaced by a fake worker returning a
 *     prepared page, so the real engine and its real preprocessing stage run
 *     without loading any model.
 *
 * The checks therefore confirm that the application's fixed setting reaches the
 * OCR engine on every run: the engine always recognizes the raster produced by
 * the preprocessing stage instead of the original file bytes, and no
 * preprocessing switch is offered.
 */

const { createWorkerMock } = vi.hoisted(() => ({ createWorkerMock: vi.fn() }))

vi.mock('tesseract.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tesseract.js')>()
  return { ...actual, createWorker: createWorkerMock }
})

/**
 * Bridge used by the mocked `createOCRWorker` to build the in-process worker.
 *
 * The factory is invoked lazily, when the orchestrator first needs a worker, so
 * the real classes defined below are available even though the module mock is
 * hoisted above the imports.
 */
const workerBridge = vi.hoisted(() => ({
  create: undefined as undefined | (() => unknown),
}))

vi.mock('@/infrastructure/workers/createOCRWorker.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/infrastructure/workers/createOCRWorker.ts')>()
  return { ...actual, createOCRWorker: () => workerBridge.create!() }
})

/** A page with a single recognized word, enough to complete a run. */
const RECOGNIZED_PAGE: Page = page(
  [
    block(
      [
        paragraph(
          [line([word('Иванов', 93, bbox(10, 20, 70, 40))], 'Иванов', 93, bbox(10, 20, 70, 40))],
          'Иванов',
          93,
          bbox(10, 20, 70, 40),
        ),
      ],
      'Иванов',
      93,
      bbox(10, 20, 70, 40),
    ),
  ],
  'Иванов',
)

/** Blob produced by the fake preprocessing canvas. */
const PREPROCESSED_BLOB = new Blob(['preprocessed'], { type: 'image/png' })

/** Fake Tesseract.js worker recording the images handed to it. */
interface FakeTesseractWorker {
  readonly recognize: ReturnType<typeof vi.fn>
  readonly setParameters: ReturnType<typeof vi.fn>
  readonly terminate: ReturnType<typeof vi.fn>
}

/** Every fake Tesseract.js worker created during a test, oldest first. */
let tesseractWorkers: FakeTesseractWorker[] = []

/** Create a fake Tesseract.js worker that returns the prepared page. */
function createFakeTesseractWorker(): FakeTesseractWorker {
  return {
    recognize: vi.fn(() => Promise.resolve({ jobId: 'job', data: RECOGNIZED_PAGE })),
    setParameters: vi.fn(() => Promise.resolve({ jobId: 'job', data: {} })),
    terminate: vi.fn(() => Promise.resolve()),
  }
}

/**
 * Build an in-process worker that forwards the typed protocol to a real
 * {@link OCRWorkerRuntime} owning a real {@link TesseractEngine}.
 *
 * The runtime is constructed exactly as the production worker bootstrap does,
 * so the message handling and engine lifecycle under test are the real ones.
 */
function createBridgeWorker(): Worker {
  const listeners = new Set<(event: MessageEvent<unknown>) => void>()

  const runtime = new OCRWorkerRuntime(
    {
      postMessage: (message: OCRWorkerResponse) => {
        for (const listener of listeners) {
          listener({ data: message } as MessageEvent<unknown>)
        }
      },
      close: () => undefined,
    },
    () => new TesseractEngine(),
  )

  return {
    addEventListener: (type: string, listener: (event: MessageEvent<unknown>) => void) => {
      if (type === 'message') {
        listeners.add(listener)
      }
    },
    removeEventListener: (type: string, listener: (event: MessageEvent<unknown>) => void) => {
      if (type === 'message') {
        listeners.delete(listener)
      }
    },
    postMessage: (data: OCRWorkerRequest) => {
      void runtime.handleMessage(data)
    },
  } as unknown as Worker
}

workerBridge.create = () => createBridgeWorker()

beforeEach(() => {
  tesseractWorkers = []
  createWorkerMock.mockReset()
  createWorkerMock.mockImplementation((...args: unknown[]) => {
    const options = args[2] as { logger?: (message: LoggerMessage) => void } | undefined
    options?.logger?.({
      jobId: 'job',
      status: 'initializing tesseract',
      progress: 0.5,
      userJobId: 'user',
      workerId: 'worker',
    })
    const worker = createFakeTesseractWorker()
    tesseractWorkers.push(worker)
    return Promise.resolve(worker)
  })

  stubDecoder()
  stubPreprocessingCanvas()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** Replace the browser image decoder with a deterministic stub. */
function stubDecoder(width = A4_WIDTH_300DPI, height = A4_HEIGHT_300DPI): void {
  const bitmap = { width, height, close: vi.fn() }
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(() => Promise.resolve(bitmap)),
  )
}

/** Install a fake offscreen canvas that re-encodes to {@link PREPROCESSED_BLOB}. */
function stubPreprocessingCanvas(): void {
  class FakeOffscreenCanvas {
    readonly width: number
    readonly height: number

    constructor(canvasWidth: number, canvasHeight: number) {
      this.width = canvasWidth
      this.height = canvasHeight
    }

    getContext(type: string): unknown {
      if (type !== '2d') {
        return null
      }
      return {
        drawImage: () => undefined,
        getImageData: (_x: number, _y: number, dataWidth: number, dataHeight: number) => ({
          data: new Uint8ClampedArray(dataWidth * dataHeight * 4),
          width: dataWidth,
          height: dataHeight,
        }),
        putImageData: () => undefined,
      }
    }

    convertToBlob(): Promise<Blob> {
      return Promise.resolve(PREPROCESSED_BLOB)
    }
  }

  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
}

/** The visually hidden file input of the upload control. */
function getFileInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>('Выбрать изображения')
}

/** Select the given files through the hidden file input. */
function selectFiles(files: readonly File[]): void {
  fireEvent.change(getFileInput(), { target: { files } })
}

/** A valid PNG file carrying the given raw bytes. */
function pngFile(name: string, bytes = pngBytes(A4_WIDTH_300DPI, A4_HEIGHT_300DPI)): File {
  return imageFile(name, 'image/png', bytes)
}

/** Select a file, start a run and wait until the run has settled. */
async function runBatch(fileName = 'scan.png'): Promise<void> {
  selectFiles([pngFile(fileName)])
  expect(await screen.findByText(fileName)).toBeInTheDocument()
  await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
  await waitFor(() =>
    expect(screen.getByTestId('processing-progress')).toHaveAttribute('data-phase', 'completed'),
  )
}

/** The image the most recent Tesseract.js worker was asked to recognize. */
function lastRecognizedImage(): Blob {
  const worker = tesseractWorkers.at(-1)
  if (!worker) {
    throw new Error('No Tesseract.js worker was created')
  }
  const call = worker.recognize.mock.calls.at(-1)
  if (!call) {
    throw new Error('The Tesseract.js worker did not recognize anything')
  }
  return call[0] as Blob
}

describe('fixed medical recognition integration (no toggle → service → orchestrator → engine)', () => {
  it('preprocesses the image before recognition and exposes no toggle', async () => {
    render(<App />)

    // The medical interface no longer offers a preprocessing switch.
    expect(
      screen.queryByRole('checkbox', { name: 'Использовать предобработку изображений' }),
    ).not.toBeInTheDocument()

    await runBatch()

    // The engine ran the preprocessing stage and recognized its raster, not the
    // original file bytes, so the fixed `enabled: true` reached the engine.
    expect(await lastRecognizedImage().text()).toBe('preprocessed')
  })

  it('keeps preprocessing enabled on a subsequent run of the same batch', async () => {
    render(<App />)

    await runBatch('first.png')
    expect(await lastRecognizedImage().text()).toBe('preprocessed')

    selectFiles([pngFile('second.png')])
    expect(await screen.findByText('second.png')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    await waitFor(() => expect(tesseractWorkers.at(-1)?.recognize).toHaveBeenCalled())

    // A fresh engine still recognized the preprocessed raster, so the fixed
    // setting is forwarded on every run instead of being remembered per batch.
    expect(await lastRecognizedImage().text()).toBe('preprocessed')
  })

  it('keeps preprocessing enabled after the batch is cleared', async () => {
    render(<App />)

    await runBatch('first.png')

    await userEvent.click(screen.getByRole('button', { name: 'Очистить пачку' }))
    await waitFor(() => expect(screen.queryByText('first.png')).not.toBeInTheDocument())

    await runBatch('second.png')

    expect(await lastRecognizedImage().text()).toBe('preprocessed')
  })
})
