// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  BatchProcessor,
  ProcessBatchOptions,
} from '@/application/services/BatchProcessingService.ts'
import type { BatchUploadResult } from '@/application/types/BatchUploadResult.ts'
import { DEFAULT_PROCESSING_ERROR_MESSAGE } from '@/app/state/batchState.ts'
import { useBatchState } from '@/app/state/useBatchState.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingJob } from '@/domain/document/ProcessingJob.ts'
import BatchProcessingPage from '@/presentation/pages/BatchProcessingPage/BatchProcessingPage.tsx'
import type { RejectedFile } from '@/shared/types/upload.ts'

/** Fake batch processor driven by the page tests. */
const processMock =
  vi.fn<(documents: readonly Document[], options?: ProcessBatchOptions) => Promise<ProcessingJob>>()
const cancelMock = vi.fn()
const processor: BatchProcessor = { process: processMock, cancel: cancelMock }

/** Fake upload service driven by the page tests. */
const createDocumentsMock = vi.fn<(files: readonly File[]) => Promise<BatchUploadResult>>()

/** Fake export operations; the page tests never build a real workbook. */
const exportService = { toBlobFromJob: vi.fn(() => new Blob(['xlsx'])) }

/**
 * Test harness that wires the page with an explicit fake composition.
 *
 * The processor and the upload service are injected ports, so the page never
 * builds a production service in tests.
 */
function PageHarness() {
  const controller = useBatchState({
    batchProcessor: processor,
    createDocuments: createDocumentsMock,
  })

  return <BatchProcessingPage controller={controller} exportService={exportService} />
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

beforeEach(() => {
  createDocumentsMock.mockReset()
  createDocumentsMock.mockImplementation(acceptAll)
  processMock.mockReset()
  processMock.mockImplementation(() => Promise.resolve(completedJob()))
  cancelMock.mockReset()
})

/** A completed job without results, enough to settle a processing run. */
function completedJob(): ProcessingJob {
  return { id: 'job-1', documents: [], status: 'completed', results: [] }
}

/** A completed job with one result, enough to enable the export action. */
function jobWithResults(): ProcessingJob {
  return {
    id: 'job-1',
    documents: [],
    status: 'completed',
    results: [{ documentId: 'doc-a.png', status: 'failed', errorMessage: 'boom' }],
  }
}

/** A completed job that carries one processed document, enough to enable diagnostics. */
function jobWithDocument(): ProcessingJob {
  const document = documentFrom(pngFile('a.png'))
  return {
    id: 'job-1',
    documents: [document],
    status: 'completed',
    results: [{ documentId: document.id, status: 'completed' }],
  }
}

/** A valid-looking PNG file handle; the service is mocked so bytes are irrelevant. */
function pngFile(name: string): File {
  return new File(['png'], name, { type: 'image/png' })
}

/** Build a document that wraps the given file. */
function documentFrom(file: File): Document {
  return {
    id: `doc-${file.name}`,
    image: {
      id: `img-${file.name}`,
      name: file.name,
      blob: file,
      width: 800,
      height: 600,
      mimeType: 'image/png',
    },
    status: 'uploaded',
  }
}

/** Build a rejected-file entry with the given name. */
function rejectedFrom(fileName: string): RejectedFile {
  return { fileName, errorCode: 'unsupported_format', reason: 'Неподдерживаемый формат' }
}

/** Accept every file. */
function acceptAll(files: readonly File[]): Promise<BatchUploadResult> {
  return Promise.resolve({ documents: files.map(documentFrom), rejected: [] })
}

/** Accept `.png` files and reject everything else. */
function acceptPng(files: readonly File[]): Promise<BatchUploadResult> {
  const accepted = files.filter((file) => file.name.endsWith('.png'))
  const rejected = files.filter((file) => !file.name.endsWith('.png'))

  return Promise.resolve({
    documents: accepted.map(documentFrom),
    rejected: rejected.map((file) => rejectedFrom(file.name)),
  })
}

/** Reject every file. */
function rejectAll(files: readonly File[]): Promise<BatchUploadResult> {
  return Promise.resolve({
    documents: [],
    rejected: files.map((file) => rejectedFrom(file.name)),
  })
}

function getFileInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>('Выбрать изображения')
}

/** Select the given files through the hidden file input. */
function selectFiles(files: readonly File[]): void {
  fireEvent.change(getFileInput(), { target: { files } })
}

describe('BatchProcessingPage', () => {
  it('exposes the build identity on the rendered root element', () => {
    render(<PageHarness />)

    const root = screen.getByTestId('batch-processing-page')
    expect(root).toHaveAttribute('data-app-version')
    expect(root).toHaveAttribute('data-app-commit')
  })

  it('renders the upload control, the empty summary and a disabled clear action', () => {
    render(<PageHarness />)

    expect(screen.getByRole('heading', { name: 'Пакетная обработка выписок' })).toBeInTheDocument()
    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.getByText('0 документов готово к обработке, 0 отклонено')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Очистить пачку' })).toBeDisabled()
    expect(screen.getByTestId('batch-processing-page')).toBeInTheDocument()
  })

  it('shows the idle processing status before any run has started', () => {
    render(<PageHarness />)

    expect(screen.getByText('Распознавание не запущено')).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'Общий прогресс пакета' })).toHaveAttribute(
      'aria-valuenow',
      '0',
    )
  })

  it('accepts a batch of three files and shows the summary', async () => {
    render(<PageHarness />)

    selectFiles([pngFile('a.png'), pngFile('b.png'), pngFile('c.png')])

    expect(await screen.findByText('a.png')).toBeInTheDocument()
    expect(screen.getByText('b.png')).toBeInTheDocument()
    expect(screen.getByText('c.png')).toBeInTheDocument()
    expect(screen.getByText('3 документа готовы к обработке, 0 отклонено')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Очистить пачку' })).toBeEnabled()
  })

  it('keeps the summary clear for a mixed batch', async () => {
    createDocumentsMock.mockImplementation(acceptPng)
    render(<PageHarness />)

    selectFiles([pngFile('good.png'), pngFile('bad.gif')])

    expect(await screen.findByText('good.png')).toBeInTheDocument()
    expect(screen.getByText('bad.gif')).toBeInTheDocument()
    expect(screen.getByText('1 документ готов к обработке, 1 отклонено')).toBeInTheDocument()
  })

  it('reports a batch in which every file was rejected', async () => {
    createDocumentsMock.mockImplementation(rejectAll)
    render(<PageHarness />)

    selectFiles([pngFile('a.gif'), pngFile('b.bmp')])

    expect(await screen.findByText('a.gif')).toBeInTheDocument()
    expect(screen.getByText('0 документов готово к обработке, 2 отклонено')).toBeInTheDocument()
  })

  it('appends a second selection to the current batch', async () => {
    render(<PageHarness />)

    selectFiles([pngFile('a.png'), pngFile('b.png')])
    expect(await screen.findByText('a.png')).toBeInTheDocument()

    selectFiles([pngFile('c.png')])
    expect(await screen.findByText('c.png')).toBeInTheDocument()

    expect(screen.getByText('3 документа готовы к обработке, 0 отклонено')).toBeInTheDocument()
    expect(screen.getByText('a.png')).toBeInTheDocument()
    expect(screen.getByText('b.png')).toBeInTheDocument()
  })

  it('updates the summary and the list when a document is removed', async () => {
    render(<PageHarness />)

    selectFiles([pngFile('a.png'), pngFile('b.png'), pngFile('c.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Удалить b.png' }))

    expect(screen.queryByText('b.png')).not.toBeInTheDocument()
    expect(screen.getByText('a.png')).toBeInTheDocument()
    expect(screen.getByText('c.png')).toBeInTheDocument()
    expect(screen.getByText('2 документа готовы к обработке, 0 отклонено')).toBeInTheDocument()
  })

  it('returns to the empty state after the last document is removed', async () => {
    render(<PageHarness />)

    selectFiles([pngFile('only.png')])
    await screen.findByText('only.png')

    await userEvent.click(screen.getByRole('button', { name: 'Удалить only.png' }))

    expect(screen.queryByText('only.png')).not.toBeInTheDocument()
    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.getByText('0 документов готово к обработке, 0 отклонено')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Очистить пачку' })).toBeDisabled()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('removes a rejected file and updates the summary', async () => {
    createDocumentsMock.mockImplementation(acceptPng)
    render(<PageHarness />)

    selectFiles([pngFile('good.png'), pngFile('bad.gif')])
    await screen.findByText('bad.gif')

    await userEvent.click(screen.getByRole('button', { name: 'Удалить bad.gif' }))

    expect(screen.queryByText('bad.gif')).not.toBeInTheDocument()
    expect(screen.getByText('1 документ готов к обработке, 0 отклонено')).toBeInTheDocument()
  })

  it('clears the whole batch, including the rejected files', async () => {
    createDocumentsMock.mockImplementation(acceptPng)
    render(<PageHarness />)

    selectFiles([pngFile('good.png'), pngFile('bad.gif')])
    await screen.findByText('good.png')

    await userEvent.click(screen.getByRole('button', { name: 'Очистить пачку' }))

    expect(screen.queryByText('good.png')).not.toBeInTheDocument()
    expect(screen.queryByText('bad.gif')).not.toBeInTheDocument()
    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.getByText('0 документов готово к обработке, 0 отклонено')).toBeInTheDocument()
  })

  it('accepts a new batch right after clearing', async () => {
    render(<PageHarness />)

    selectFiles([pngFile('first.png')])
    await screen.findByText('first.png')

    await userEvent.click(screen.getByRole('button', { name: 'Очистить пачку' }))
    expect(screen.queryByText('first.png')).not.toBeInTheDocument()

    selectFiles([pngFile('second.png')])
    expect(await screen.findByText('second.png')).toBeInTheDocument()
    expect(screen.getByText('1 документ готов к обработке, 0 отклонено')).toBeInTheDocument()
  })

  it('does not perform network requests or create object URLs', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const createObjectURLSpy = vi.fn()
    const originalDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURLSpy,
      configurable: true,
      writable: true,
    })

    render(<PageHarness />)
    selectFiles([pngFile('a.png'), pngFile('b.png')])
    await screen.findByText('a.png')

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(createObjectURLSpy).not.toHaveBeenCalled()

    if (originalDescriptor) {
      Object.defineProperty(URL, 'createObjectURL', originalDescriptor)
    } else {
      Reflect.deleteProperty(URL, 'createObjectURL')
    }
    vi.unstubAllGlobals()
  })

  it('does not keep the batch across unmount and remount', async () => {
    const first = render(<PageHarness />)
    selectFiles([pngFile('gone.png')])
    await screen.findByText('gone.png')
    first.unmount()

    render(<PageHarness />)

    expect(screen.queryByText('gone.png')).not.toBeInTheDocument()
    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.getByText('0 документов готово к обработке, 0 отклонено')).toBeInTheDocument()
  })

  it('shows the export panel with a disabled download until results are ready', async () => {
    render(<PageHarness />)

    const downloadButton = screen.getByRole('button', { name: 'Скачать Excel' })
    expect(downloadButton).toBeDisabled()

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    // Selecting files does not process them, so no results exist yet.
    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeDisabled()
  })

  it('does not offer to cancel while no processing run is in flight', () => {
    render(<PageHarness />)

    expect(screen.queryByRole('button', { name: 'Отменить' })).not.toBeInTheDocument()
  })

  it('offers a cancel action during processing and cancels the run', async () => {
    processMock.mockImplementation(() => new Promise<ProcessingJob>(() => undefined))

    render(<PageHarness />)

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    const cancelButton = screen.getByRole('button', { name: 'Отменить' })
    expect(cancelButton).toBeEnabled()

    await userEvent.click(cancelButton)

    expect(cancelMock).toHaveBeenCalledTimes(1)
  })

  it('cancels the run, unfreezes the batch and allows a new run', async () => {
    let resolveRun: (job: ProcessingJob) => void = () => undefined
    processMock.mockImplementation(
      () =>
        new Promise<ProcessingJob>((resolve) => {
          resolveRun = resolve
        }),
    )

    render(<PageHarness />)

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    await userEvent.click(screen.getByRole('button', { name: 'Отменить' }))
    expect(cancelMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveRun({ id: 'job-1', documents: [], status: 'failed', results: [] })
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeEnabled(),
    )
    expect(screen.queryByRole('button', { name: 'Отменить' })).not.toBeInTheDocument()

    // The batch is intact, so a new run can be started.
    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    expect(processMock).toHaveBeenCalledTimes(2)
  })

  it('renders a disabled start action before any file is accepted', () => {
    render(<PageHarness />)

    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
  })

  it('keeps the start action disabled when every file was rejected', async () => {
    createDocumentsMock.mockImplementation(rejectAll)
    render(<PageHarness />)

    selectFiles([pngFile('a.gif'), pngFile('b.bmp')])
    await screen.findByText('a.gif')

    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
    expect(processMock).not.toHaveBeenCalled()
  })

  it('starts the recognition run through the batch service on click', async () => {
    let resolveRun: (job: ProcessingJob) => void = () => undefined
    processMock.mockImplementation(
      () =>
        new Promise<ProcessingJob>((resolve) => {
          resolveRun = resolve
        }),
    )

    render(<PageHarness />)

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    const startButton = screen.getByRole('button', { name: 'Запустить распознавание' })
    expect(startButton).toBeEnabled()

    await userEvent.click(startButton)

    expect(processMock).toHaveBeenCalledTimes(1)
    expect(processMock.mock.calls[0]?.[0]).toHaveLength(1)
    expect(processMock.mock.calls[0]?.[0][0]?.image.name).toBe('a.png')
    // The run is still in flight, so the action is frozen.
    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
    expect(screen.getByText('Идёт распознавание…')).toBeInTheDocument()

    await act(async () => {
      resolveRun(completedJob())
      await Promise.resolve()
    })

    // Once the run settles the batch is unfrozen and can be started again.
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeEnabled(),
    )
    expect(screen.getByText('Документы готовы к распознаванию')).toBeInTheDocument()
  })

  it('disables the start action while a run is in flight so a repeated click cannot start again', async () => {
    processMock.mockImplementation(() => new Promise<ProcessingJob>(() => undefined))

    render(<PageHarness />)

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    const startButton = screen.getByRole('button', { name: 'Запустить распознавание' })
    await userEvent.click(startButton)
    expect(startButton).toBeDisabled()
    await userEvent.click(startButton)

    expect(processMock).toHaveBeenCalledTimes(1)
  })

  it('shows the whole-batch error and retries the run', async () => {
    const failedJob: ProcessingJob = {
      id: 'job-failed',
      documents: [],
      status: 'failed',
      results: [],
      errorMessage: 'Движок OCR не запустился',
    }
    processMock.mockResolvedValueOnce(failedJob).mockResolvedValueOnce(completedJob())

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('Движок OCR не запустился')

    const retryButton = screen.getByRole('button', { name: 'Повторить запуск' })
    expect(retryButton).toBeEnabled()
    await userEvent.click(retryButton)

    await waitFor(() => expect(processMock).toHaveBeenCalledTimes(2))
    // A new run clears the error banner of the previous failure.
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('shows a general error and stops the processing state when the service rejects', async () => {
    processMock.mockImplementation(() => Promise.reject(new Error('boom')))

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(DEFAULT_PROCESSING_ERROR_MESSAGE)
    // The interface must not stay in the in-flight state after a rejection.
    expect(screen.queryByText('Идёт распознавание…')).not.toBeInTheDocument()
    expect(screen.getByText('Распознавание прервано из-за ошибки')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeEnabled()
  })

  it('shows the counters without an error banner for a partial failure', async () => {
    processMock.mockImplementation((_documents, options) => {
      options?.onProgress?.({
        phase: 'completed',
        progress: 1,
        completedCount: 2,
        totalCount: 2,
        succeededCount: 1,
        failedCount: 1,
        currentDocumentId: null,
      })
      return Promise.resolve({
        id: 'job-1',
        documents: [],
        status: 'completed',
        results: [{ documentId: 'doc-a.png', status: 'failed', errorMessage: 'boom' }],
      })
    })

    render(<PageHarness />)
    selectFiles([pngFile('a.png'), pngFile('b.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(await screen.findByText('С ошибками: 1')).toBeInTheDocument()
    expect(screen.getByText('Успешно: 1')).toBeInTheDocument()
    // A partial failure is summarized by the counts, not by a batch-wide banner.
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('clears the whole-batch error when the batch is edited', async () => {
    const failedJob: ProcessingJob = {
      id: 'job-failed',
      documents: [],
      status: 'failed',
      results: [],
      errorMessage: 'Движок OCR не запустился',
    }
    processMock.mockResolvedValueOnce(failedJob)

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    await screen.findByRole('alert')

    await userEvent.click(screen.getByRole('button', { name: 'Удалить a.png' }))

    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps the batch summary out of the live regions so nothing is announced twice', async () => {
    render(<PageHarness />)

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    const summary = screen.getByText('1 документ готов к обработке, 0 отклонено')
    expect(summary.closest('[aria-live]')).toBeNull()
    expect(summary).not.toHaveAttribute('role')
  })

  it('marks the processing section as busy while a run is in flight and clears it afterwards', async () => {
    let resolveRun: (job: ProcessingJob) => void = () => undefined
    processMock.mockImplementation(
      () =>
        new Promise<ProcessingJob>((resolve) => {
          resolveRun = resolve
        }),
    )

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    const region = screen.getByRole('region', { name: 'Прогресс распознавания' })
    expect(region).toHaveAttribute('aria-busy', 'false')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    expect(region).toHaveAttribute('aria-busy', 'true')

    await act(async () => {
      resolveRun(completedJob())
      await Promise.resolve()
    })

    await waitFor(() => expect(region).toHaveAttribute('aria-busy', 'false'))
  })

  it('moves focus to the progress section when a run starts', async () => {
    processMock.mockImplementation(() => new Promise<ProcessingJob>(() => undefined))

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(screen.getByRole('region', { name: 'Прогресс распознавания' })).toHaveFocus()
  })

  it('moves focus to the retry action when a run fails', async () => {
    processMock.mockImplementation(() => Promise.reject(new Error('boom')))

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    await screen.findByRole('alert')

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Повторить запуск' })).toHaveFocus(),
    )
  })

  it('moves focus to the download action once results are ready', async () => {
    processMock.mockResolvedValueOnce(jobWithResults())

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Скачать Excel' })).toHaveFocus())
  })

  it('returns focus to the start action when a run is cancelled', async () => {
    let resolveRun: (job: ProcessingJob) => void = () => undefined
    processMock.mockImplementation(
      () =>
        new Promise<ProcessingJob>((resolve) => {
          resolveRun = resolve
        }),
    )

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    await userEvent.click(screen.getByRole('button', { name: 'Отменить' }))

    await act(async () => {
      resolveRun({ id: 'job-1', documents: [], status: 'failed', results: [] })
      await Promise.resolve()
    })

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toHaveFocus(),
    )
  })

  it('disables the batch controls and announces the busy state during processing', async () => {
    processMock.mockImplementation(() => new Promise<ProcessingJob>(() => undefined))

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    expect(screen.getByRole('button', { name: 'Запустить распознавание' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Очистить пачку' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Область загрузки изображений/ })).toBeDisabled()
    expect(getFileInput()).toBeDisabled()
    expect(screen.getByRole('region', { name: 'Прогресс распознавания' })).toHaveAttribute(
      'aria-busy',
      'true',
    )
  })

  it('describes the clear action with the reason it is disabled', async () => {
    render(<PageHarness />)

    const clearButton = screen.getByRole('button', { name: 'Очистить пачку' })
    const describedBy = clearButton.getAttribute('aria-describedby')
    expect(describedBy).not.toBeNull()
    expect(document.getElementById(describedBy ?? '')).toHaveTextContent('Пачка пуста')

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    expect(clearButton).toBeEnabled()
    expect(document.getElementById(describedBy ?? '')).toHaveTextContent(
      'Удаляет все документы и отклонённые файлы',
    )
  })

  it('offers no engine, preprocessing or diagnostics controls', () => {
    render(<PageHarness />)

    expect(screen.queryByRole('combobox', { name: 'Движок распознавания' })).not.toBeInTheDocument()
    expect(
      screen.queryByRole('checkbox', { name: 'Использовать предобработку изображений' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('checkbox', { name: 'Сохранить диагностическую информацию' }),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'Диагностика обработки' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Скачать диагностику' })).not.toBeInTheDocument()
  })

  it('runs the batch with the fixed engine and preprocessing settings', async () => {
    render(<PageHarness />)

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')
    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    await waitFor(() => expect(processMock).toHaveBeenCalledTimes(1))
    expect(processMock.mock.calls[0]?.[1]).toMatchObject({
      engineId: 'paddleocr',
      preprocessingEnabled: true,
    })
  })

  it('does not offer diagnostics after a completed run', async () => {
    processMock.mockImplementation(() => Promise.resolve(jobWithDocument()))
    render(<PageHarness />)

    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')
    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    await waitFor(() => expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled())
    expect(screen.queryByRole('heading', { name: 'Диагностика обработки' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Скачать диагностику' })).not.toBeInTheDocument()
  })

  it('does not offer the layout-source setting', () => {
    render(<PageHarness />)

    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('renders the progress published by the service while a run is in flight', async () => {
    let resolveRun: (job: ProcessingJob) => void = () => undefined
    processMock.mockImplementation((_documents, options) => {
      options?.onProgress?.({
        phase: 'recognizing',
        progress: 0,
        completedCount: 0,
        totalCount: 2,
        succeededCount: 0,
        failedCount: 0,
        currentDocumentId: 'doc-a.png',
      })
      options?.onProgress?.({
        phase: 'extracting',
        progress: 0.5,
        completedCount: 1,
        totalCount: 2,
        succeededCount: 1,
        failedCount: 0,
        currentDocumentId: 'doc-b.png',
      })
      return new Promise<ProcessingJob>((resolve) => {
        resolveRun = (job) => {
          options?.onProgress?.({
            phase: 'completed',
            progress: 1,
            completedCount: 2,
            totalCount: 2,
            succeededCount: 2,
            failedCount: 0,
            currentDocumentId: null,
          })
          resolve(job)
        }
      })
    })

    render(<PageHarness />)
    selectFiles([pngFile('a.png'), pngFile('b.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    const progress = screen.getByRole('progressbar', { name: 'Общий прогресс пакета' })
    expect(progress).toHaveAttribute('data-phase', 'extracting')
    expect(progress).toHaveAttribute('aria-valuenow', '50')
    expect(progress).toHaveAttribute('data-completed-count', '1')
    expect(progress).toHaveAttribute('data-total-count', '2')
    expect(progress).toHaveAttribute('data-succeeded-count', '1')
    expect(screen.getByText('Извлечение полей: обработано 1 из 2')).toBeInTheDocument()

    const region = screen.getByRole('region', { name: 'Прогресс распознавания' })
    expect(within(region).getByText('b.png')).toBeInTheDocument()

    await act(async () => {
      resolveRun(completedJob())
      await Promise.resolve()
    })

    await waitFor(() => expect(progress).toHaveAttribute('data-phase', 'completed'))
    expect(screen.getByText('Распознавание завершено: обработано 2 из 2')).toBeInTheDocument()
  })

  it('allows starting a new run after a completed one', async () => {
    processMock.mockResolvedValueOnce(jobWithResults()).mockResolvedValueOnce(jobWithResults())

    render(<PageHarness />)
    selectFiles([pngFile('a.png')])
    await screen.findByText('a.png')

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled())

    await userEvent.click(screen.getByRole('button', { name: 'Запустить распознавание' }))

    await waitFor(() => expect(processMock).toHaveBeenCalledTimes(2))
    expect(screen.getByRole('button', { name: 'Скачать Excel' })).toBeEnabled()
  })
})
