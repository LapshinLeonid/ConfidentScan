// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest'

import type {
  ReaderResultExporter,
  ReaderResultExportOutcome,
} from '../../../apps/ocr-reader/src/application/ports/ReaderResultExporter.ts'
import type { ReaderAcceptedImage } from '../../../apps/ocr-reader/src/application/types/ReaderBatch.ts'
import type {
  ReaderFileResult,
  ReaderFileStatus,
  ReaderRunResult,
} from '../../../apps/ocr-reader/src/application/types/ReaderResult.ts'
import { createReaderResultExporter } from '../../../apps/ocr-reader/src/infrastructure/excel/readerXlsxExport.ts'
import type { ReaderClipboard } from '../../../apps/ocr-reader/src/presentation/clipboard/readerClipboard.ts'
import ReaderResult from '../../../apps/ocr-reader/src/presentation/components/ReaderResult/ReaderResult.tsx'

/**
 * Coverage of the «download all results» action of the result view.
 *
 * The real component is rendered with synthetic results and accepted files;
 * the clipboard is a fake and the exporter is either the real client-side
 * implementation or a stub that drives the failure paths. Browser object URLs
 * and the anchor activation are stubbed, so a click is observed without any
 * real download dialog.
 */

/** Build an accepted image whose identity is derived from its identifier. */
function accepted(id: string, name: string): ReaderAcceptedImage {
  const blob = new Blob(['pixels'], { type: 'image/png' })
  return {
    id,
    name,
    size: blob.size,
    lastModified: 0,
    mimeType: 'image/png',
    width: 10,
    height: 20,
    blob,
    task: {
      id,
      image: { id: `img-${id}`, name, blob, width: 10, height: 20, mimeType: 'image/png' },
    },
  }
}

/** Build a per-file result with the given status and text. */
function fileResult(taskId: string, status: ReaderFileStatus, text: string): ReaderFileResult {
  return {
    taskId,
    status,
    document:
      status === 'failed'
        ? null
        : { imageWidth: 10, imageHeight: 20, text, blocks: [{ id: 'block-0', text }] },
    error: status === 'failed' ? { code: 'recognition_failed', message: 'Ошибка' } : null,
  }
}

/** A clipboard stub that always resolves. */
function clipboardStub(): ReaderClipboard {
  return { writeText: vi.fn(() => Promise.resolve()) }
}

/** Descriptors of the object-URL methods, restored after each test. */
let originalCreateObjectURL: PropertyDescriptor | undefined
let originalRevokeObjectURL: PropertyDescriptor | undefined

let createObjectURLMock: Mock<(blob: Blob) => string>
let revokeObjectURLMock: Mock<(url: string) => void>
let clickSpy: MockInstance<() => void>

/** Install deterministic object-URL methods and an anchor-click spy. */
function installBrowserStubs(): void {
  let counter = 0
  createObjectURLMock = vi.fn<(blob: Blob) => string>(() => {
    counter += 1
    return `blob:reader-export-${counter}`
  })
  revokeObjectURLMock = vi.fn<(url: string) => void>()

  originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  Object.defineProperty(URL, 'createObjectURL', {
    value: createObjectURLMock,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(URL, 'revokeObjectURL', {
    value: revokeObjectURLMock,
    configurable: true,
    writable: true,
  })

  clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
}

/** Restore the browser globals touched by {@link installBrowserStubs}. */
function restoreBrowserStubs(): void {
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL)
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL')
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL)
  } else {
    Reflect.deleteProperty(URL, 'revokeObjectURL')
  }
}

/** The download button of the result view. */
function exportButton(): HTMLButtonElement {
  return screen.getByTestId<HTMLButtonElement>('reader-export')
}

beforeEach(() => {
  installBrowserStubs()
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  restoreBrowserStubs()
})

/** The real client-side exporter. */
const realExporter = createReaderResultExporter()

describe('ReaderResult export action', () => {
  it('disables the export button when there is no result', () => {
    render(<ReaderResult result={null} clipboard={clipboardStub()} exportService={realExporter} />)

    expect(exportButton()).toBeDisabled()
  })

  it('disables the export button when every file failed recognition', () => {
    const result: ReaderRunResult = {
      files: [fileResult('a', 'failed', '')],
    }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )

    expect(exportButton()).toBeDisabled()
  })

  it('enables the export button for an empty result', () => {
    const result: ReaderRunResult = { files: [fileResult('a', 'empty', '')] }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )

    expect(exportButton()).toBeEnabled()
  })

  it('disables the export button while a recognition run is in flight', () => {
    const result: ReaderRunResult = { files: [fileResult('a', 'recognized', 'текст')] }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        isRunning
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )

    expect(exportButton()).toBeDisabled()
  })

  it('downloads one workbook with the fixed name on a single click', async () => {
    const result: ReaderRunResult = { files: [fileResult('a', 'recognized', 'текст')] }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )
    await userEvent.click(exportButton())

    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalledOnce())
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:reader-export-1')
    const anchor = clickSpy.mock.contexts[0] as HTMLAnchorElement
    expect(anchor.download).toBe('ConfidentScan-results.xlsx')
  })

  it('exports a partially successful batch', async () => {
    const result: ReaderRunResult = {
      files: [fileResult('a', 'recognized', 'текст'), fileResult('b', 'failed', '')],
    }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png'), accepted('b', 'b.png')]}
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )

    expect(exportButton()).toBeEnabled()
    await userEvent.click(exportButton())
    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalledOnce())
  })

  it('blocks a second export while the first is still being formed', async () => {
    let resolveExport: (outcome: ReaderResultExportOutcome) => void = () => undefined
    const toBlob = vi.fn<ReaderResultExporter['toBlob']>(
      () =>
        new Promise<ReaderResultExportOutcome>((resolve) => {
          resolveExport = resolve
        }),
    )
    const result: ReaderRunResult = { files: [fileResult('a', 'recognized', 'текст')] }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        clipboard={clipboardStub()}
        exportService={{ toBlob }}
      />,
    )

    await userEvent.click(exportButton())
    expect(exportButton()).toBeDisabled()
    expect(toBlob).toHaveBeenCalledTimes(1)

    await userEvent.click(exportButton())
    expect(toBlob).toHaveBeenCalledTimes(1)

    resolveExport({ ok: true, blob: new Blob(['x']) })
    await waitFor(() => expect(createObjectURLMock).toHaveBeenCalledOnce())
    expect(screen.getByTestId('reader-export-status')).toHaveTextContent('')
  })

  it('reports a value too large for an Excel cell with the file name', async () => {
    const result: ReaderRunResult = { files: [fileResult('a', 'recognized', 'текст')] }
    const failing: ReaderResultExporter = {
      toBlob: vi.fn(() =>
        Promise.resolve<ReaderResultExportOutcome>({
          ok: false,
          code: 'cell_too_long',
          fileName: 'big.png',
        }),
      ),
    }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'big.png')]}
        clipboard={clipboardStub()}
        exportService={failing}
      />,
    )
    await userEvent.click(exportButton())

    expect(screen.getByTestId('reader-export-status')).toHaveTextContent(
      'Результат файла «big.png» слишком велик для одной ячейки Excel.',
    )
    expect(createObjectURLMock).not.toHaveBeenCalled()
  })

  it('allows retrying after a failed export', async () => {
    const result: ReaderRunResult = { files: [fileResult('a', 'recognized', 'текст')] }
    const toBlob = vi
      .fn<ReaderResultExporter['toBlob']>()
      .mockResolvedValueOnce({ ok: false, code: 'generation_failed', fileName: null })
      .mockResolvedValueOnce({ ok: true, blob: new Blob(['x']) })

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        clipboard={clipboardStub()}
        exportService={{ toBlob }}
      />,
    )

    await userEvent.click(exportButton())
    expect(screen.getByTestId('reader-export-status')).toHaveTextContent(
      'Не удалось сформировать XLSX-файл',
    )

    await userEvent.click(exportButton())
    expect(createObjectURLMock).toHaveBeenCalledOnce()
    expect(screen.getByTestId('reader-export-status')).toHaveTextContent('')
  })

  it('reports a download failure without crashing', async () => {
    const result: ReaderRunResult = { files: [fileResult('a', 'recognized', 'текст')] }
    createObjectURLMock.mockImplementation(() => {
      throw new Error('Недоступно')
    })

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )
    await userEvent.click(exportButton())

    expect(screen.getByTestId('reader-export-status')).toHaveTextContent(
      'Не удалось сформировать XLSX-файл',
    )
    expect(revokeObjectURLMock).not.toHaveBeenCalled()
  })
})

describe('ReaderResult file list layout', () => {
  it('places the file list to the left of the copy field in the same row', () => {
    const result: ReaderRunResult = { files: [fileResult('a', 'recognized', 'текст')] }

    render(
      <ReaderResult
        result={result}
        files={[accepted('a', 'a.png')]}
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )

    const list = screen.getByTestId('reader-result-files')
    const field = screen.getByTestId('reader-result')
    const body = list.closest('.reader-result__body')

    // Both live in one horizontal row container, and the list precedes the
    // field in DOM order so it renders on its left.
    expect(body).not.toBeNull()
    expect(body).toContainElement(field)
    expect(list.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('keeps both working areas and the actions visible in the empty state', () => {
    render(<ReaderResult result={null} clipboard={clipboardStub()} exportService={realExporter} />)

    // The file list and the text field exist before any batch is loaded, so the
    // block does not change shape once files are accepted.
    expect(screen.getByTestId('reader-result-files')).toBeInTheDocument()
    expect(screen.getByTestId('reader-result-files-empty')).toHaveTextContent(
      'Нет загруженных файлов',
    )
    expect(screen.getByTestId('reader-result')).toHaveAttribute(
      'placeholder',
      'Здесь появится распознанный текст.',
    )
    expect(screen.getByTestId('reader-copy')).toBeDisabled()
    expect(screen.getByTestId('reader-export')).toBeDisabled()
  })

  it('lists the accepted files, disabled, before a result exists', () => {
    render(
      <ReaderResult
        result={null}
        files={[accepted('a', 'a.png'), accepted('b', 'b.png')]}
        clipboard={clipboardStub()}
        exportService={realExporter}
      />,
    )

    const tabs = screen.getAllByTestId('reader-result-file')
    expect(tabs.map((tab) => tab.dataset.fileName)).toEqual(['a.png', 'b.png'])
    for (const tab of tabs) {
      expect(tab).toBeDisabled()
    }
    expect(screen.queryByTestId('reader-result-files-empty')).not.toBeInTheDocument()
  })
})
