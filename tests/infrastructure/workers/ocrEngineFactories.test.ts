import { describe, expect, it, vi } from 'vitest'

import { OCR_ENGINE_REGISTRY } from '@confidentscan/ocr-core'
import { PaddleOcrEngine } from '@/infrastructure/ocr/PaddleOcrEngine.ts'
import { TesseractEngine } from '@/infrastructure/ocr/TesseractEngine.ts'
import { MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'
import {
  createOCREngine,
  ENGINE_FACTORIES,
  MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
} from '@/infrastructure/workers/ocrEngineFactories.ts'
import { APP_COMMIT, APP_VERSION } from '@/shared/config/app.ts'

describe('OCR engine factories', () => {
  it('has a factory for every registered engine', () => {
    for (const engine of OCR_ENGINE_REGISTRY) {
      expect(ENGINE_FACTORIES[engine.id]).toBeTypeOf('function')
    }
  })

  it('builds an engine for a registered identifier', async () => {
    await expect(createOCREngine('tesseract')).resolves.toBeInstanceOf(TesseractEngine)
  })

  it('builds the PaddleOCR engine for its registered identifier', async () => {
    await expect(createOCREngine('paddleocr')).resolves.toBeInstanceOf(PaddleOcrEngine)
  })

  it('pins the Medical Parser detector profile to the validated ×1.5 sizing', () => {
    expect(MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS).toEqual({
      upscaleFactor: 1.5,
      limitSideLength: 1920,
      sizeMultiple: 32,
    })
  })

  it('passes the Medical Parser profiles, medical strategy and provenance to the Paddle engine exactly once', async () => {
    const constructed: unknown[] = []
    vi.resetModules()
    vi.doMock('@/infrastructure/ocr/PaddleOcrEngine.ts', () => ({
      PaddleOcrEngine: class {
        constructor(options?: unknown) {
          constructed.push(options)
        }
      },
    }))
    try {
      const { createOCREngine: createIsolated } =
        await import('@/infrastructure/workers/ocrEngineFactories.ts')
      await createIsolated('paddleocr')
    } finally {
      vi.doUnmock('@/infrastructure/ocr/PaddleOcrEngine.ts')
      vi.resetModules()
    }

    expect(constructed).toHaveLength(1)
    const options = constructed[0] as {
      detectorInputSizeOptions?: unknown
      preprocessingProfile?: { id?: string; observe?: unknown }
      applicationVersion?: unknown
      applicationCommit?: unknown
      additionalRecognition?: { apply?: unknown }
    }
    expect(options.detectorInputSizeOptions).toEqual(
      MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
    )
    // The profile carries behavior (a function), so it is compared by shape
    // instead of by deep equality across the re-imported module instance.
    expect(options.preprocessingProfile?.id).toBe(MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID)
    expect(typeof options.preprocessingProfile?.observe).toBe('function')
    expect(options.applicationVersion).toBe(APP_VERSION)
    expect(options.applicationCommit).toBe(APP_COMMIT)
    expect(options.additionalRecognition?.apply).toBeTypeOf('function')
  })

  it('passes the Medical Parser raster profile to the Tesseract engine', async () => {
    const constructed: unknown[] = []
    vi.resetModules()
    vi.doMock('@/infrastructure/ocr/TesseractEngine.ts', () => ({
      TesseractEngine: class {
        constructor(options?: unknown) {
          constructed.push(options)
        }
      },
    }))
    try {
      const { createOCREngine: createIsolated } =
        await import('@/infrastructure/workers/ocrEngineFactories.ts')
      await createIsolated('tesseract')
    } finally {
      vi.doUnmock('@/infrastructure/ocr/TesseractEngine.ts')
      vi.resetModules()
    }

    const options = constructed[0] as {
      preprocessingProfile?: { id?: string; observe?: unknown }
    }
    expect(options.preprocessingProfile?.id).toBe(MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID)
    expect(typeof options.preprocessingProfile?.observe).toBe('function')
  })

  it('rejects an unknown engine identifier', async () => {
    await expect(createOCREngine('missing')).rejects.toThrowError('Unknown OCR engine: missing')
  })
})
