// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import App from '@/app/App.tsx'

import { GIF_BYTES, imageFile, jpegBytes, pngBytes, webpBytes } from '../helpers/imageFixtures.ts'

/**
 * Integration coverage for the stage 1 upload flow.
 *
 * Unlike the component and page tests, nothing here is mocked: the real
 * {@link App} is wired to the real `useBatchState` hook and the
 * real `DocumentService`, so the checks exercise the whole path from the file
 * input through header sniffing, decoding and validation to the rendered
 * summary. Only the browser image decoder is replaced, because jsdom does not
 * implement `createImageBitmap`; the replacement returns fixed dimensions and
 * keeps the production decode branch intact.
 */

/** Replace the browser image decoder with a deterministic stub. */
function stubDecoder(width = 800, height = 600): ReturnType<typeof vi.fn> {
  const bitmap = { width, height, close: vi.fn() }
  const createImageBitmap = vi.fn(() => Promise.resolve(bitmap))
  vi.stubGlobal('createImageBitmap', createImageBitmap)
  return createImageBitmap
}

beforeEach(() => {
  stubDecoder()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** The visually hidden file input of the upload control. */
function getFileInput(): HTMLInputElement {
  return screen.getByLabelText<HTMLInputElement>('Выбрать изображения')
}

/** Select the given files through the hidden file input. */
function selectFiles(files: readonly File[]): void {
  fireEvent.change(getFileInput(), { target: { files } })
}

/** A valid JPEG, PNG and WebP fixture of different formats. */
function mixedBatch(): readonly [File, File, File] {
  return [
    imageFile('jpeg-scan.jpg', 'image/jpeg', jpegBytes(10, 20)),
    imageFile('png-scan.png', 'image/png', pngBytes(30, 40)),
    imageFile('webp-scan.webp', 'image/webp', webpBytes(50, 60)),
  ]
}

describe('BatchProcessingPage integration', () => {
  it('turns a JPEG, PNG and WebP selection into three documents', async () => {
    const createImageBitmap = stubDecoder()
    render(<App />)

    const [jpeg, png, webp] = mixedBatch()
    selectFiles([jpeg, png, webp])

    expect(await screen.findByText('jpeg-scan.jpg')).toBeInTheDocument()
    expect(screen.getByText('png-scan.png')).toBeInTheDocument()
    expect(screen.getByText('webp-scan.webp')).toBeInTheDocument()
    expect(screen.getByText('3 документа готовы к обработке, 0 отклонено')).toBeInTheDocument()
    expect(screen.getAllByText('Загружен')).toHaveLength(3)
    expect(document.querySelectorAll('[data-status="uploaded"]')).toHaveLength(3)

    // Every file went through the real decoder once; the sniffed formats are
    // reflected by the accepted documents, not by the declared MIME types.
    expect(createImageBitmap).toHaveBeenCalledTimes(3)
  })

  it('rejects an unsupported file without dropping the valid ones', async () => {
    render(<App />)

    const good = imageFile('good.png', 'image/png', pngBytes(30, 40))
    const anim = imageFile('anim.gif', 'image/gif', GIF_BYTES)
    selectFiles([good, anim])

    expect(await screen.findByText('good.png')).toBeInTheDocument()
    expect(screen.getByText('anim.gif')).toBeInTheDocument()
    expect(screen.getByText('Код ошибки: unsupported_format')).toBeInTheDocument()
    expect(screen.getByText(/Неподдерживаемый формат/)).toBeInTheDocument()
    expect(screen.getByText('1 документ готов к обработке, 1 отклонено')).toBeInTheDocument()
  })

  it('removes a single document and keeps the rest', async () => {
    render(<App />)

    selectFiles([...mixedBatch()])
    await screen.findByText('jpeg-scan.jpg')

    await userEvent.click(screen.getByRole('button', { name: 'Удалить png-scan.png' }))

    expect(screen.queryByText('png-scan.png')).not.toBeInTheDocument()
    expect(screen.getByText('jpeg-scan.jpg')).toBeInTheDocument()
    expect(screen.getByText('webp-scan.webp')).toBeInTheDocument()
    expect(screen.getByText('2 документа готовы к обработке, 0 отклонено')).toBeInTheDocument()
  })

  it('returns to the empty state after every document is removed', async () => {
    render(<App />)

    selectFiles([...mixedBatch()])
    await screen.findByText('jpeg-scan.jpg')

    for (const name of ['jpeg-scan.jpg', 'png-scan.png', 'webp-scan.webp']) {
      await userEvent.click(screen.getByRole('button', { name: `Удалить ${name}` }))
    }

    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.getByText('0 документов готово к обработке, 0 отклонено')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Очистить пачку' })).toBeDisabled()
  })

  it('keeps the originals intact and performs no network or object-URL activity', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const createObjectURL = vi.fn()
    const revokeObjectURL = vi.fn()
    const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURL,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURL,
      configurable: true,
      writable: true,
    })

    try {
      render(<App />)

      const file = imageFile('scan.png', 'image/png', pngBytes(30, 40))
      const sizeBefore = file.size
      const bytesBefore = new Uint8Array(await file.arrayBuffer())

      selectFiles([file])
      const label = await screen.findByText('scan.png')

      // The original bytes and size are unchanged after upload.
      expect(file.size).toBe(sizeBefore)
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytesBefore)

      // The list shows the original size and the decoded dimensions.
      const item = label.closest('li')
      expect(item).not.toBeNull()
      expect(
        within(item as HTMLElement).getByText(`${sizeBefore} Б · 800 × 600`),
      ).toBeInTheDocument()

      expect(fetchSpy).not.toHaveBeenCalled()
      expect(createObjectURL).not.toHaveBeenCalled()
      expect(revokeObjectURL).not.toHaveBeenCalled()
    } finally {
      restoreProperty(URL, 'createObjectURL', originalCreate)
      restoreProperty(URL, 'revokeObjectURL', originalRevoke)
    }
  })

  it('does not restore the batch after a remount', async () => {
    const first = render(<App />)
    selectFiles([...mixedBatch()])
    await screen.findByText('jpeg-scan.jpg')
    first.unmount()

    render(<App />)

    expect(screen.getByText('Файлы ещё не выбраны.')).toBeInTheDocument()
    expect(screen.queryByText('jpeg-scan.jpg')).not.toBeInTheDocument()
  })
})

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
