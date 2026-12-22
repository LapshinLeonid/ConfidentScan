import { afterEach, describe, expect, it, vi } from 'vitest'

import { createReaderTasks } from '../../../apps/ocr-reader/src/application/services/createReaderTasks.ts'
import { MAX_BATCH_SIZE } from '../../../apps/ocr-reader/src/shared/config/upload.ts'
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

function codesOf(rejected: readonly { code: string }[]): string[] {
  return rejected.map((entry) => entry.code)
}

describe('createReaderTasks', () => {
  it('accepts a mixed batch in the original order and rejects the rest', async () => {
    const jpeg = imageFile('a.jpg', 'image/jpeg', jpegBytes(10, 20))
    const gif = imageFile('bad.gif', 'image/gif', GIF_BYTES)
    const png = imageFile('b.png', 'image/png', pngBytes(30, 40))
    const webp = imageFile('c.webp', 'image/webp', webpBytes(50, 60))

    const result = await createReaderTasks([jpeg, gif, png, webp], { decodeImage: decode1x1 })

    expect(result.accepted.map((entry) => entry.name)).toEqual(['a.jpg', 'b.png', 'c.webp'])
    expect(result.accepted.map((entry) => entry.mimeType)).toEqual([
      'image/jpeg',
      'image/png',
      'image/webp',
    ])
    expect(result.rejected).toEqual([{ fileName: 'bad.gif', code: 'unsupported_format' }])
  })

  it('assigns a stable unique id to every accepted image and reuses it in the task', async () => {
    const files = [
      imageFile('a.png', 'image/png', pngBytes(1, 1)),
      imageFile('b.png', 'image/png', pngBytes(1, 1)),
    ]

    const result = await createReaderTasks(files, { decodeImage: decode1x1 })

    const ids = result.accepted.map((entry) => entry.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const entry of result.accepted) {
      expect(entry.task.id).toBe(entry.id)
      expect(entry.task.image.id).toBe(entry.id)
      expect(entry.task.image.blob).toBe(entry.blob)
      expect(entry.task).not.toHaveProperty('ocrDocument')
      expect(entry.task).not.toHaveProperty('ocrError')
    }
  })

  it('keeps one in-memory snapshot per accepted image without re-encoding', async () => {
    const bytes = pngBytes(4, 5)
    const file = imageFile('scan.png', 'image/png', bytes)
    const before = new Uint8Array(await file.arrayBuffer())

    const result = await createReaderTasks([file], {
      decodeImage: () => Promise.resolve({ width: 800, height: 600 }),
    })

    const [entry] = result.accepted
    expect(entry).toBeDefined()
    expect(entry?.blob).not.toBe(file)
    expect(entry?.blob.size).toBe(bytes.byteLength)
    expect(entry?.blob.type).toBe('image/png')
    expect(new Uint8Array(await (entry?.blob as Blob).arrayBuffer())).toEqual(before)
    expect(entry?.width).toBe(800)
    expect(entry?.height).toBe(600)
  })

  it('stays readable after the selected file reference can no longer be read', async () => {
    const bytes = pngBytes(7, 9)
    const file = imageFile('scan.png', 'image/png', bytes)

    const result = await createReaderTasks([file], { decodeImage: decode1x1 })

    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(
      new DOMException('The requested file could not be read', 'NotReadableError'),
    )

    const entry = result.accepted[0]
    expect(entry).toBeDefined()
    expect(new Uint8Array(await (entry?.blob as Blob).arrayBuffer())).toEqual(bytes)
  })

  it('does not let one broken file interrupt the rest of the selection', async () => {
    const files = [
      imageFile('good.png', 'image/png', pngBytes(1, 1)),
      imageFile('empty.png', 'image/png', new Uint8Array(0)),
      imageFile('also-good.jpg', 'image/jpeg', jpegBytes(1, 1)),
    ]

    const result = await createReaderTasks(files, { decodeImage: decode1x1 })

    expect(result.accepted.map((entry) => entry.name)).toEqual(['good.png', 'also-good.jpg'])
    expect(result.rejected).toEqual([{ fileName: 'empty.png', code: 'empty_file' }])
  })

  it('rejects a spoofed MIME type even when the extension is supported', async () => {
    const result = await createReaderTasks([imageFile('fake.png', 'image/png', GIF_BYTES)], {
      decodeImage: decode1x1,
    })

    expect(codesOf(result.rejected)).toEqual(['unsupported_format'])
  })

  it('rejects a file over the size limit', async () => {
    const result = await createReaderTasks([imageFile('big.png', 'image/png', pngBytes(1, 1))], {
      maxFileSizeBytes: 8,
      decodeImage: decode1x1,
    })

    expect(codesOf(result.rejected)).toEqual(['file_too_large'])
  })

  it('rejects an oversized header before decoding', async () => {
    const decodeImage = vi.fn(decode1x1)

    const result = await createReaderTasks(
      [imageFile('bomb.png', 'image/png', pngBytes(100_000, 100_000))],
      { decodeImage },
    )

    expect(codesOf(result.rejected)).toEqual(['image_too_large'])
    expect(decodeImage).not.toHaveBeenCalled()
  })

  it('accepts a file without a declared MIME type or extension', async () => {
    const result = await createReaderTasks([imageFile('scan', '', pngBytes(4, 4))], {
      decodeImage: decode1x1,
    })

    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]?.mimeType).toBe('image/png')
  })

  it('reports a file that can no longer be read as unreadable_file', async () => {
    const unreadable = imageFile('gone.png', 'image/png', pngBytes(1, 1))
    vi.spyOn(unreadable, 'slice').mockImplementation(() => {
      throw new DOMException('The file could not be read', 'NotFoundError')
    })
    const valid = imageFile('ok.png', 'image/png', pngBytes(1, 1))

    const result = await createReaderTasks([unreadable, valid], { decodeImage: decode1x1 })

    expect(result.accepted.map((entry) => entry.name)).toEqual(['ok.png'])
    expect(codesOf(result.rejected)).toEqual(['unreadable_file'])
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

    const result = await createReaderTasks(files, { decodeImage })

    expect(result.accepted.map((entry) => entry.name)).toEqual(['b.png'])
    expect(codesOf(result.rejected)).toEqual(['decode_failed'])
  })

  it('marks a repeated file as duplicate within one selection', async () => {
    const file = imageFile('a.png', 'image/png', pngBytes(1, 1))
    const duplicate = imageFile('a.png', 'image/png', pngBytes(1, 1))
    Object.defineProperty(duplicate, 'lastModified', { value: file.lastModified })

    const result = await createReaderTasks([file, duplicate], { decodeImage: decode1x1 })

    expect(result.accepted).toHaveLength(1)
    expect(codesOf(result.rejected)).toEqual(['duplicate_file'])
  })

  it('detects duplicates against images already accepted by a previous selection', async () => {
    const file = imageFile('a.png', 'image/png', pngBytes(1, 1))
    const first = await createReaderTasks([file], { decodeImage: decode1x1 })

    const repeated = imageFile('a.png', 'image/png', pngBytes(1, 1))
    Object.defineProperty(repeated, 'lastModified', { value: file.lastModified })
    const second = await createReaderTasks([repeated], {
      existing: first.accepted,
      decodeImage: decode1x1,
    })

    expect(second.accepted).toHaveLength(1)
    expect(codesOf(second.rejected)).toEqual(['duplicate_file'])
  })

  it('treats same-named files with different properties as distinct', async () => {
    const first = imageFile('scan.png', 'image/png', pngBytes(1, 1))
    const second = imageFile('scan.png', 'image/png', pngBytes(2, 2))
    Object.defineProperty(first, 'lastModified', { value: 1 })
    Object.defineProperty(second, 'lastModified', { value: 2 })

    const result = await createReaderTasks([first, second], { decodeImage: decode1x1 })

    expect(result.accepted).toHaveLength(2)
    expect(result.rejected).toHaveLength(0)
    expect(result.accepted[0]?.id).not.toBe(result.accepted[1]?.id)
  })

  it('appends a repeated selection after the images already accepted', async () => {
    const first = await createReaderTasks([imageFile('a.png', 'image/png', pngBytes(1, 1))], {
      decodeImage: decode1x1,
    })
    const second = await createReaderTasks([imageFile('b.png', 'image/png', pngBytes(2, 2))], {
      existing: first.accepted,
      decodeImage: decode1x1,
    })

    expect(second.accepted.map((entry) => entry.name)).toEqual(['a.png', 'b.png'])
  })

  it('applies the batch limit to the accumulated batch', async () => {
    const first = await createReaderTasks(
      [
        imageFile('a.png', 'image/png', pngBytes(1, 1)),
        imageFile('b.png', 'image/png', pngBytes(2, 2)),
      ],
      { maxBatchSize: 2, decodeImage: decode1x1 },
    )
    expect(first.accepted).toHaveLength(2)

    const second = await createReaderTasks([imageFile('c.png', 'image/png', pngBytes(3, 3))], {
      existing: first.accepted,
      maxBatchSize: 2,
      decodeImage: decode1x1,
    })

    expect(second.accepted).toHaveLength(2)
    expect(codesOf(second.rejected)).toEqual(['batch_limit_exceeded'])
  })

  it('keeps valid files and rejects the overflow within one selection', async () => {
    const files = Array.from({ length: 4 }, (_, index) =>
      imageFile(`file-${index}.png`, 'image/png', pngBytes(1, 1)),
    )

    const result = await createReaderTasks(files, { maxBatchSize: 3, decodeImage: decode1x1 })

    expect(result.accepted.map((entry) => entry.name)).toEqual([
      'file-0.png',
      'file-1.png',
      'file-2.png',
    ])
    expect(result.rejected).toEqual([{ fileName: 'file-3.png', code: 'batch_limit_exceeded' }])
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

    const result = await createReaderTasks(files, { decodeImage })

    expect(result.accepted.map((entry) => entry.name)).toEqual(['slow.png', 'fast.png'])
  })

  it('returns an empty result for an empty input', async () => {
    const result = await createReaderTasks([])

    expect(result.accepted).toEqual([])
    expect(result.rejected).toEqual([])
  })

  it('uses the default batch limit of 30 files', async () => {
    const files = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, index) =>
      imageFile(`file-${index}.png`, 'image/png', pngBytes(1, 1)),
    )

    const result = await createReaderTasks(files, { decodeImage: decode1x1 })

    expect(result.accepted).toHaveLength(MAX_BATCH_SIZE)
    expect(codesOf(result.rejected)).toEqual(['batch_limit_exceeded'])
  })

  it('does not create a worker, run OCR, use the network or touch persistent storage', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const createObjectURL = vi.spyOn(URL, 'createObjectURL')
    const worker = vi.fn(() => {
      throw new Error('a worker must not be created during upload')
    })
    vi.stubGlobal('Worker', worker)
    const setItem =
      typeof Storage === 'undefined' ? undefined : vi.spyOn(Storage.prototype, 'setItem')

    await createReaderTasks([imageFile('a.png', 'image/png', pngBytes(1, 1))], {
      decodeImage: decode1x1,
    })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(createObjectURL).not.toHaveBeenCalled()
    expect(worker).not.toHaveBeenCalled()
    if (setItem) {
      expect(setItem).not.toHaveBeenCalled()
    }
  })
})
