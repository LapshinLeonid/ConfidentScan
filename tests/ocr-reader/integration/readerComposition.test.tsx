// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from '../../../apps/ocr-reader/src/app/App.tsx'
import { createOcrReaderServices } from '../../../apps/ocr-reader/src/app/composition/createOcrReaderServices.ts'
import {
  OCRWorkerRuntime,
  type OCRDocument,
  type OCREngine,
  type OCRImageSource,
  type OCRWorkerRequest,
  type OCRWorkerResponse,
} from '@confidentscan/ocr-core'

/**
 * Integration coverage of the real Reader composition against the real neutral
 * worker runtime.
 *
 * The real {@link createOcrReaderServices} graph drives the real
 * {@link OCRWorkerRuntime} through the typed worker protocol over a test
 * transport: only the concrete engine is replaced, because running Tesseract.js
 * or ONNX Runtime Web in CI is neither deterministic nor available. The
 * scenario is driven entirely through the public interface, so it proves that
 * the page, the controller, the composition and the worker protocol fit
 * together for both engine identifiers — without any medical import and without
 * any real medical data.
 */

/** A PNG whose IHDR declares the given dimensions. */
function pngBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  const u32 = (value: number): number[] => [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ]
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0x00,
    0x00,
    0x00,
    0x0d,
    0x49,
    0x48,
    0x44,
    0x52,
    ...u32(width),
    ...u32(height),
    0x08,
    0x06,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x49,
    0x45,
    0x4e,
    0x44,
    0x00,
    0x00,
    0x00,
    0x00,
  ])
}

/** A valid PNG file of the scenario batch. */
function pngFile(name: string): File {
  return new File([pngBytes(16, 16)], name, { type: 'image/png' })
}

/** A single recognition recorded on the worker side. */
interface Recognition {
  readonly engineId: string
  readonly preprocessingEnabled: boolean | undefined
  readonly imageName: string
}

/** A fake worker routing the protocol to the real neutral runtime. */
interface EngineWorker {
  readonly worker: Worker
  readonly requests: OCRWorkerRequest[]
  readonly runtimeEngineIds: string[]
  readonly recognitions: Recognition[]
  readonly flush: () => Promise<void>
}

/**
 * Build a worker whose recognition is tagged with the engine identifier.
 *
 * The object behaves like a `Worker` from the orchestrator's point of view: it
 * records every request and routes each of them to the real
 * {@link OCRWorkerRuntime}, whose responses are delivered back as message
 * events. The runtime owns the fake engine, so the main thread never touches it
 * directly.
 */
function createEngineWorker(): EngineWorker {
  const requests: OCRWorkerRequest[] = []
  const runtimeEngineIds: string[] = []
  const recognitions: Recognition[] = []
  const listeners = new Map<string, Set<(event: unknown) => void>>()
  let emit: (response: OCRWorkerResponse) => void = () => undefined
  let tail: Promise<void> = Promise.resolve()
  let engineId = ''

  const engine: OCREngine = {
    initialize: () => Promise.resolve(),
    recognize: (image, _onProgress, options) => {
      const source = image as OCRImageSource
      recognitions.push({
        engineId,
        preprocessingEnabled: options?.preprocessingEnabled,
        imageName: source.name,
      })
      const text = `${engineId}:${source.name}`
      const document: OCRDocument = {
        imageWidth: source.width,
        imageHeight: source.height,
        text,
        blocks: [],
      }
      return Promise.resolve(document)
    },
    terminate: () => Promise.resolve(),
  }

  const runtime = new OCRWorkerRuntime(
    {
      postMessage: (response) => emit(response),
      close: () => undefined,
    },
    (requestedEngineId) => {
      engineId = requestedEngineId
      runtimeEngineIds.push(requestedEngineId)
      return engine
    },
  )

  const worker = {
    postMessage: (message: unknown): void => {
      const request = message as OCRWorkerRequest
      requests.push(request)
      tail = tail.then(() => runtime.handleMessage(request)).catch(() => undefined)
    },
    addEventListener: (type: string, listener: (event: unknown) => void): void => {
      if (type === 'message') {
        emit = (response) => listener({ data: response })
      }
      const set = listeners.get(type) ?? new Set<(event: unknown) => void>()
      set.add(listener)
      listeners.set(type, set)
    },
    removeEventListener: (type: string, listener: (event: unknown) => void): void => {
      listeners.get(type)?.delete(listener)
    },
  } as unknown as Worker

  return {
    worker,
    requests,
    runtimeEngineIds,
    recognitions,
    flush: () => tail,
  }
}

/** The file input of the upload control. */
function selectFiles(files: readonly File[]): void {
  fireEvent.change(screen.getByLabelText('Выбрать изображения'), { target: { files } })
}

/** Read the current content of the result field. */
function readResult(): string {
  return screen.getByTestId<HTMLTextAreaElement>('reader-result').value
}

beforeEach(() => {
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(() => Promise.resolve({ width: 16, height: 16, close: () => undefined })),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('reader composition ↔ OCR worker runtime integration', () => {
  it('recognizes through both engine identifiers and applies the preprocessing toggle', async () => {
    const workers: EngineWorker[] = []
    const createWorker = (): Worker => {
      const created = createEngineWorker()
      workers.push(created)
      return created.worker
    }

    render(<App createServices={() => createOcrReaderServices({ createWorker })} />)

    selectFiles([pngFile('scan-a.png'), pngFile('scan-b.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))

    // First run uses the default PaddleOCR engine with preprocessing on.
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )
    // The first recognized file is shown by default; both results stay stored.
    expect(readResult()).toBe('paddleocr:scan-a.png')
    expect(screen.getAllByTestId('reader-result-file').map((tab) => tab.dataset.fileName)).toEqual([
      'scan-a.png',
      'scan-b.png',
    ])

    const paddleWorker = workers[0]
    expect(paddleWorker?.runtimeEngineIds).toEqual(['paddleocr'])
    expect(paddleWorker?.recognitions.map((entry) => entry.imageName)).toEqual([
      'scan-a.png',
      'scan-b.png',
    ])
    expect(paddleWorker?.recognitions.every((entry) => entry.preprocessingEnabled === true)).toBe(
      true,
    )

    // Switch to Tesseract and disable preprocessing, then run again.
    await userEvent.click(screen.getByText('Расширенные настройки'))
    await userEvent.selectOptions(screen.getByTestId('reader-engine-select'), 'tesseract')
    await waitFor(() =>
      expect(screen.getByTestId('reader-engine-status')).toHaveAttribute('data-status', 'ready'),
    )
    await userEvent.click(screen.getByTestId('reader-preprocessing-toggle'))
    await userEvent.click(screen.getByTestId('reader-start'))

    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )
    expect(readResult()).toBe('tesseract:scan-a.png')

    const tesseractWorker = workers.find((entry) => entry.runtimeEngineIds.includes('tesseract'))
    expect(tesseractWorker).toBeDefined()
    expect(tesseractWorker?.recognitions).toHaveLength(2)
    expect(
      tesseractWorker?.recognitions.every((entry) => entry.preprocessingEnabled === false),
    ).toBe(true)
  })
})
