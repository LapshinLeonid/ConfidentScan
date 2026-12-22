import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { OCRWorkerRequest, OCRWorkerResponse } from '@confidentscan/ocr-core'

import { createMedicalParserServices } from '@/app/composition/createMedicalParserServices.ts'
import { BatchProcessingService } from '@/application/services/BatchProcessingService.ts'
import { DiagnosticsService } from '@/application/services/DiagnosticsService.ts'
import { ExcelExportService } from '@/application/services/ExcelExportService.ts'

/**
 * Focused coverage of the production main-thread composition root.
 *
 * The concrete worker factory is replaced by a lightweight in-process fake, so
 * the suite verifies that the composition wires the Medical Parser factory into
 * the neutral orchestrator, that two instances never share a worker or a batch,
 * and that {@link createMedicalParserServices} exposes the release operation
 * that stops the worker.
 */

const { createOCRWorkerMock } = vi.hoisted(() => ({
  createOCRWorkerMock: vi.fn<(options: { engineId?: string }) => Worker>(),
}))

vi.mock('@/infrastructure/workers/createOCRWorker.ts', () => ({
  createOCRWorker: (options: { engineId?: string } = {}) => createOCRWorkerMock(options),
}))

/** A minimal fake OCR Web Worker that answers the neutral protocol. */
class FakeWorker {
  /** Requests received from the orchestrator, in order. */
  readonly requests: OCRWorkerRequest[] = []

  /** Number of times the worker was terminated. */
  terminateCalls = 0

  /** Listeners subscribed by the orchestrator, keyed by event type. */
  private listeners = new Set<(event: unknown) => void>()

  postMessage = (message: unknown): void => {
    const request = message as OCRWorkerRequest
    this.requests.push(request)
    if (request.type === 'init') {
      this.emit({ type: 'ready' })
    } else if (request.type === 'recognize' && request.image.kind === 'buffer') {
      this.emit({
        type: 'result',
        id: request.id,
        document: { imageWidth: 10, imageHeight: 10, text: request.image.id, blocks: [] },
      })
    }
  }

  addEventListener = (type: string, listener: (event: unknown) => void): void => {
    if (type === 'message') {
      this.listeners.add(listener)
    }
  }

  removeEventListener = (type: string, listener: (event: unknown) => void): void => {
    if (type === 'message') {
      this.listeners.delete(listener)
    }
  }

  terminate = (): void => {
    this.terminateCalls += 1
  }

  private emit = (response: OCRWorkerResponse): void => {
    const event = { data: response } as MessageEvent<unknown>
    for (const listener of [...this.listeners]) {
      listener(event)
    }
  }
}

/** The fake workers created during a test, oldest first. */
let workers: FakeWorker[]

beforeEach(() => {
  workers = []
  createOCRWorkerMock.mockReset()
  createOCRWorkerMock.mockImplementation(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker as unknown as Worker
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('createMedicalParserServices', () => {
  it('builds the batch processor, the export service and the diagnostics service', () => {
    const services = createMedicalParserServices()

    expect(typeof services.createDocuments).toBe('function')
    expect(services.batchProcessor).toBeInstanceOf(BatchProcessingService)
    expect(services.excelExportService).toBeInstanceOf(ExcelExportService)
    expect(services.diagnosticsService).toBeInstanceOf(DiagnosticsService)
  })

  it('creates no worker until an engine is loaded or a batch runs', () => {
    createMedicalParserServices()

    expect(createOCRWorkerMock).not.toHaveBeenCalled()
  })

  it('loads the engine through the Medical Parser worker factory', async () => {
    const services = createMedicalParserServices()

    await services.loadEngine('paddleocr')

    expect(createOCRWorkerMock).toHaveBeenCalledTimes(1)
    expect(createOCRWorkerMock).toHaveBeenCalledWith({ engineId: 'paddleocr' })
    expect(workers[0]?.requests[0]?.type).toBe('init')
  })

  it('releases the worker when dispose is called, even after only a preload', async () => {
    const services = createMedicalParserServices()
    await services.loadEngine('tesseract')

    await services.dispose()

    // The worker receives the typed terminate message, so the engine is
    // released even though the app never ran a batch.
    expect(workers[0]?.requests.at(-1)).toEqual({ type: 'terminate' })
    expect(workers[0]?.requests.some((request) => request.type === 'recognize')).toBe(false)
  })

  it('does not share a worker between two composition instances', async () => {
    const first = createMedicalParserServices()
    const second = createMedicalParserServices()

    await first.loadEngine('tesseract')
    await second.loadEngine('tesseract')

    expect(workers).toHaveLength(2)
    expect(workers[0]).not.toBe(workers[1])
    expect(createOCRWorkerMock).toHaveBeenCalledTimes(2)
  })
})
