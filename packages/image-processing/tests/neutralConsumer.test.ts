import { afterEach, describe, expect, it } from 'vitest'

import {
  buildOCRPreprocessingDiagnostics,
  createCanvasRaster,
  preprocessImageForOCR,
  type RasterSource,
} from '../src/index.ts'
import { installCanvasEnvironment, type FakeCanvasEnvironment } from './canvasEnvironment.ts'

/**
 * A neutral consumer scenario without a dedicated OCR Reader.
 *
 * Simulates an application-independent consumer (for example a future OCR
 * Reader) that only uses the package's public API: it rasterizes a page,
 * preprocesses it without any subject-specific profile and describes the run
 * with the neutral diagnostics contract. It must work without importing the
 * application or attaching any medical observation.
 */

let environment: FakeCanvasEnvironment | undefined

afterEach(() => {
  environment?.restore()
  environment = undefined
})

const source = (): RasterSource => ({
  blob: new Blob(['bytes'], { type: 'image/png' }),
  width: 8,
  height: 6,
})

describe('neutral image-processing consumer', () => {
  it('rasterizes, preprocesses and describes a page through the public API', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })

    const raster = createCanvasRaster()
    const pixels = await raster.page(source(), 4, 3)
    expect(pixels).toBeInstanceOf(Uint8ClampedArray)
    raster.dispose?.()

    const image = new Blob(['page'], { type: 'image/png' })
    const preprocessed = await preprocessImageForOCR(image, {
      enabled: true,
      deskew: false,
      scale: 2,
      binarization: 'none',
    })

    expect(preprocessed.preprocessed).toBe(true)
    expect(preprocessed.scale).toBe(2)
    // No profile was configured, so the neutral run produces no observation.
    expect(preprocessed.observation).toBeUndefined()

    const diagnostics = buildOCRPreprocessingDiagnostics(preprocessed, {
      enabled: true,
      deskew: false,
      scale: 2,
    })

    expect(diagnostics.applied).toBe(true)
    expect(diagnostics.scale).toBe(2)
    expect(diagnostics.steps).toEqual(['upscale x2', 'grayscale'])
    expect(diagnostics).not.toHaveProperty('bottomInterfaceBand')
  })

  it('degrades to the original bytes without a canvas implementation', async () => {
    environment = installCanvasEnvironment({ available: false })

    const image = new Blob(['page'], { type: 'image/png' })
    const preprocessed = await preprocessImageForOCR(image, { enabled: true })

    expect(preprocessed.preprocessed).toBe(false)
    expect(preprocessed.blob).toBe(image)

    const diagnostics = buildOCRPreprocessingDiagnostics(preprocessed, { enabled: true })
    expect(diagnostics.applied).toBe(false)
    expect(diagnostics.steps).toEqual(['preprocessing unavailable; original image used'])
  })
})
