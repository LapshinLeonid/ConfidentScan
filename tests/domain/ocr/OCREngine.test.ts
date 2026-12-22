import { describe, expect, it } from 'vitest'

import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRDocument } from '@/domain/ocr/OCRDocument.ts'
import type { OCREngine } from '@confidentscan/ocr-core'
import type { OCRProgress, OCRProgressCallback } from '@confidentscan/ocr-core'

const DOCUMENT: OCRDocument = {
  imageWidth: 10,
  imageHeight: 20,
  text: 'hello',
  blocks: [],
}

const IMAGE_SOURCE: ImageSource = {
  id: 'img-1',
  name: 'scan.png',
  blob: new Blob(['x'], { type: 'image/png' }),
  width: 10,
  height: 20,
  mimeType: 'image/png',
}

interface MockEngineCalls {
  readonly initialized: boolean
  readonly terminated: boolean
}

/**
 * Build a mock that must satisfy the `OCREngine` contract.
 *
 * Declaring the value as `OCREngine` makes the object literal type-checked
 * against the interface, so an accidental signature change fails to compile.
 */
function createMockEngine(): { readonly engine: OCREngine; readonly calls: MockEngineCalls } {
  const calls = { initialized: false, terminated: false }

  const engine: OCREngine = {
    initialize: (onProgress?: OCRProgressCallback) => {
      onProgress?.({ status: 'initializing', progress: 1 })
      calls.initialized = true
      return Promise.resolve()
    },
    recognize: (image, onProgress?: OCRProgressCallback) => {
      expect(image).toBeDefined()
      onProgress?.({ status: 'recognizing', progress: 1 })
      return Promise.resolve(DOCUMENT)
    },
    terminate: () => {
      calls.terminated = true
      return Promise.resolve()
    },
  }

  return { engine, calls }
}

describe('OCREngine', () => {
  it('is satisfied by an object implementing the documented lifecycle', async () => {
    const { engine, calls } = createMockEngine()

    await expect(engine.initialize()).resolves.toBeUndefined()
    await expect(engine.recognize(IMAGE_SOURCE)).resolves.toEqual(DOCUMENT)
    await expect(engine.terminate()).resolves.toBeUndefined()

    expect(calls).toEqual({ initialized: true, terminated: true })
  })

  it('accepts an ImageSource as the recognize input', async () => {
    const { engine } = createMockEngine()

    await expect(engine.recognize(IMAGE_SOURCE)).resolves.toEqual(DOCUMENT)
  })

  it('accepts an ImageBitmap as the recognize input', async () => {
    const { engine } = createMockEngine()
    const bitmap = {} as ImageBitmap

    await expect(engine.recognize(bitmap)).resolves.toEqual(DOCUMENT)
  })

  it('reports initialization and recognition progress through the callback', async () => {
    const { engine } = createMockEngine()
    const progress: OCRProgress[] = []

    await engine.initialize((value) => {
      progress.push(value)
    })
    await engine.recognize(IMAGE_SOURCE, (value) => {
      progress.push(value)
    })

    expect(progress).toEqual([
      { status: 'initializing', progress: 1 },
      { status: 'recognizing', progress: 1 },
    ])
  })

  it('allows the optional progress callback to be omitted', async () => {
    const { engine } = createMockEngine()

    await expect(engine.initialize()).resolves.toBeUndefined()
    await expect(engine.recognize(IMAGE_SOURCE)).resolves.toEqual(DOCUMENT)
  })

  it('supports an engine that reports blocks without confidence or coordinates', async () => {
    const engine: OCREngine = {
      initialize: () => Promise.resolve(),
      recognize: () =>
        Promise.resolve({
          imageWidth: 10,
          imageHeight: 20,
          text: 'hello',
          blocks: [{ id: 'block-0', text: 'hello' }],
        }),
      terminate: () => Promise.resolve(),
    }

    const document = await engine.recognize(IMAGE_SOURCE)

    expect(document.blocks).toEqual([{ id: 'block-0', text: 'hello' }])
    expect(document.blocks[0]?.confidence).toBeUndefined()
    expect(document.blocks[0]?.bounds).toBeUndefined()
  })

  it('lets an engine reject initialization with a typed OCR error', async () => {
    const engine: OCREngine = {
      initialize: () =>
        Promise.reject(Object.assign(new Error('boom'), { code: 'initialization_failed' })),
      recognize: () => Promise.resolve(DOCUMENT),
      terminate: () => Promise.resolve(),
    }

    await expect(engine.initialize()).rejects.toMatchObject({
      code: 'initialization_failed',
      message: 'boom',
    })
  })
})
