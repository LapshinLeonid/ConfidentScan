import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  preprocessImageForOCR,
  type PreprocessingProfile,
  type PreprocessingRasterView,
} from '../src/index.ts'
import { installCanvasEnvironment, type FakeCanvasEnvironment } from './canvasEnvironment.ts'

let environment: FakeCanvasEnvironment | undefined

afterEach(() => {
  environment?.restore()
  environment = undefined
})

const ORIGINAL = new Blob(['original'], { type: 'image/png' })

describe('preprocessImageForOCR', () => {
  it('returns the original bytes untouched when preprocessing is disabled', async () => {
    const result = await preprocessImageForOCR(ORIGINAL, { enabled: false })

    expect(result.blob).toBe(ORIGINAL)
    expect(result.preprocessed).toBe(false)
    expect(result.scale).toBe(1)
    expect(result.sourceRaster).toBeUndefined()
  })

  it('keeps the source and output size when no upscale is requested', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })

    const result = await preprocessImageForOCR(ORIGINAL, {
      deskew: false,
      scale: 1,
      binarization: 'none',
    })

    expect(result.preprocessed).toBe(true)
    expect(result.scale).toBe(1)
    expect(result.sourceRaster).toEqual({ width: 8, height: 6 })
    expect(result.outputRaster).toEqual({ width: 8, height: 6 })
    // With the geometry step disabled the analysis runs on the final raster.
    expect(result.analysisRaster).toEqual({ width: 8, height: 6 })
  })

  it('scales the output raster and reports the upscale factor', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })

    const result = await preprocessImageForOCR(ORIGINAL, {
      deskew: false,
      scale: 2,
      binarization: 'none',
    })

    expect(result.scale).toBe(2)
    expect(result.sourceRaster).toEqual({ width: 8, height: 6 })
    expect(result.outputRaster).toEqual({ width: 16, height: 12 })
  })

  it('runs the canonical geometry stage at the source resolution', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })

    const result = await preprocessImageForOCR(ORIGINAL, {
      deskew: true,
      scale: 2,
      binarization: 'none',
    })

    // The geometry is estimated in the decoded source pixel space, so the
    // analysis raster equals the source raster even when the output is scaled.
    expect(result.analysisRaster).toEqual({ width: 8, height: 6 })
    expect(result.outputRaster).toEqual({ width: 16, height: 12 })
    expect(result.deskew).toBeDefined()
  })

  it('degrades to the original bytes when the image cannot be decoded', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })
    Reflect.deleteProperty(globalThis, 'createImageBitmap')

    const result = await preprocessImageForOCR(ORIGINAL, { deskew: false })

    expect(result.blob).toBe(ORIGINAL)
    expect(result.preprocessed).toBe(false)
  })

  it('runs the configured profile on the canonical raster and returns its observation', async () => {
    environment = installCanvasEnvironment({
      sourceWidth: 8,
      sourceHeight: 6,
      pixels: [1, 2, 3, 255],
    })
    const observed: PreprocessingRasterView[] = []
    const profile: PreprocessingProfile<{ width: number; height: number }> = {
      id: 'test.profile',
      observe: (raster) => {
        observed.push(raster)
        return { width: raster.width, height: raster.height }
      },
    }

    const result = await preprocessImageForOCR(
      ORIGINAL,
      { deskew: true, scale: 2, binarization: 'none' },
      profile,
    )

    // The profile observes the canonical raster in the decoded source pixel
    // space, not the engine-scaled output raster.
    expect(result.observation).toEqual({ width: 8, height: 6 })
    expect(observed).toHaveLength(1)
    expect(observed[0]?.width).toBe(8)
    expect(observed[0]?.height).toBe(6)
  })

  it('produces no observation in the neutral mode', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })

    const result = await preprocessImageForOCR(ORIGINAL, {
      deskew: true,
      scale: 2,
      binarization: 'none',
    })

    expect(result.preprocessed).toBe(true)
    expect(result.observation).toBeUndefined()
  })

  it('does not run the profile when preprocessing is disabled', async () => {
    const observe = vi.fn(() => ({ ran: true }))
    const profile: PreprocessingProfile<{ ran: boolean }> = { id: 'test.profile', observe }

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: false }, profile)

    expect(observe).not.toHaveBeenCalled()
    expect(result.blob).toBe(ORIGINAL)
    expect(result.preprocessed).toBe(false)
    expect(result.observation).toBeUndefined()
  })

  it('does not run the profile when the geometry stage is disabled', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })
    const observe = vi.fn(() => ({ ran: true }))
    const profile: PreprocessingProfile<{ ran: boolean }> = { id: 'test.profile', observe }

    const result = await preprocessImageForOCR(
      ORIGINAL,
      { deskew: false, binarization: 'none' },
      profile,
    )

    // The profile only observes the canonical (geometry) raster.
    expect(observe).not.toHaveBeenCalled()
    expect(result.preprocessed).toBe(true)
    expect(result.observation).toBeUndefined()
  })

  it('degrades to the original bytes when the profile throws', async () => {
    environment = installCanvasEnvironment({ sourceWidth: 8, sourceHeight: 6 })
    const profile: PreprocessingProfile<never> = {
      id: 'test.profile',
      observe: () => {
        throw new Error('profile failure')
      },
    }

    const result = await preprocessImageForOCR(
      ORIGINAL,
      { deskew: true, binarization: 'none' },
      profile,
    )

    // A faulty profile must not break recognition: the best-effort pipeline
    // falls back to the original image.
    expect(result.blob).toBe(ORIGINAL)
    expect(result.preprocessed).toBe(false)
  })
})
