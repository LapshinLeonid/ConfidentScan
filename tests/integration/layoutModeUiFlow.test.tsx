// @vitest-environment jsdom

// The realm fix must be imported before anything that pulls in fflate, so that
// the real Excel exporter can build and re-read a workbook under jsdom.
import '../helpers/textEncoderRealm.ts'

import '@testing-library/jest-dom/vitest'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as XLSX from 'xlsx'

import type { ProcessDocumentsOptions } from '@/application/ports/OCROrchestrator.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { OCRDocument } from '@/domain/ocr/index.ts'
import { EXCEL_SHEET_NAME } from '@/infrastructure/excel/index.ts'
import App from '@/app/App.tsx'

import { imageFile, pngBytes } from '../helpers/imageFixtures.ts'
import {
  A4_HEIGHT_300DPI,
  A4_WIDTH_300DPI,
  COMPLETE_DISCHARGE_LINES,
  completeDischargeOCRDocument,
  nativeStructureFromFixtureLines,
} from '../helpers/ocrDocumentFixtures.ts'

/**
 * End-to-end UI coverage for the fixed layout source.
 *
 * The real {@link App} is wired to the real `useBatchState` hook, the real
 * `BatchProcessingService`, the real layout analysis and the real
 * `ExcelExportService`. Only the OCR orchestrator is replaced, because running
 * Tesseract.js in CI is neither deterministic nor available: the fake
 * orchestrator hands back a prepared `OCRDocument` fixture instead of driving a
 * Web Worker. The medical interface fixes the layout source to the native
 * Tesseract segmentation and offers no setting for it, so the test verifies
 * that the fixed source flows through the whole pipeline up to the exported
 * workbook, whose medical-history column reflects the mode that was actually
 * applied. The engine, preprocessing, layout-source and diagnostics controls
 * are not offered by the medical interface and are covered by their own tests.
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
let lastDownloadedBlob: Blob | null = null

/** Original `URL.createObjectURL` descriptor, restored after each test. */
let originalCreateObjectURL: PropertyDescriptor | undefined

/** Original `URL.revokeObjectURL` descriptor, restored after each test. */
let originalRevokeObjectURL: PropertyDescriptor | undefined

/**
 * A discharge whose native Tesseract hierarchy drops the medical-history
 * heading, so the two layout modes disagree about the recovered sections.
 */
function nativeDischargeOCRDocument(): OCRDocument {
  const nativeLines = COMPLETE_DISCHARGE_LINES.map((line) =>
    line.text === 'Анамнез заболевания' ? { text: 'Примечание', role: 'heading' as const } : line,
  )
  return {
    ...completeDischargeOCRDocument(),
    nativeStructure: nativeStructureFromFixtureLines(nativeLines),
  }
}

beforeEach(() => {
  stubDecoder()

  orchestratorMock.processDocuments.mockReset()
  orchestratorMock.terminate.mockReset()
  orchestratorMock.terminate.mockResolvedValue(undefined)
  orchestratorMock.processDocuments.mockImplementation((documents) =>
    Promise.resolve(documents.map(recognizedNative)),
  )

  lastDownloadedBlob = null
  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', {
    value: vi.fn<(blob: Blob) => string>((blob) => {
      lastDownloadedBlob = blob
      return 'blob:layout-mode-ui-flow'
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

/** Recognize a document with the native discharge fixture. */
function recognizedNative(document: Document): Document {
  return { ...document, status: 'completed', ocrDocument: nativeDischargeOCRDocument() }
}

/** The visually hidden file input of the upload control. */
function getFileInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>('Выбрать изображения')
}

/** Select the given files through the hidden file input. */
function selectFiles(files: readonly File[]): void {
  fireEvent.change(getFileInput(), { target: { files } })
}

/** Read the worksheet of the exported workbook into a two-dimensional array. */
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
  if (lastDownloadedBlob === null) {
    throw new Error('URL.createObjectURL was not called')
  }
  return lastDownloadedBlob
}

/**
 * Download the workbook and wait until its medical-history cell holds the
 * expected value.
 *
 * The download action is re-activated on every attempt, so the helper also
 * works while a run is still in flight: the panel keeps offering the previous
 * job until the new one is applied, and the helper only returns once the
 * workbook reflects the mode the test is waiting for.
 */
async function downloadHistoryCell(expected: string): Promise<unknown[][]> {
  let rows: unknown[][] = []
  await waitFor(async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Скачать Excel' }))
    rows = await readRows(exportedBlob())
    const cell = rows[1]?.[1]
    const history = typeof cell === 'string' ? cell : ''
    if (expected === '') {
      expect(history).toBe('')
    } else {
      expect(history).toContain(expected)
    }
  })
  return rows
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

describe('layout mode UI integration (fixed native source → pipeline → workbook)', () => {
  it('applies the fixed native tesseract source without offering a setting', async () => {
    render(<App />)

    selectFiles([pngFile('native.png')])
    expect(await screen.findByText('native.png')).toBeInTheDocument()

    // The medical interface no longer offers the layout-source setting: the
    // built-in Tesseract segmentation is fixed as the source.
    expect(screen.queryByTestId('layout-mode-toggle')).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled())
    const rows = await downloadHistoryCell('')
    // The native hierarchy dropped the medical-history heading, so the export
    // must leave the column empty: the fixed native source reached the pipeline.
    expect(rows[1]?.[0]).toBe('Иванов Иван Иванович')
    expect(orchestratorMock.processDocuments).toHaveBeenCalledTimes(1)
  })
})
