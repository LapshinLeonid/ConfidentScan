import { describe, expect, it, vi } from 'vitest'

/**
 * The diagnostic entry point must apply the medical raster profile the ordinary
 * worker configures. The engine is replaced by a capturing stub.
 */
const captured = vi.hoisted(() => ({ options: [] as unknown[] }))

vi.mock('@/infrastructure/ocr/PaddleOcrEngine.ts', () => ({
  PaddleOcrEngine: class {
    constructor(options?: unknown) {
      captured.options.push(options)
    }

    initialize(): Promise<void> {
      return Promise.resolve()
    }

    recognize(): Promise<unknown> {
      return Promise.resolve({ imageWidth: 0, imageHeight: 0, text: '', blocks: [] })
    }

    terminate(): Promise<void> {
      return Promise.resolve()
    }
  },
  PaddleOcrEngineError: class PaddleOcrEngineError extends Error {
    readonly code = 'recognition_failed'
  },
}))

import { MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'

import {
  DETECTOR_PROBE_DETECTOR_INPUT_SIZE_OPTIONS,
  runProbe,
} from '../helpers/appBrowserModules.ts'

describe('detector probe medical preprocessing profile', () => {
  it('configures the medical profile at the diagnostic entry point', async () => {
    captured.options.length = 0

    await runProbe([
      {
        id: 'doc-1',
        name: 'a.png',
        mimeType: 'image/png',
        width: 100,
        height: 50,
        blob: new Blob([]),
      },
    ])

    expect(captured.options).toHaveLength(1)
    const options = captured.options[0] as {
      detectorInputSizeOptions?: unknown
      preprocessingProfile?: { id?: string; observe?: unknown }
      additionalRecognition?: { apply?: unknown }
      applicationVersion?: unknown
      applicationCommit?: unknown
      pipelineDiagnostics?: unknown
    }

    expect(options.preprocessingProfile?.id).toBe(MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID)
    expect(typeof options.preprocessingProfile?.observe).toBe('function')

    expect(options.detectorInputSizeOptions).toEqual(DETECTOR_PROBE_DETECTOR_INPUT_SIZE_OPTIONS)
    expect(options.additionalRecognition?.apply).toBeTypeOf('function')
    expect(options.pipelineDiagnostics).toBeTypeOf('function')
    expect(options.applicationVersion).toBeDefined()
    expect(options.applicationCommit).toBeDefined()
  })
})
