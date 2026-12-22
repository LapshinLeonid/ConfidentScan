import { describe, expect, it } from 'vitest'

import {
  type OCRDocument,
  OCR_WORKER_REQUEST_TYPES,
  OCR_WORKER_RESPONSE_TYPES,
  getOCRWorkerImageTransferables,
  getOCRWorkerRequestTransferables,
  isOCRWorkerImage,
  isOCRWorkerRequest,
  isOCRWorkerResponse,
  type OCRWorkerBufferImage,
  type OCRWorkerRequest,
} from '@confidentscan/ocr-core'

const DOCUMENT: OCRDocument = {
  imageWidth: 10,
  imageHeight: 20,
  text: 'Иванов',
  blocks: [],
}

/** Build a bitmap image payload with a structurally valid bitmap. */
function bitmapImage(): { kind: 'bitmap'; bitmap: ImageBitmap } {
  return { kind: 'bitmap', bitmap: {} as ImageBitmap }
}

/** Build a buffer image payload backed by a real `ArrayBuffer`. */
function bufferImage(): OCRWorkerBufferImage {
  return {
    kind: 'buffer',
    id: 'img-1',
    name: 'scan.png',
    mimeType: 'image/png',
    width: 800,
    height: 1200,
    buffer: new ArrayBuffer(8),
  }
}

describe('OCR worker protocol constants', () => {
  it('declares the request and response types', () => {
    expect(OCR_WORKER_REQUEST_TYPES).toEqual(['init', 'recognize', 'terminate'])
    expect(OCR_WORKER_RESPONSE_TYPES).toEqual(['ready', 'result', 'progress', 'error'])
  })
})

describe('isOCRWorkerImage', () => {
  it('accepts a bitmap payload', () => {
    expect(isOCRWorkerImage(bitmapImage())).toBe(true)
  })

  it('accepts a buffer payload', () => {
    expect(isOCRWorkerImage(bufferImage())).toBe(true)
  })

  it('rejects malformed payloads', () => {
    expect(isOCRWorkerImage(null)).toBe(false)
    expect(isOCRWorkerImage('bitmap')).toBe(false)
    expect(isOCRWorkerImage({ kind: 'bitmap', bitmap: null })).toBe(false)
    expect(isOCRWorkerImage({ kind: 'unknown' })).toBe(false)
    expect(isOCRWorkerImage({ ...bufferImage(), buffer: 'bytes' })).toBe(false)
    expect(isOCRWorkerImage({ ...bufferImage(), width: 0 })).toBe(false)
    expect(isOCRWorkerImage({ ...bufferImage(), height: Number.NaN })).toBe(false)
  })
})

describe('isOCRWorkerRequest', () => {
  it('accepts init and terminate requests', () => {
    expect(isOCRWorkerRequest({ type: 'init' })).toBe(true)
    expect(isOCRWorkerRequest({ type: 'terminate' })).toBe(true)
  })

  it('accepts an init request with an engine identifier', () => {
    expect(isOCRWorkerRequest({ type: 'init', engineId: 'tesseract' })).toBe(true)
  })

  it('rejects an init request with a non-string engine identifier', () => {
    expect(isOCRWorkerRequest({ type: 'init', engineId: 1 })).toBe(false)
    expect(isOCRWorkerRequest({ type: 'init', engineId: null })).toBe(false)
  })

  it('accepts a recognize request with an image', () => {
    expect(isOCRWorkerRequest({ type: 'recognize', id: 'run-1', image: bitmapImage() })).toBe(true)
  })

  it('accepts a recognize request with a boolean preprocessing mode', () => {
    expect(
      isOCRWorkerRequest({
        type: 'recognize',
        id: 'run-1',
        image: bitmapImage(),
        preprocessingEnabled: false,
      }),
    ).toBe(true)
    expect(
      isOCRWorkerRequest({
        type: 'recognize',
        id: 'run-1',
        image: bitmapImage(),
        preprocessingEnabled: true,
      }),
    ).toBe(true)
  })

  it('rejects a recognize request with a non-boolean preprocessing mode', () => {
    expect(
      isOCRWorkerRequest({
        type: 'recognize',
        id: 'run-1',
        image: bitmapImage(),
        preprocessingEnabled: 'yes',
      }),
    ).toBe(false)
    expect(
      isOCRWorkerRequest({
        type: 'recognize',
        id: 'run-1',
        image: bitmapImage(),
        preprocessingEnabled: 1,
      }),
    ).toBe(false)
  })

  it('rejects a recognize request without an id or a valid image', () => {
    expect(isOCRWorkerRequest({ type: 'recognize', image: bitmapImage() })).toBe(false)
    expect(isOCRWorkerRequest({ type: 'recognize', id: 'run-1', image: {} })).toBe(false)
  })

  it('rejects unknown and non-object requests', () => {
    expect(isOCRWorkerRequest({ type: 'unknown' })).toBe(false)
    expect(isOCRWorkerRequest(null)).toBe(false)
    expect(isOCRWorkerRequest('init')).toBe(false)
  })
})

describe('isOCRWorkerResponse', () => {
  it('accepts every response variant', () => {
    expect(isOCRWorkerResponse({ type: 'ready' })).toBe(true)
    expect(isOCRWorkerResponse({ type: 'result', id: 'run-1', document: DOCUMENT })).toBe(true)
    expect(
      isOCRWorkerResponse({
        type: 'progress',
        id: null,
        progress: { status: 'initializing', progress: 0.5 },
      }),
    ).toBe(true)
    expect(
      isOCRWorkerResponse({
        type: 'error',
        id: 'run-1',
        error: { code: 'recognition_failed', message: 'boom' },
      }),
    ).toBe(true)
  })

  it('rejects malformed responses', () => {
    expect(isOCRWorkerResponse({ type: 'result', id: 'run-1', document: null })).toBe(false)
    expect(isOCRWorkerResponse({ type: 'progress', id: null, progress: {} })).toBe(false)
    expect(isOCRWorkerResponse({ type: 'error', id: null, error: {} })).toBe(false)
    expect(isOCRWorkerResponse({ type: 'unknown' })).toBe(false)
    expect(isOCRWorkerResponse(null)).toBe(false)
  })
})

describe('transferable helpers', () => {
  it('returns the bitmap for a bitmap image', () => {
    const image = bitmapImage()
    expect(getOCRWorkerImageTransferables(image)).toEqual([image.bitmap])
  })

  it('returns the buffer for a buffer image', () => {
    const image = bufferImage()
    expect(getOCRWorkerImageTransferables(image)).toEqual([image.buffer])
  })

  it('returns the image transferables for a recognize request', () => {
    const image = bufferImage()
    expect(getOCRWorkerRequestTransferables({ type: 'recognize', id: 'run-1', image })).toEqual([
      image.buffer,
    ])
  })

  it('returns no transferables for init and terminate requests', () => {
    expect(getOCRWorkerRequestTransferables({ type: 'init' })).toEqual([])
    expect(getOCRWorkerRequestTransferables({ type: 'terminate' })).toEqual([])
  })
})

describe('OCR worker message serializability', () => {
  it('carries only structured-cloneable data, never a function', () => {
    const request: OCRWorkerRequest = { type: 'recognize', id: 'run-1', image: bufferImage() }

    // The worker receives the message through `postMessage`, so it must survive
    // a structured clone: a callback such as `onProgress` could never be sent.
    expect(() => structuredClone(request)).not.toThrow()
    const cloned = structuredClone(request)
    const values = Object.values(cloned as unknown as Record<string, unknown>)
    expect(values.some((value) => typeof value === 'function')).toBe(false)
  })
})
