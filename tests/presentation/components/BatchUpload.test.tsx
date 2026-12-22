// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, render, screen, fireEvent, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createDocuments } from '@/application/services/DocumentService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ProcessingStatus } from '@/domain/document/ProcessingStatus.ts'
import type { ImageDecoder } from '@/domain/image/imageValidation.ts'
import BatchUpload from '@/presentation/components/BatchUpload/BatchUpload.tsx'
import { MAX_BATCH_SIZE } from '@/shared/config/upload.ts'
import type { RejectedFile } from '@/shared/types/upload.ts'

import { GIF_BYTES, imageFile, pngBytes } from '../../helpers/imageFixtures.ts'

afterEach(() => {
  cleanup()
})

const ACCEPT_ATTRIBUTE = 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp'

const decode800x600: ImageDecoder = () => Promise.resolve({ width: 800, height: 600 })

/** A valid PNG file with the given name. */
function validFile(name: string): File {
  return imageFile(name, 'image/png', pngBytes(800, 600))
}

/** A file with an unsupported format. */
function invalidFile(name: string): File {
  return imageFile(name, 'image/gif', GIF_BYTES)
}

/** Build a document without going through the service. */
function makeDocument(file: File, width: number, height: number): Document {
  return {
    id: `${file.name}-id`,
    image: {
      id: `${file.name}-image`,
      name: file.name,
      blob: file,
      width,
      height,
      mimeType: 'image/png',
    },
    status: 'uploaded',
  }
}

/** Minimal `DataTransfer`-shaped object accepted by the drop handler. */
interface FakeDataTransfer {
  readonly files: readonly File[]
  readonly items: readonly {
    readonly kind: string
    getAsFile: () => File | null
    webkitGetAsEntry: () => { isDirectory: boolean } | null
  }[]
}

/** A drop entry that carries a regular file. */
function fileItem(file: File) {
  return { kind: 'file', getAsFile: () => file, webkitGetAsEntry: () => null }
}

/** A drop entry that represents a directory. */
function directoryItem() {
  return { kind: 'file', getAsFile: () => null, webkitGetAsEntry: () => ({ isDirectory: true }) }
}

/** A drop entry that is not a file (for example text or a link). */
function textItem() {
  return { kind: 'string', getAsFile: () => null, webkitGetAsEntry: () => null }
}

/** Build a fake data transfer from the given items. */
function dataTransfer(items: FakeDataTransfer['items'], files: readonly File[] = []): DataTransfer {
  return { files, items } as unknown as DataTransfer
}

interface HarnessProps {
  readonly isProcessingStarted?: boolean
  readonly initialDocuments?: readonly Document[]
  readonly initialRejected?: readonly RejectedFile[]
}

/**
 * Wires {@link BatchUpload} to the real upload service so the tests exercise
 * the documented props/callbacks contract rather than a mock.
 */
function Harness({
  isProcessingStarted = false,
  initialDocuments = [],
  initialRejected = [],
}: HarnessProps) {
  const [documents, setDocuments] = useState<readonly Document[]>(initialDocuments)
  const [rejected, setRejected] = useState<readonly RejectedFile[]>(initialRejected)

  const handleFilesSelected = (files: readonly File[]): void => {
    void createDocuments(files, { decodeImage: decode800x600 }).then((result) => {
      setDocuments((previous) => [...previous, ...result.documents])
      setRejected((previous) => [...previous, ...result.rejected])
    })
  }

  return (
    <BatchUpload
      documents={documents}
      rejected={rejected}
      onFilesSelected={handleFilesSelected}
      onRemoveDocument={(id) => {
        setDocuments((previous) => previous.filter((document) => document.id !== id))
      }}
      onRemoveRejected={(target) => {
        setRejected((previous) => previous.filter((file) => file !== target))
      }}
      isProcessingStarted={isProcessingStarted}
    />
  )
}

function getFileInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>('Выбрать изображения')
}

function getDropzone(): HTMLButtonElement {
  return screen.getByRole<HTMLButtonElement>('button', { name: /Область загрузки/ })
}

describe('BatchUpload', () => {
  it('renders the empty state and the live counter', () => {
    render(<Harness />)

    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Выбрано: 0 файлов / Отклонено: 0')
  })

  it('configures the file input for multiple images', () => {
    render(<Harness />)

    const input = getFileInput()
    expect(input).toHaveAttribute('type', 'file')
    expect(input).toHaveAttribute('multiple')
    expect(input).toHaveAttribute('accept', ACCEPT_ATTRIBUTE)
  })

  it('exposes stable test ids and file names for the browser runner', () => {
    render(
      <Harness
        initialDocuments={[makeDocument(validFile('first.png'), 800, 600)]}
        initialRejected={[
          { fileName: 'second.gif', errorCode: 'unsupported_format', reason: 'формат' },
        ]}
      />,
    )

    expect(getFileInput()).toHaveAttribute('data-testid', 'batch-upload-input')
    expect(screen.getByTestId('batch-upload-document')).toHaveAttribute(
      'data-file-name',
      'first.png',
    )
    expect(screen.getByTestId('batch-upload-rejected')).toHaveAttribute(
      'data-file-name',
      'second.gif',
    )
    expect(screen.getByTestId('batch-upload-rejected')).toHaveAttribute(
      'data-error-code',
      'unsupported_format',
    )
  })

  it('accepts several files selected in the dialog', async () => {
    render(<Harness />)

    fireEvent.change(getFileInput(), {
      target: { files: [validFile('a.png'), validFile('b.png'), validFile('c.png')] },
    })

    expect(await screen.findByText('a.png')).toBeInTheDocument()
    expect(screen.getByText('b.png')).toBeInTheDocument()
    expect(screen.getByText('c.png')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Выбрано: 3 файла / Отклонено: 0')
  })

  it('shows size, dimensions and the uploaded status for accepted files', async () => {
    render(<Harness />)

    fireEvent.change(getFileInput(), { target: { files: [validFile('scan.png')] } })

    const item = (await screen.findByText('scan.png')).closest('li')
    expect(item).not.toBeNull()
    expect(within(item as HTMLElement).getByText(/800 × 600/)).toBeInTheDocument()
    const badge = within(item as HTMLElement).getByText('Загружен')
    expect(badge).toHaveAttribute('data-status', 'uploaded')
    expect(within(item as HTMLElement).queryByText('uploaded')).not.toBeInTheDocument()
  })

  it('shows the human-readable reason for a failed document', () => {
    const failed: Document = {
      ...makeDocument(validFile('bad.png'), 800, 600),
      status: 'failed',
      ocrError: {
        code: 'unsupported_image',
        message: 'Это изображение не поддерживается или повреждено.',
      },
    }

    render(<BatchUpload documents={[failed]} />)

    const item = screen.getByText('bad.png').closest('li')
    expect(item).not.toBeNull()
    expect(within(item as HTMLElement).getByText('Ошибка')).toHaveAttribute('data-status', 'failed')
    expect(
      within(item as HTMLElement).getByText('Это изображение не поддерживается или повреждено.'),
    ).toBeInTheDocument()
    expect(
      within(item as HTMLElement).getByText('Это изображение не поддерживается или повреждено.'),
    ).toHaveAttribute('data-error-code', 'unsupported_image')
  })

  it('renders a localized caption for every known status', () => {
    const statuses: readonly (readonly [ProcessingStatus, string])[] = [
      ['uploaded', 'Загружен'],
      ['preprocessing', 'Подготовка'],
      ['recognizing', 'Распознаётся'],
      ['extracting', 'Извлечение полей'],
      ['completed', 'Готово'],
      ['failed', 'Ошибка'],
    ]

    const documents = statuses.map(([status], index): Document => {
      const file = validFile(`status-${status}-${index}.png`)
      return { ...makeDocument(file, 800, 600), status }
    })

    render(<BatchUpload documents={documents} />)

    for (const [status, label] of statuses) {
      const badge = screen.getByText(label)
      expect(badge).toHaveAttribute('data-status', status)
    }
  })

  it('shows the reason of a processing error and keeps its machine-readable code', () => {
    const failed: Document = {
      ...makeDocument(validFile('processing-bad.png'), 800, 600),
      status: 'failed',
      processingError: 'Не удалось извлечь поля: неизвестный формат таблицы.',
    }

    render(<BatchUpload documents={[failed]} />)

    const reason = screen.getByText('Не удалось извлечь поля: неизвестный формат таблицы.')
    expect(reason).toHaveAttribute('data-error-code', 'processing_error')
    expect(screen.getByText('Ошибка')).toHaveAttribute('data-status', 'failed')
  })

  it('shows both the OCR and the processing reasons when both are present', () => {
    const failed: Document = {
      ...makeDocument(validFile('both-bad.png'), 800, 600),
      status: 'failed',
      ocrError: { code: 'recognition_failed', message: 'Движок не смог распознать текст.' },
      processingError: 'Структурный анализ не удался.',
    }

    render(<BatchUpload documents={[failed]} />)

    expect(screen.getByText('Движок не смог распознать текст.')).toHaveAttribute(
      'data-error-code',
      'recognition_failed',
    )
    expect(screen.getByText('Структурный анализ не удался.')).toHaveAttribute(
      'data-error-code',
      'processing_error',
    )
  })

  it('shows no reason for a document without errors', () => {
    const completed: Document = {
      ...makeDocument(validFile('ok.png'), 800, 600),
      status: 'completed',
    }

    const { container } = render(<BatchUpload documents={[completed]} />)

    expect(screen.getByText('Готово')).toHaveAttribute('data-status', 'completed')
    expect(container.querySelectorAll('.batch-upload__reason')).toHaveLength(0)
  })

  it('falls back to the raw value for an unknown status without crashing', () => {
    const future: Document = {
      ...makeDocument(validFile('future.png'), 800, 600),
      status: 'archived' as ProcessingStatus,
    }

    render(<BatchUpload documents={[future]} />)

    expect(screen.getByText('archived')).toHaveAttribute('data-status', 'archived')
  })

  it('keeps a Cyrillic name and exposes the full name in the title', async () => {
    const name = 'Очень длинное кириллическое имя выписки.png'
    render(<Harness />)

    fireEvent.change(getFileInput(), { target: { files: [validFile(name)] } })

    const label = await screen.findByText(name)
    expect(label).toHaveAttribute('title', name)
  })

  it('resets the input so the same file can be selected again after removal', async () => {
    render(<Harness />)

    const file = validFile('again.png')
    const input = getFileInput()

    fireEvent.change(input, { target: { files: [file] } })
    expect(await screen.findByText('again.png')).toBeInTheDocument()
    expect(input.value).toBe('')

    await userEvent.click(screen.getByRole('button', { name: 'Удалить again.png' }))
    expect(screen.queryByText('again.png')).not.toBeInTheDocument()

    fireEvent.change(getFileInput(), { target: { files: [file] } })
    expect(await screen.findByText('again.png')).toBeInTheDocument()
  })

  it('cancelling the dialog keeps the already selected batch', async () => {
    render(<Harness />)

    fireEvent.change(getFileInput(), { target: { files: [validFile('keep.png')] } })
    expect(await screen.findByText('keep.png')).toBeInTheDocument()

    fireEvent.change(getFileInput(), { target: { files: [] } })

    expect(screen.getByText('keep.png')).toBeInTheDocument()
  })

  it('removes only the selected file and restores the empty state', async () => {
    render(<Harness />)

    fireEvent.change(getFileInput(), {
      target: { files: [validFile('one.png'), validFile('two.png'), validFile('three.png')] },
    })

    await screen.findByText('one.png')
    await userEvent.click(screen.getByRole('button', { name: 'Удалить two.png' }))

    expect(screen.queryByText('two.png')).not.toBeInTheDocument()
    expect(screen.getByText('one.png')).toBeInTheDocument()
    expect(screen.getByText('three.png')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Выбрано: 2 файла / Отклонено: 0')

    await userEvent.click(screen.getByRole('button', { name: 'Удалить one.png' }))
    await userEvent.click(screen.getByRole('button', { name: 'Удалить three.png' }))

    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Выбрано: 0 файлов / Отклонено: 0')
  })

  it('accepts a mixed batch and reports the rejected file with its reason', async () => {
    render(<Harness />)

    fireEvent.change(getFileInput(), {
      target: { files: [validFile('good.png'), invalidFile('bad.gif')] },
    })

    expect(await screen.findByText('good.png')).toBeInTheDocument()
    const rejectedItem = (await screen.findByText('bad.gif')).closest('li')
    expect(rejectedItem).not.toBeNull()
    expect(
      within(rejectedItem as HTMLElement).getByText('Код ошибки: unsupported_format'),
    ).toBeInTheDocument()
    expect(
      within(rejectedItem as HTMLElement).getByText(/Неподдерживаемый формат/),
    ).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('Выбрано: 1 файл / Отклонено: 1')
  })

  it('accepts a batch of exactly MAX_BATCH_SIZE files', async () => {
    render(<Harness />)

    const files = Array.from({ length: MAX_BATCH_SIZE }, (_value, index) =>
      validFile(`photo-${index}.png`),
    )

    fireEvent.change(getFileInput(), { target: { files } })

    expect(await screen.findByText('photo-0.png')).toBeInTheDocument()
    expect(screen.getByText(`photo-${MAX_BATCH_SIZE - 1}.png`)).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent(
      `Выбрано: ${MAX_BATCH_SIZE} файлов / Отклонено: 0`,
    )
  })

  it('removes a rejected file on its own', async () => {
    render(<Harness />)

    fireEvent.change(getFileInput(), { target: { files: [invalidFile('bad.gif')] } })

    await screen.findByText('bad.gif')
    await userEvent.click(screen.getByRole('button', { name: 'Удалить bad.gif' }))

    expect(screen.queryByText('bad.gif')).not.toBeInTheDocument()
    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
  })

  it('handles a drop of several files', async () => {
    render(<Harness />)

    fireEvent.drop(getDropzone(), {
      dataTransfer: dataTransfer([
        fileItem(validFile('dropped-a.png')),
        fileItem(validFile('dropped-b.png')),
      ]),
    })

    expect(await screen.findByText('dropped-a.png')).toBeInTheDocument()
    expect(screen.getByText('dropped-b.png')).toBeInTheDocument()
  })

  it('handles a mixed drop of valid and invalid files', async () => {
    render(<Harness />)

    fireEvent.drop(getDropzone(), {
      dataTransfer: dataTransfer([fileItem(validFile('ok.png')), fileItem(invalidFile('bad.gif'))]),
    })

    expect(await screen.findByText('ok.png')).toBeInTheDocument()
    expect(await screen.findByText('bad.gif')).toBeInTheDocument()
  })

  it('reports a dropped directory instead of crashing', () => {
    render(<Harness />)

    fireEvent.drop(getDropzone(), { dataTransfer: dataTransfer([directoryItem()]) })

    expect(screen.getByRole('alert')).toHaveTextContent('Папки не поддерживаются')
    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
  })

  it('reports a dropped non-file item instead of crashing', () => {
    render(<Harness />)

    fireEvent.drop(getDropzone(), { dataTransfer: dataTransfer([textItem()]) })

    expect(screen.getByRole('alert')).toHaveTextContent('JPEG, PNG или WebP')
  })

  it('reports an empty drop', () => {
    render(<Harness />)

    fireEvent.drop(getDropzone(), { dataTransfer: dataTransfer([]) })

    expect(screen.getByRole('alert')).toHaveTextContent('Не удалось получить файлы')
  })

  it('toggles the drag state on dragenter and dragleave', () => {
    render(<Harness />)

    const dropzone = getDropzone()
    fireEvent.dragEnter(dropzone)
    expect(dropzone.className).toContain('batch-upload__dropzone--active')

    fireEvent.dragLeave(dropzone)
    expect(dropzone.className).not.toContain('batch-upload__dropzone--active')
  })

  it('clears a previous drop error after a successful drop', () => {
    render(<Harness />)

    const dropzone = getDropzone()
    fireEvent.drop(dropzone, { dataTransfer: dataTransfer([directoryItem()]) })
    expect(screen.getByRole('alert')).toBeInTheDocument()

    fireEvent.drop(dropzone, { dataTransfer: dataTransfer([fileItem(validFile('ok.png'))]) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('opens the file dialog on click', async () => {
    render(<Harness />)

    const clickSpy = vi.spyOn(getFileInput(), 'click').mockImplementation(() => undefined)

    await userEvent.click(getDropzone())

    expect(clickSpy).toHaveBeenCalledTimes(1)
  })

  it('opens the file dialog from the keyboard', async () => {
    render(<Harness />)

    const clickSpy = vi.spyOn(getFileInput(), 'click').mockImplementation(() => undefined)

    getDropzone().focus()
    await userEvent.keyboard('{Enter}')

    expect(clickSpy).toHaveBeenCalledTimes(1)
  })

  it('opens the file dialog with the Space key', async () => {
    render(<Harness />)

    const clickSpy = vi.spyOn(getFileInput(), 'click').mockImplementation(() => undefined)

    getDropzone().focus()
    await userEvent.keyboard(' ')

    expect(clickSpy).toHaveBeenCalledTimes(1)
  })

  it('disables the remove buttons while processing has started', () => {
    render(
      <Harness
        isProcessingStarted
        initialDocuments={[makeDocument(validFile('locked.png'), 800, 600)]}
        initialRejected={[
          {
            fileName: 'bad.gif',
            errorCode: 'unsupported_format',
            reason: 'Неподдерживаемый формат',
          },
        ]}
      />,
    )

    expect(screen.getByRole('button', { name: 'Удалить locked.png' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Удалить bad.gif' })).toBeDisabled()
  })

  it('disables the drop zone and the file input while processing has started', () => {
    render(<Harness isProcessingStarted />)

    expect(getDropzone()).toBeDisabled()
    expect(getFileInput()).toBeDisabled()
  })

  it('keeps the remove buttons enabled before processing starts', () => {
    render(<Harness initialDocuments={[makeDocument(validFile('free.png'), 800, 600)]} />)

    expect(screen.getByRole('button', { name: 'Удалить free.png' })).toBeEnabled()
  })

  it('renders no image previews and performs no network requests', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const { container } = render(<Harness />)

    fireEvent.change(getFileInput(), { target: { files: [validFile('scan.png')] } })
    await screen.findByText('scan.png')

    expect(container.querySelectorAll('img')).toHaveLength(0)
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
  })

  it('does not crash when no callbacks are provided', () => {
    render(<BatchUpload />)

    fireEvent.drop(getDropzone(), {
      dataTransfer: dataTransfer([fileItem(validFile('orphan.png'))]),
    })
    fireEvent.change(getFileInput(), { target: { files: [validFile('orphan.png')] } })

    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
  })
})
