import { describe, expect, it, vi } from 'vitest'

import { OCR_ENGINE_REGISTRY } from '@confidentscan/ocr-core'
import { PaddleOcrEngine } from '@confidentscan/ocr-core/paddleocr'
import { TesseractEngine } from '@confidentscan/ocr-core/tesseract'

import {
  createOCREngine,
  ENGINE_FACTORIES,
} from '../../../apps/ocr-reader/src/infrastructure/workers/ocrEngineFactories.ts'

describe('reader OCR engine factories', () => {
  it('has a factory for every registered engine and covers both core engine ids', () => {
    for (const engine of OCR_ENGINE_REGISTRY) {
      expect(ENGINE_FACTORIES[engine.id]).toBeTypeOf('function')
    }
    expect(Object.keys(ENGINE_FACTORIES).sort()).toEqual(['paddleocr', 'tesseract'])
  })

  it('builds the neutral Tesseract engine for its registered identifier', async () => {
    await expect(createOCREngine('tesseract')).resolves.toBeInstanceOf(TesseractEngine)
  })

  it('builds the neutral PaddleOCR engine for its registered identifier', async () => {
    await expect(createOCREngine('paddleocr')).resolves.toBeInstanceOf(PaddleOcrEngine)
  })

  it('rejects an unknown engine identifier', async () => {
    await expect(createOCREngine('missing')).rejects.toThrowError('Unknown OCR engine: missing')
  })

  it('constructs the Tesseract engine without any medical configuration', async () => {
    const constructed: unknown[] = []
    vi.resetModules()
    vi.doMock('@confidentscan/ocr-core/tesseract', () => ({
      TesseractEngine: class {
        constructor(options?: unknown) {
          constructed.push(options)
        }
      },
    }))
    try {
      const { createOCREngine: createIsolated } =
        await import('../../../apps/ocr-reader/src/infrastructure/workers/ocrEngineFactories.ts')
      await createIsolated('tesseract')
    } finally {
      vi.doUnmock('@confidentscan/ocr-core/tesseract')
      vi.resetModules()
    }

    // No options at all: the neutral engine keeps its own defaults, so no
    // medical profile, detector sizing or retry strategy leaks in.
    expect(constructed).toEqual([undefined])
  })

  it('constructs the PaddleOCR engine without any medical configuration', async () => {
    const constructed: unknown[] = []
    vi.resetModules()
    vi.doMock('@confidentscan/ocr-core/paddleocr', () => ({
      PaddleOcrEngine: class {
        constructor(options?: unknown) {
          constructed.push(options)
        }
      },
    }))
    try {
      const { createOCREngine: createIsolated } =
        await import('../../../apps/ocr-reader/src/infrastructure/workers/ocrEngineFactories.ts')
      await createIsolated('paddleocr')
    } finally {
      vi.doUnmock('@confidentscan/ocr-core/paddleocr')
      vi.resetModules()
    }

    expect(constructed).toEqual([undefined])
  })

  it('loads only the selected engine module lazily', async () => {
    const loaded: string[] = []
    vi.resetModules()
    vi.doMock('@confidentscan/ocr-core/tesseract', () => {
      loaded.push('tesseract')
      return { TesseractEngine: class {} }
    })
    vi.doMock('@confidentscan/ocr-core/paddleocr', () => {
      loaded.push('paddleocr')
      return { PaddleOcrEngine: class {} }
    })
    try {
      const { createOCREngine: createIsolated } =
        await import('../../../apps/ocr-reader/src/infrastructure/workers/ocrEngineFactories.ts')
      // Importing the factory module must not load any heavy engine.
      expect(loaded).toEqual([])

      await createIsolated('tesseract')
      // Selecting Tesseract must not pull the PaddleOCR/ONNX module.
      expect(loaded).toEqual(['tesseract'])
    } finally {
      vi.doUnmock('@confidentscan/ocr-core/tesseract')
      vi.doUnmock('@confidentscan/ocr-core/paddleocr')
      vi.resetModules()
    }
  })
})
