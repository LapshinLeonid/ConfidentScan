// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import App from '../../../apps/ocr-reader/src/app/App.tsx'
import type { OcrReaderServices } from '../../../apps/ocr-reader/src/app/composition/createOcrReaderServices.ts'
import type { ReaderProcessOptions } from '../../../apps/ocr-reader/src/application/ports/ReaderRecognition.ts'
import type { ReaderBatchState } from '../../../apps/ocr-reader/src/application/types/ReaderBatch.ts'
import type { OCRDocument, OCRTask, OCRTaskOutcome } from '@confidentscan/ocr-core'

/**
 * Presentation coverage of the reader page.
 *
 * The real {@link App} and the real `useReaderState` controller are rendered;
 * only the recognition port and the upload service are replaced with
 * deterministic fakes that never decode an image or load an engine. Every
 * scenario is driven through the public user actions (drop/pick files, switch
 * the engine, toggle preprocessing, start, cancel, copy), so the checks cover
 * the page as the user experiences it and never mutate the controller
 * directly.
 */

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'clipboard')
})

/** Build a file handle whose identity is derived from its name. */
function file(name: string): File {
  return new File([name], name, { type: 'image/png' })
}

/** A recognized document carrying exactly the given text. */
function document(text: string): OCRDocument {
  return { imageWidth: 10, imageHeight: 20, text, blocks: [{ id: 'block-0', text }] }
}

/** Monotonic counter that gives every accepted file a unique identifier. */
let uploadCounter = 0

/** Upload stub that accepts every file except names starting with `reject`. */
function createTasks(files: readonly File[]): Promise<ReaderBatchState> {
  const accepted = files
    .filter((entry) => !entry.name.startsWith('reject'))
    .map((entry) => {
      const index = uploadCounter++
      const id = `id-${entry.name}-${index}`

      return {
        id,
        name: entry.name,
        size: entry.size,
        lastModified: entry.lastModified,
        mimeType: 'image/png',
        width: 10,
        height: 20,
        blob: entry,
        task: {
          id,
          image: {
            id: `img-${entry.name}-${index}`,
            name: entry.name,
            blob: entry,
            width: 10,
            height: 20,
            mimeType: 'image/png',
          },
        },
      }
    })
  const rejected = files
    .filter((entry) => entry.name.startsWith('reject'))
    .map((entry) => ({ fileName: entry.name, code: 'unsupported_format' as const }))

  return Promise.resolve({ accepted, rejected })
}

/** A recording fake recognition port. */
function createRecognition() {
  const processTasks = vi.fn<
    (tasks: readonly OCRTask[], options: ReaderProcessOptions) => Promise<readonly OCRTaskOutcome[]>
  >((tasks) =>
    Promise.resolve(
      tasks.map((task) => ({
        taskId: task.id,
        result: { status: 'recognized', document: document(task.image.name) },
      })),
    ),
  )
  const initializeEngine = vi.fn<OcrReaderServices['initializeEngine']>(() => Promise.resolve())
  const terminate = vi.fn<OcrReaderServices['terminate']>(() => Promise.resolve())
  return { processTasks, initializeEngine, terminate }
}

/** Assemble a service graph around the recording recognition port. */
function createServices(recognition: ReturnType<typeof createRecognition>): OcrReaderServices {
  return {
    createTasks,
    processTasks: recognition.processTasks,
    initializeEngine: recognition.initializeEngine,
    terminate: recognition.terminate,
  }
}

/** Render the real app with a fake service graph. */
function renderReader(recognition = createRecognition()) {
  render(<App createServices={() => createServices(recognition)} />)
  return recognition
}

/** The visually hidden file input of the upload control. */
function getFileInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>('Выбрать изображения')
}

/** Select the given files through the hidden file input. */
function selectFiles(files: readonly File[]): void {
  fireEvent.change(getFileInput(), { target: { files } })
}

/** Stub `navigator.clipboard.writeText` with a controlled implementation. */
function stubClipboard(writeText: (text: string) => Promise<void>): ReturnType<typeof vi.fn> {
  const spy = vi.fn(writeText)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: spy }, configurable: true })
  return spy
}

/** Read the current content of the result field. */
function readResult(): string {
  return screen.getByTestId<HTMLTextAreaElement>('reader-result').value
}

describe('ReaderPage presentation', () => {
  it('exposes the build identity on the rendered root element', () => {
    renderReader()

    const root = screen.getByTestId('reader-app')
    expect(root).toHaveAttribute('data-app-version')
    expect(root).toHaveAttribute('data-app-commit')
  })

  it('shows both working areas with empty states before any file is accepted', () => {
    renderReader()

    // The file list and the text field are both present from the first display.
    const files = screen.getByTestId('reader-result-files')
    expect(files).toBeInTheDocument()
    expect(screen.getByTestId('reader-result-files-empty')).toHaveTextContent(
      'Нет загруженных файлов',
    )
    expect(screen.getByTestId('reader-result')).toHaveAttribute(
      'placeholder',
      'Здесь появится распознанный текст.',
    )
    // The actions are visible but disabled while their rules do not allow them.
    expect(screen.getByTestId('reader-copy')).toBeDisabled()
    expect(screen.getByTestId('reader-export')).toBeDisabled()
  })

  it('accepts a mixed batch, reports rejections and lists files in selection order', async () => {
    renderReader()

    selectFiles([file('a.png'), file('reject.png'), file('b.png')])

    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))
    const accepted = screen.getAllByTestId('reader-file').map((item) => item.dataset.fileName)
    expect(accepted).toEqual(['a.png', 'b.png'])

    const rejected = screen.getByTestId('reader-rejected')
    expect(rejected.dataset.fileName).toBe('reject.png')
    expect(rejected).toHaveTextContent('Формат не поддерживается')
  })

  it('removes a file and clears the whole batch', async () => {
    renderReader()

    selectFiles([file('a.png'), file('b.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))

    await userEvent.click(screen.getByRole('button', { name: 'Удалить a.png' }))
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))

    await userEvent.click(screen.getByTestId('reader-clear'))
    await waitFor(() => expect(screen.queryByTestId('reader-file')).not.toBeInTheDocument())
  })

  it('recognizes a batch and shows the first recognized file by default', async () => {
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation((tasks) =>
      Promise.resolve(
        tasks.map((task) => ({
          taskId: task.id,
          result: {
            status: 'recognized' as const,
            document: document(task.image.name === 'a.png' ? 'первая\nстрока' : 'вторая'),
          },
        })),
      ),
    )
    renderReader(recognition)

    selectFiles([file('a.png'), file('b.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))

    await userEvent.click(screen.getByTestId('reader-start'))

    await waitFor(() => expect(recognition.processTasks).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )
    expect(readResult()).toBe('первая\nстрока')

    // The recognized files are listed in selection order and the first one is
    // highlighted.
    const tabs = screen.getAllByTestId('reader-result-file')
    expect(tabs.map((tab) => tab.dataset.fileName)).toEqual(['a.png', 'b.png'])
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(tabs[1]).toHaveAttribute('aria-selected', 'false')
  })

  it('lists every accepted file, disabled, before and during a run', async () => {
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation(async (tasks) => {
      await pending
      return tasks.map((task) => ({
        taskId: task.id,
        result: { status: 'recognized' as const, document: document(task.image.name) },
      }))
    })
    renderReader(recognition)

    selectFiles([file('a.png'), file('b.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))

    // As soon as the files are accepted every one of them is listed and
    // disabled, before recognition starts.
    const queuedTabs = screen.getAllByTestId('reader-result-file')
    expect(queuedTabs.map((tab) => tab.dataset.fileName)).toEqual(['a.png', 'b.png'])
    for (const tab of queuedTabs) {
      expect(tab).toBeDisabled()
    }
    expect(screen.getByTestId('reader-result-files')).toHaveAttribute('data-disabled', 'false')

    await userEvent.click(screen.getByTestId('reader-start'))

    // The same files stay listed and disabled while recognition runs.
    const runningTabs = screen.getAllByTestId('reader-result-file')
    expect(runningTabs.map((tab) => tab.dataset.fileName)).toEqual(['a.png', 'b.png'])
    for (const tab of runningTabs) {
      expect(tab).toBeDisabled()
    }
    expect(screen.getByTestId('reader-result-files')).toHaveAttribute('data-disabled', 'true')

    await act(async () => {
      release()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    // Once the run finishes the recognized files become selectable again.
    const completedTabs = screen.getAllByTestId('reader-result-file')
    expect(completedTabs).toHaveLength(2)
    for (const tab of completedTabs) {
      expect(tab).toBeEnabled()
    }
    expect(screen.getByTestId('reader-result-files')).toHaveAttribute('data-disabled', 'false')
  })

  it('lists accepted files before OCR without showing any text', async () => {
    renderReader()

    selectFiles([file('a.png'), file('b.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))

    // The queued files are listed before the run, but the field stays empty
    // because no result has been received for any of them yet.
    const tabs = screen.getAllByTestId('reader-result-file')
    expect(tabs.map((tab) => tab.dataset.fileName)).toEqual(['a.png', 'b.png'])
    for (const tab of tabs) {
      expect(tab).toBeDisabled()
    }
    expect(readResult()).toBe('')
  })

  it('keeps a failed file in the result list, disabled, after the run', async () => {
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation((tasks) =>
      Promise.resolve(
        tasks.map((task) =>
          task.image.name === 'bad.png'
            ? {
                taskId: task.id,
                result: {
                  status: 'failed' as const,
                  error: { code: 'recognition_failed' as const, message: 'сбой' },
                },
              }
            : {
                taskId: task.id,
                result: { status: 'recognized' as const, document: document('ok') },
              },
        ),
      ),
    )
    renderReader(recognition)

    selectFiles([file('good.png'), file('bad.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    const tabs = screen.getAllByTestId('reader-result-file')
    expect(tabs.map((tab) => tab.dataset.fileName)).toEqual(['good.png', 'bad.png'])
    expect(tabs[0]).toBeEnabled()
    expect(tabs[1]).toBeDisabled()
  })

  it('switches the shown text to the selected file without re-running the OCR', async () => {
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation((tasks) =>
      Promise.resolve(
        tasks.map((task) => ({
          taskId: task.id,
          result: {
            status: 'recognized' as const,
            document: document(task.image.name === 'a.png' ? 'первая\nстрока' : 'вторая'),
          },
        })),
      ),
    )
    renderReader(recognition)

    selectFiles([file('a.png'), file('b.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    await userEvent.click(screen.getAllByTestId('reader-result-file')[1] as HTMLElement)
    expect(readResult()).toBe('вторая')

    await userEvent.click(screen.getAllByTestId('reader-result-file')[0] as HTMLElement)
    expect(readResult()).toBe('первая\nстрока')

    // Switching between stored results never triggers another recognition.
    expect(recognition.processTasks).toHaveBeenCalledTimes(1)
  })

  it('switches the selected file with the arrow, Home and End keys', async () => {
    renderReader()

    selectFiles([file('a.png'), file('b.png'), file('c.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(3))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    // The first recognized file is selected and owns the tab order.
    const tabs = screen.getAllByTestId('reader-result-file')
    expect(tabs[0]).toHaveAttribute('tabindex', '0')
    expect(tabs[1]).toHaveAttribute('tabindex', '-1')
    expect(readResult()).toBe('a.png')

    ;(tabs[0] as HTMLElement).focus()
    await userEvent.keyboard('{ArrowRight}')
    expect(readResult()).toBe('b.png')
    expect(screen.getAllByTestId('reader-result-file')[1] as HTMLElement).toHaveFocus()
    expect(screen.getAllByTestId('reader-result-file')[1] as HTMLElement).toHaveAttribute(
      'aria-selected',
      'true',
    )

    await userEvent.keyboard('{ArrowRight}')
    expect(readResult()).toBe('c.png')

    // Wrapping moves from the last file back to the first.
    await userEvent.keyboard('{ArrowRight}')
    expect(readResult()).toBe('a.png')
    expect(screen.getAllByTestId('reader-result-file')[0] as HTMLElement).toHaveFocus()

    await userEvent.keyboard('{End}')
    expect(readResult()).toBe('c.png')
    expect(screen.getAllByTestId('reader-result-file')[2] as HTMLElement).toHaveFocus()

    await userEvent.keyboard('{Home}')
    expect(readResult()).toBe('a.png')

    await userEvent.keyboard('{ArrowLeft}')
    expect(readResult()).toBe('c.png')
  })

  it('shows a single recognized file automatically', async () => {
    renderReader()

    selectFiles([file('only.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    expect(screen.getAllByTestId('reader-result-file')).toHaveLength(1)
    expect(readResult()).toBe('only.png')
  })

  it('keeps same-named files as independent results and selects them separately', async () => {
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation((tasks) =>
      Promise.resolve(
        tasks.map((task, index) => ({
          taskId: task.id,
          result: {
            status: 'recognized' as const,
            document: document(index === 0 ? 'первый дубль' : 'второй дубль'),
          },
        })),
      ),
    )
    renderReader(recognition)

    // Different sizes keep the two same-named files distinct for the batch.
    const first = new File(['aa'], 'scan.png', { type: 'image/png' })
    const second = new File(['bbbb'], 'scan.png', { type: 'image/png' })
    selectFiles([first, second])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    const tabs = screen.getAllByTestId('reader-result-file')
    expect(tabs.map((tab) => tab.dataset.fileName)).toEqual(['scan.png', 'scan.png'])
    expect(readResult()).toBe('первый дубль')

    await userEvent.click(tabs[1] as HTMLElement)
    expect(readResult()).toBe('второй дубль')
  })

  it('drops the previous batch results when a new batch is recognized', async () => {
    const recognition = createRecognition()
    renderReader(recognition)

    selectFiles([file('a.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )
    expect(readResult()).toBe('a.png')

    await userEvent.click(screen.getByTestId('reader-clear'))
    await waitFor(() => expect(screen.queryByTestId('reader-file')).not.toBeInTheDocument())
    expect(screen.queryByTestId('reader-result-file')).not.toBeInTheDocument()

    selectFiles([file('c.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() => expect(recognition.processTasks).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    const tabs = screen.getAllByTestId('reader-result-file')
    expect(tabs.map((tab) => tab.dataset.fileName)).toEqual(['c.png'])
    expect(readResult()).toBe('c.png')
  })

  it('keeps advanced settings collapsed by default and the primary action available', async () => {
    renderReader()

    selectFiles([file('a.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))

    const advanced = screen.getByTestId('reader-advanced-settings')
    expect(advanced).not.toHaveAttribute('open')

    // The main scenario needs no engine or preprocessing choice: the primary
    // action is reachable and enabled while the block stays collapsed.
    expect(screen.getByTestId('reader-start')).toBeEnabled()

    await userEvent.click(screen.getByText('Расширенные настройки'))
    expect(advanced).toHaveAttribute('open')

    const engineOptions = screen
      .getAllByRole('option')
      .map((option) => option.getAttribute('value'))
    expect(engineOptions).toContain('tesseract')
    expect(engineOptions).toContain('paddleocr')
    // The default configuration selects PaddleOCR with preprocessing on.
    expect(screen.getByTestId('reader-engine-select')).toHaveValue('paddleocr')
    expect(screen.getByTestId('reader-preprocessing-toggle')).toBeChecked()
  })

  it('switches engines and toggles preprocessing for the run', async () => {
    const recognition = createRecognition()
    renderReader(recognition)

    selectFiles([file('a.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))

    await userEvent.click(screen.getByText('Расширенные настройки'))
    await userEvent.selectOptions(screen.getByTestId('reader-engine-select'), 'tesseract')
    await waitFor(() => expect(recognition.initializeEngine).toHaveBeenCalledWith('tesseract'))

    await userEvent.click(screen.getByTestId('reader-preprocessing-toggle'))
    expect(screen.getByTestId('reader-preprocessing-toggle')).not.toBeChecked()

    await userEvent.click(screen.getByTestId('reader-start'))

    await waitFor(() => expect(recognition.processTasks).toHaveBeenCalledTimes(1))
    const options = recognition.processTasks.mock.calls[0]?.[1]
    expect(options?.engineId).toBe('tesseract')
    expect(options?.preprocessingEnabled).toBe(false)
  })

  it('copies only the selected file text and follows the selection', async () => {
    const writeText = stubClipboard(() => Promise.resolve())
    renderReader()

    selectFiles([file('a.png'), file('b.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    // The default selection is the first file, so only its text is copied.
    expect(readResult()).toBe('a.png')
    await userEvent.click(screen.getByTestId('reader-copy'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('a.png'))
    expect(screen.getByTestId('reader-copy-status')).toHaveTextContent('Текст скопирован')

    // After switching to the second file the copy action uses the new result.
    await userEvent.click(screen.getAllByTestId('reader-result-file')[1] as HTMLElement)
    expect(readResult()).toBe('b.png')
    await userEvent.click(screen.getByTestId('reader-copy'))
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('b.png'))
  })

  it('reports a clipboard failure and keeps the field selectable', async () => {
    const writeText = stubClipboard(() => Promise.reject(new Error('denied')))
    renderReader()

    selectFiles([file('a.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )

    await userEvent.click(screen.getByTestId('reader-copy'))

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1))
    const status = await screen.findByTestId('reader-copy-status')
    await waitFor(() => expect(status).toHaveAttribute('data-state', 'failed'))
    expect(status).toHaveTextContent('Не удалось скопировать')
    // The field stays editable-looking (read-only but selectable) for manual copy.
    expect(screen.getByTestId('reader-result')).toHaveAttribute('readonly')
  })

  it('disables copy while the result is empty and while a run is in flight', async () => {
    let release: () => void = () => undefined
    const pending = new Promise<void>((resolve) => {
      release = resolve
    })
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation(async (tasks) => {
      await pending
      return tasks.map((task) => ({
        taskId: task.id,
        result: { status: 'recognized' as const, document: document(task.image.name) },
      }))
    })
    renderReader(recognition)

    // Empty result: copy is disabled.
    expect(screen.getByTestId('reader-copy')).toBeDisabled()

    selectFiles([file('a.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))

    // Run in flight: copy stays disabled and the controls are frozen.
    expect(screen.getByTestId('reader-copy')).toBeDisabled()
    expect(screen.getByTestId('reader-engine-select')).toBeDisabled()
    expect(screen.getByTestId('reader-preprocessing-toggle')).toBeDisabled()
    expect(screen.getByTestId('reader-cancel')).toBeInTheDocument()

    await act(async () => {
      release()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )
    expect(screen.getByTestId('reader-copy')).toBeEnabled()
  })

  it('cancels a run in flight and allows a new run afterwards', async () => {
    let rejectRun: (error: unknown) => void = () => undefined
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation(
      () =>
        new Promise<readonly OCRTaskOutcome[]>((_resolve, reject) => {
          rejectRun = reject
        }),
    )
    recognition.terminate.mockImplementation(() => {
      rejectRun(new Error('aborted'))
      return Promise.resolve()
    })
    renderReader(recognition)

    selectFiles([file('a.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))

    expect(screen.getByTestId('reader-cancel')).toBeInTheDocument()
    await userEvent.click(screen.getByTestId('reader-cancel'))

    // The cancelled run publishes no result and the batch is editable again.
    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'idle'),
    )
    expect(readResult()).toBe('')

    await userEvent.click(screen.getByTestId('reader-start'))
    await waitFor(() => expect(recognition.processTasks).toHaveBeenCalledTimes(2))
  })

  it('shows a partial failure separately from the successful text', async () => {
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation((tasks) =>
      Promise.resolve(
        tasks.map((task) =>
          task.image.name === 'bad.png'
            ? {
                taskId: task.id,
                result: {
                  status: 'failed' as const,
                  error: { code: 'recognition_failed' as const, message: 'движок упал' },
                },
              }
            : {
                taskId: task.id,
                result: { status: 'recognized' as const, document: document('ok') },
              },
        ),
      ),
    )
    renderReader(recognition)

    selectFiles([file('good.png'), file('bad.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(2))
    await userEvent.click(screen.getByTestId('reader-start'))

    await waitFor(() =>
      expect(screen.getByTestId('reader-progress')).toHaveAttribute('data-phase', 'completed'),
    )
    expect(readResult()).toBe('ok')
    const errors = screen.getByTestId('reader-partial-errors')
    expect(errors).toHaveTextContent('bad.png')
    expect(errors).toHaveTextContent('движок упал')
    expect(screen.getByText('Распознано: 1')).toBeInTheDocument()
    expect(screen.getByText('С ошибками: 1')).toBeInTheDocument()
  })

  it('reports a whole-batch failure and retries through the banner', async () => {
    const recognition = createRecognition()
    recognition.processTasks.mockRejectedValueOnce(new Error('движок не запустился'))
    renderReader(recognition)

    selectFiles([file('a.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))

    expect(await screen.findByRole('alert')).toHaveTextContent('движок не запустился')
    expect(screen.getByTestId('reader-start')).toBeEnabled()

    await userEvent.click(screen.getByTestId('reader-retry'))
    await waitFor(() => expect(recognition.processTasks).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })

  it('reports the absence of text separately when nothing was recognized', async () => {
    const recognition = createRecognition()
    recognition.processTasks.mockImplementation((tasks) =>
      Promise.resolve(
        tasks.map((task) => ({
          taskId: task.id,
          result: { status: 'recognized' as const, document: document('   ') },
        })),
      ),
    )
    renderReader(recognition)

    selectFiles([file('blank.png')])
    await waitFor(() => expect(screen.getAllByTestId('reader-file')).toHaveLength(1))
    await userEvent.click(screen.getByTestId('reader-start'))

    await waitFor(() => expect(screen.getByTestId('reader-empty-notice')).toBeInTheDocument())
    expect(readResult()).toBe('')
    expect(screen.getByTestId('reader-copy')).toBeDisabled()
  })
})
