import { afterEach, describe, expect, it, vi } from 'vitest'

import { createDocuments } from '@/application/services/DocumentService.ts'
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

function codesOf(rejected: readonly { errorCode: UploadErrorCode }[]): UploadErrorCode[] {
  return rejected.map((entry) => entry.errorCode)
}

describe('createDocuments', () => {
  it('accepts a JPEG, PNG and WebP batch in the original order', async () => {
    const jpeg = imageFile('a.jpg', 'image/jpeg', jpegBytes(10, 20))
    const png = imageFile('b.png', 'image/png', pngBytes(30, 40))
    const webp = imageFile('c.webp', 'image/webp', webpBytes(50, 60))

    const result = await createDocuments([jpeg, png, webp], { decodeImage: decode1x1 })

    expect(result.documents).toHaveLength(3)
    expect(result.rejected).toHaveLength(0)
    expect(result.documents.map((document) => document.image.blob)).toEqual([jpeg, png, webp])
    expect(result.documents.map((document) => document.image.mimeType)).toEqual([
      'image/jpeg',
      'image/png',
      'image/webp',
    ])
    for (const document of result.documents) {
      expect(document.status).toBe('uploaded')
    }
  })

  it('assigns unique ids to every document and image', async () => {
    const files = [
      imageFile('a.png', 'image/png', pngBytes(1, 1)),
      imageFile('b.png', 'image/png', pngBytes(1, 1)),
    ]

    const result = await createDocuments(files, { decodeImage: decode1x1 })

    const ids = result.documents.flatMap((document) => [document.id, document.image.id])
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('keeps the original width and height from the decoder', async () => {
    const result = await createDocuments([imageFile('a.png', 'image/png', pngBytes(1, 1))], {
      decodeImage: () => Promise.resolve({ width: 123, height: 456 }),
    })

    expect(result.documents[0]?.image).toMatchObject({ width: 123, height: 456 })
  })

  it('accepts a single valid file', async () => {
    const result = await createDocuments([imageFile('a.png', 'image/png', pngBytes(1, 1))], {
      decodeImage: decode1x1,
    })

    expect(result.documents).toHaveLength(1)
    expect(result.rejected).toHaveLength(0)
  })

  it('returns an empty result for an empty input', async () => {
    const result = await createDocuments([])

    expect(result.documents).toEqual([])
    expect(result.rejected).toEqual([])
  })

  it('does not let one broken file interrupt the rest of the batch', async () => {
    const files = [
      imageFile('good.png', 'image/png', pngBytes(1, 1)),
      imageFile('bad.gif', 'image/gif', GIF_BYTES),
      imageFile('also-good.jpg', 'image/jpeg', jpegBytes(1, 1)),
    ]

    const result = await createDocuments(files, { decodeImage: decode1x1 })

    expect(result.documents.map((document) => document.image.blob)).toEqual([files[0], files[2]])
    expect(result.rejected).toEqual([
      expect.objectContaining({ fileName: 'bad.gif', errorCode: 'unsupported_format' }),
    ])
  })

  it('rejects every file when all files are invalid', async () => {
    const files = [
      imageFile('a.gif', 'image/gif', GIF_BYTES),
      imageFile('b.png', 'image/png', new Uint8Array(0)),
    ]

    const result = await createDocuments(files, { decodeImage: decode1x1 })

    expect(result.documents).toHaveLength(0)
    expect(codesOf(result.rejected)).toEqual(['unsupported_format', 'empty_file'])
  })

  it('maps a decoder exception to decode_failed without aborting the batch', async () => {
    const files = [
      imageFile('a.png', 'image/png', pngBytes(1, 1)),
      imageFile('b.png', 'image/png', pngBytes(1, 1)),
    ]
    let call = 0
    const decodeImage = (): Promise<{ width: number; height: number }> => {
      call += 1
      return call === 1
        ? Promise.reject(new Error('broken'))
        : Promise.resolve({ width: 1, height: 1 })
    }

    const result = await createDocuments(files, { decodeImage })

    expect(result.documents).toHaveLength(1)
    expect(codesOf(result.rejected)).toEqual(['decode_failed'])
  })

  it('maps an unreadable file to unknown_error and continues', async () => {
    const unreadable = imageFile('gone.png', 'image/png', pngBytes(1, 1))
    vi.spyOn(unreadable, 'slice').mockImplementation(() => {
      throw new DOMException('The file could not be read', 'NotFoundError')
    })
    const valid = imageFile('ok.png', 'image/png', pngBytes(1, 1))

    const result = await createDocuments([unreadable, valid], { decodeImage: decode1x1 })

    expect(result.documents.map((document) => document.image.blob)).toEqual([valid])
    expect(codesOf(result.rejected)).toEqual(['unknown_error'])
  })

  it('marks a repeated file as duplicate and creates one document', async () => {
    const file = imageFile('a.png', 'image/png', pngBytes(1, 1))
    const duplicate = imageFile('a.png', 'image/png', pngBytes(1, 1))
    // `new File` sets the same `lastModified` only when built from the same
    // moment; force it so the two files share name + size + lastModified.
    Object.defineProperty(duplicate, 'lastModified', { value: file.lastModified })

    const result = await createDocuments([file, duplicate], { decodeImage: decode1x1 })

    expect(result.documents).toHaveLength(1)
    expect(codesOf(result.rejected)).toEqual(['duplicate_file'])
  })

  it('treats same-named files with different content as different files', async () => {
    const first = imageFile('scan.png', 'image/png', pngBytes(1, 1))
    const second = imageFile('scan.png', 'image/png', pngBytes(2, 2))
    Object.defineProperty(first, 'lastModified', { value: 1 })
    Object.defineProperty(second, 'lastModified', { value: 2 })

    const result = await createDocuments([first, second], { decodeImage: decode1x1 })

    expect(result.documents).toHaveLength(2)
    expect(result.rejected).toHaveLength(0)
  })

  it('accepts exactly maxBatchSize files', async () => {
    const files = Array.from({ length: 3 }, (_, index) =>
      imageFile(`file-${index}.png`, 'image/png', pngBytes(1, 1)),
    )

    const result = await createDocuments(files, { maxBatchSize: 3, decodeImage: decode1x1 })

    expect(result.documents).toHaveLength(3)
    expect(result.rejected).toHaveLength(0)
  })

  it('keeps valid files and rejects the overflow when the limit is exceeded', async () => {
    const files = Array.from({ length: 4 }, (_, index) =>
      imageFile(`file-${index}.png`, 'image/png', pngBytes(1, 1)),
    )

    const result = await createDocuments(files, { maxBatchSize: 3, decodeImage: decode1x1 })

    expect(result.documents.map((document) => document.image.blob)).toEqual(files.slice(0, 3))
    expect(result.rejected).toEqual([
      expect.objectContaining({ fileName: 'file-3.png', errorCode: 'batch_limit_exceeded' }),
    ])
  })

  it('preserves the input order even when decoding finishes out of order', async () => {
    const files = [
      imageFile('slow.png', 'image/png', pngBytes(1, 1)),
      imageFile('fast.png', 'image/png', pngBytes(1, 1)),
    ]
    const delays = [20, 0]
    let call = 0
    const decodeImage = async (): Promise<{ width: number; height: number }> => {
      const delay = delays[call] ?? 0
      call += 1
      await new Promise((resolve) => setTimeout(resolve, delay))
      return { width: 1, height: 1 }
    }

    const result = await createDocuments(files, { decodeImage })

    expect(result.documents.map((document) => document.image.blob)).toEqual(files)
  })

  it('does not perform network requests or write to persistent storage', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const createObjectURL = vi.spyOn(URL, 'createObjectURL')
    const setItem =
      typeof Storage === 'undefined' ? undefined : vi.spyOn(Storage.prototype, 'setItem')

    await createDocuments([imageFile('a.png', 'image/png', pngBytes(1, 1))], {
      decodeImage: decode1x1,
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
    if (setItem) {
      expect(setItem).not.toHaveBeenCalled()
    }
  })
})
