// @vitest-environment jsdom

// The realm fix must be imported before anything that pulls in fflate, so that
// the real Excel exporter can build and re-read a workbook under jsdom.
import '../helpers/textEncoderRealm.ts'

import '@testing-library/jest-dom/vitest'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'

import type { ProcessDocumentsOptions } from '@/application/ports/OCROrchestrator.ts'
import type { Document } from '@/domain/document/Document.ts'
import { EXCEL_COLUMNS, EXCEL_SHEET_NAME } from '@/infrastructure/excel/index.ts'
import App from '@/app/App.tsx'
import { MAX_BATCH_SIZE } from '@/shared/config/upload.ts'

import { imageFile, pngBytes } from '../helpers/imageFixtures.ts'
import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  completeDischargeOCRDocument,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * End-to-end coverage for the whole UI processing flow.
 *
 * The real {@link App} is wired to the real `useBatchState`
 * hook, the real `BatchProcessingService`, the real structural analysis and
 * the real `ExcelExportService`. Only the OCR orchestrator is replaced, because
 * running Tesseract.js in CI is neither deterministic nor available: the fake
 * orchestrator hands back a prepared `OCRDocument` fixture instead of driving a
 * Web Worker. The test therefore exercises the complete MVP scenario
 * `upload → start → progress → result → export` through the actual interface,
 * up to a real `.xlsx` container built in memory.
 */

const orchestratorMock = vi.hoisted(() => ({
  processDocuments:
    vi.fn<
      (
        documents: readonly Document[],
        options?: ProcessDocumentsOptions,
      ) => Promise<readonly Document[]>
    >(),
  terminate: vi.fn<() => Promise<void>>(),
}))

vi.mock('@/application/services/OCROrchestrator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/application/services/OCROrchestrator.ts')>()
  return {
    ...actual,
    OCROrchestrator: class {
      processDocuments = orchestratorMock.processDocuments
      terminate = orchestratorMock.terminate
    },
  }
})

/** Blob handed to the most recent `URL.createObjectURL` call. */
let lastExportedBlob: Blob | null = null

/** Original `URL.createObjectURL` descriptor, restored after each test. */
let originalCreateObjectURL: PropertyDescriptor | undefined

/** Original `URL.revokeObjectURL` descriptor, restored after each test. */
let originalRevokeObjectURL: PropertyDescriptor | undefined

beforeEach(() => {
  stubDecoder()

  orchestratorMock.processDocuments.mockReset()
  orchestratorMock.terminate.mockReset()
  orchestratorMock.terminate.mockResolvedValue(undefined)
  orchestratorMock.processDocuments.mockImplementation((documents) =>
    Promise.resolve(documents.map(recognizedComplete)),
  )

  lastExportedBlob = null
  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', {
    value: vi.fn<(blob: Blob) => string>((blob) => {
      lastExportedBlob = blob
      return 'blob:ui-processing-flow'
    }),
    configurable: true,
    writable: true,
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: vi.fn<(url: string) => void>(),
    configurable: true,
    writable: true,
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  restoreProperty(URL, 'createObjectURL', originalCreateObjectURL)
  restoreProperty(URL, 'revokeObjectURL', originalRevokeObjectURL)
})

/** Replace the browser image decoder with a deterministic stub. */
function stubDecoder(width = 800, height = 600): void {
  const bitmap = { width, height, close: vi.fn() }
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(() => Promise.resolve(bitmap)),
  )
}

/** A valid PNG file of the fixture batch. */
function pngFile(name: string): File {
  return imageFile(name, 'image/png', pngBytes(A4_WIDTH_300DPI, A4_HEIGHT_300DPI))
}

/** Recognize a document successfully with the prepared discharge fixture. */
function recognizedComplete(document: Document): Document {
  return { ...document, status: 'completed', ocrDocument: completeDischargeOCRDocument() }
}

/** Mark a document as failed at the OCR stage. */
function recognizedFailed(document: Document): Document {
  return {
    ...document,
    status: 'failed',
    ocrError: { code: 'recognition_failed', message: 'engine exploded' },
  }
}

/** The visually hidden file input of the upload control. */
function getFileInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>('Выбрать изображения')
}

/** Select the given files through the hidden file input. */
function selectFiles(files: readonly File[]): void {
  fireEvent.change(getFileInput(), { target: { files } })
}

/** Read the worksheet of an exported workbook into a two-dimensional array. */
async function readRows(blob: Blob): Promise<unknown[][]> {
  const workbook = XLSX.read(await blob.arrayBuffer(), { type: 'array' })
  const sheet = workbook.Sheets[EXCEL_SHEET_NAME]
  if (!sheet) {
    throw new Error(`The generated workbook is missing the "${EXCEL_SHEET_NAME}" sheet`)
  }
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true })
}

/** The blob handed to the most recent `createObjectURL` call. */
function exportedBlob(): Blob {
  if (lastExportedBlob === null) {
    throw new Error('URL.createObjectURL was not called')
  }
  return lastExportedBlob
}

/** Restore a `URL` static method that was temporarily replaced. */
function restoreProperty(
  target: object,
  key: string,
  descriptor: PropertyDescriptor | undefined,
): void {
  if (descriptor) {
    Object.defineProperty(target, key, descriptor)
  } else {
    Reflect.deleteProperty(target, key)
  }
}

describe('UI processing flow integration (upload → start → progress → result → xlsx)', () => {
  it('drives the whole MVP scenario through the interface up to a real .xlsx', async () => {
    let releaseRecognition: () => void = () => undefined
    const pendingRecognition = new Promise<void>((resolve) => {
      releaseRecognition = resolve
    })
    orchestratorMock.processDocuments.mockImplementation(async (documents) => {
      await pendingRecognition
      return documents.map(recognizedComplete)
    })

    render(<App />)

    selectFiles([pngFile('complete.png')])
    expect(await screen.findByText('complete.png')).toBeInTheDocument()

    const startButton = screen.getByRole('button', { name: 'Запустить распознавание' })
    expect(startButton).toBeEnabled()
    await userEvent.click(startButton)

    // The run is in flight: the batch is frozen and the progress is announced.
    expect(orchestratorMock.processDocuments).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
    const region = screen.getByRole('region', { name: 'Прогресс распознавания' })
    expect(region).toHaveAttribute('aria-busy', 'true')
    await waitFor(() =>
      expect(screen.getByTestId('processing-progress')).toHaveAttribute(
        'data-phase',
        'recognizing',
      ),
    )

    await act(async () => {
      releaseRecognition()
      await Promise.resolve()
    })

    // The run settles: the recognition completed and the export is ready.
    await waitFor(() =>
      expect(screen.getByTestId('processing-progress')).toHaveAttribute('data-phase', 'completed'),
    )
    expect(screen.getByText('Распознавание завершено: обработано 1 из 1')).toBeInTheDocument()
    const downloadButton = screen.getByRole('button', { name: 'Скачать Excel' })
    await waitFor(() => expect(downloadButton).toBeEnabled())

    await userEvent.click(downloadButton)

    // The download produces a real `.xlsx` with the four contract columns.
    const rows = await readRows(exportedBlob())
    expect(rows[0]).toEqual([...EXCEL_COLUMNS])
    expect(rows).toHaveLength(2)
    expect(rows[1]?.[0]).toBe('Иванов Иван Иванович')
    expect(rows[1]?.[2]).toBe(45)
  })

  it('keeps processing the batch when a single document fails and exports its empty row', async () => {
    orchestratorMock.processDocuments.mockImplementation((documents) =>
      Promise.resolve(
        documents.map((document) =>
          document.image.name === 'bad.png'
            ? recognizedFailed(document)
            : recognizedComplete(document),
        ),
      ),
    )

    render(<App />)

    selectFiles([pngFile('good.png'), pngFile('bad.png')])
    expect(await screen.findByText('good.png')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    // A partial failure is summarized by the counters, not by an error banner.
    await waitFor(() => expect(screen.getByText('Успешно: 1')).toBeInTheDocument())
    expect(screen.getByText('С ошибками: 1')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    const downloadButton = screen.getByRole('button', { name: 'Скачать Excel' })
    await waitFor(() => expect(downloadButton).toBeEnabled())
    await userEvent.click(downloadButton)

    const rows = await readRows(exportedBlob())
    expect(rows).toHaveLength(3)
    expect(rows[1]?.[0]).toBe('Иванов Иван Иванович')
    // The failed document still contributes an empty row and does not break the batch.
    expect(rows[2]).toEqual(['', '', undefined, ''])
  })

  it('reports a whole-batch failure and runs the whole batch again through retry', async () => {
    orchestratorMock.processDocuments.mockRejectedValueOnce(new Error('Движок OCR не запустился'))

    render(<App />)

    selectFiles([pngFile('retry.png')])
    expect(await screen.findByText('retry.png')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Движок OCR не запустился')
    // The batch stays editable and retryable after a whole-batch failure.
    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeEnabled()

    await userEvent.click(screen.getByRole('button', { name: 'Повторить запуск' }))

    await waitFor(() => expect(orchestratorMock.processDocuments).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled())
  })

  it('starts only one run when the start action is activated twice', async () => {
    orchestratorMock.processDocuments.mockImplementation(() => new Promise(() => undefined))

    render(<App />)

    selectFiles([pngFile('double.png')])
    expect(await screen.findByText('double.png')).toBeInTheDocument()

    const startButton = screen.getByRole('button', { name: 'Запустить распознавание' })
    await userEvent.click(startButton)
    await userEvent.click(startButton)
    fireEvent.click(startButton)

    expect(orchestratorMock.processDocuments).toHaveBeenCalledTimes(1)
  })

  it('cancels a run in flight, unfreezes the batch and allows a new run', async () => {
    let rejectRecognition: (error: unknown) => void = () => undefined
    orchestratorMock.processDocuments.mockImplementation(
      () =>
        new Promise<readonly Document[]>((_resolve, reject) => {
          rejectRecognition = reject
        }),
    )
    orchestratorMock.terminate.mockImplementation(() => {
      rejectRecognition(new Error('aborted'))
      return Promise.resolve()
    })

    render(<App />)

    selectFiles([pngFile('cancel.png')])
    expect(await screen.findByText('cancel.png')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    const cancelButton = screen.getByRole('button', { name: 'Отменить' })
    await userEvent.click(cancelButton)

    expect(orchestratorMock.terminate).toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeEnabled(),
    )
    expect(screen.queryByRole('button', { name: 'Отменить' })).not.toBeInTheDocument()
    // The cancelled run produced no result, so the export stays disabled.
    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeDisabled()

    orchestratorMock.processDocuments.mockImplementation((documents) =>
      Promise.resolve(documents.map(recognizedComplete)),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    await waitFor(() => expect(orchestratorMock.processDocuments).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled())
  })

  it('keeps the start action disabled for an empty batch and a batch of rejected files', async () => {
    render(<App />)

    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
    expect(orchestratorMock.processDocuments).not.toHaveBeenCalled()

    selectFiles([imageFile('scan.gif', 'image/gif', new Uint8Array([0x47, 0x49, 0x46]))])

    expect(await screen.findByText('scan.gif')).toBeInTheDocument()
    expect(screen.getByText('0 документов готово к обработке, 1 отклонено')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
    expect(orchestratorMock.processDocuments).not.toHaveBeenCalled()
  })

  it('accepts a batch exactly at the limit and rejects the extra file', async () => {
    render(<App />)

    const files = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_value, index) =>
      pngFile(`scan-${index}.png`),
    )
    selectFiles(files)

    expect(await screen.findByText(`scan-${MAX_BATCH_SIZE - 1}.png`)).toBeInTheDocument()
    expect(
      screen.getByText(`${MAX_BATCH_SIZE} документов готово к обработке, 1 отклонено`),
    ).toBeInTheDocument()
    expect(document.querySelectorAll('[data-status="uploaded"]')).toHaveLength(MAX_BATCH_SIZE)
    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeEnabled()
  })

  it('performs no network requests while driving the whole flow', async () => {
    const fetchSpy = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchSpy)

    render(<App />)

    selectFiles([pngFile('offline.png')])
    expect(await screen.findByText('offline.png')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled())
    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
