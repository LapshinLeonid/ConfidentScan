import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  ImageLoadError,
  loadImageSource,
  type LoadImageSourceOptions,
} from '@/application/services/ImageService.ts'
import type { UploadErrorCode } from '@/shared/types/upload.ts'
import {
  decode1x1,
  GIF_BYTES,
  imageFile,
  jpegBytes,
  pngBytes,
  webpBytes,
} from '../../helpers/imageFixtures.ts'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

async function expectLoadFailure(
  promise: Promise<unknown>,
  code: UploadErrorCode,
): Promise<ImageLoadError> {
  await expect(promise).rejects.toBeInstanceOf(ImageLoadError)

  const error = await promise.catch((reason: unknown) => reason)
  expect(error).toBeInstanceOf(ImageLoadError)
  if (!(error instanceof ImageLoadError)) {
    throw new Error(`Expected an ImageLoadError with code ${code}`)
  }

  expect(error.code).toBe(code)
  expect(error.message.length).toBeGreaterThan(0)
  return error
}

describe('loadImageSource', () => {
  it('builds an ImageSource from a JPEG file', async () => {
    const file = imageFile('scan.jpg', 'image/jpeg', jpegBytes(1, 1))

    const image = await loadImageSource(file, { decodeImage: decode1x1 })

    expect(image).toMatchObject({
      name: 'scan.jpg',
      width: 1,
      height: 1,
      mimeType: 'image/jpeg',
    })
    expect(image.id.length).toBeGreaterThan(0)
  })

  it('reports the decoded dimensions and the sniffed MIME type', async () => {
    const file = imageFile('scan.webp', 'image/webp', webpBytes(320, 200))

    const image = await loadImageSource(file, {
      decodeImage: () => Promise.resolve({ width: 640, height: 480 }),
    })

    expect(image).toMatchObject({ width: 640, height: 480, mimeType: 'image/webp' })
  })

  it('normalizes the MIME type to lowercase', async () => {
    const file = imageFile('SCAN.PNG', 'image/png', pngBytes(2, 3))

    const image = await loadImageSource(file, { decodeImage: decode1x1 })

    expect(image.mimeType).toBe('image/png')
  })

  it('keeps the original bytes in an in-memory snapshot without re-encoding', async () => {
    const bytes = pngBytes(4, 5)
    const file = imageFile('scan.png', 'image/png', bytes)
    const before = new Uint8Array(await file.arrayBuffer())

    const image = await loadImageSource(file, { decodeImage: decode1x1 })

    expect(image.blob).not.toBe(file)
    expect(image.blob.size).toBe(bytes.byteLength)
    expect(image.blob.type).toBe('image/png')
    expect(new Uint8Array(await image.blob.arrayBuffer())).toEqual(before)
  })

  it('stays readable after the selected file reference can no longer be read', async () => {
    const bytes = pngBytes(7, 9)
    const file = imageFile('scan.png', 'image/png', bytes)

    const image = await loadImageSource(file, { decodeImage: decode1x1 })

    // Simulate the Android Chrome picker reference becoming unreadable once the
    // selection session is over: every later read of the original file fails.
    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(
      new DOMException(
        'The requested file could not be read, typically due to permission ' +
          'problems that have occured after a reference to a file was acquired.',
        'NotReadableError',
      ),
    )

    const after = new Uint8Array(await image.blob.arrayBuffer())
    expect(after).toEqual(bytes)
  })

  it('assigns a unique id to every image', async () => {
    const file = imageFile('scan.png', 'image/png', pngBytes(1, 1))

    const first = await loadImageSource(file, { decodeImage: decode1x1 })
    const second = await loadImageSource(file, { decodeImage: decode1x1 })

    expect(first.id).not.toBe(second.id)
  })

  it('rejects an unsupported format', async () => {
    await expectLoadFailure(
      loadImageSource(imageFile('anim.gif', 'image/gif', GIF_BYTES), { decodeImage: decode1x1 }),
      'unsupported_format',
    )
  })

  it('rejects an empty file', async () => {
    await expectLoadFailure(
      loadImageSource(imageFile('empty.png', 'image/png', new Uint8Array(0)), {
        decodeImage: decode1x1,
      }),
      'empty_file',
    )
  })

  it('rejects a file over the size limit', async () => {
    const options: LoadImageSourceOptions = { maxFileSizeBytes: 1, decodeImage: decode1x1 }

    await expectLoadFailure(
      loadImageSource(imageFile('scan.png', 'image/png', pngBytes(1, 1)), options),
      'file_too_large',
    )
  })

  it('rejects a file the decoder cannot read', async () => {
    const decodeImage = (): Promise<never> => Promise.reject(new Error('broken'))

    await expectLoadFailure(
      loadImageSource(imageFile('scan.png', 'image/png', pngBytes(1, 1)), { decodeImage }),
      'decode_failed',
    )
  })

  it('does not perform network requests or create object URLs', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const createObjectURL = vi.spyOn(URL, 'createObjectURL')

    await loadImageSource(imageFile('scan.png', 'image/png', pngBytes(1, 1)), {
      decodeImage: decode1x1,
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
  })
})
