import { describe, expect, it } from 'vitest'

import {
  PADDLE_OCR_DETECTOR_NORMALIZE,
  PADDLE_OCR_RECOGNIZER_NORMALIZE,
  computeDetectorInputSize,
  computeRecognizerBatchWidth,
  computeRecognizerInputSize,
  normalizeRgbaToNCHW,
  padNormalizedNCHWToWidth,
} from '@confidentscan/ocr-core'
import { MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS } from '@/infrastructure/workers/ocrEngineFactories.ts'

describe('computeDetectorInputSize', () => {
  it('caps the longest side and rounds both dimensions up to a multiple of 32', () => {
    const size = computeDetectorInputSize(1000, 500)

    expect(size.width).toBe(960)
    expect(size.height).toBe(480)
    expect(size.width % 32).toBe(0)
    expect(size.height % 32).toBe(0)
    expect(size.scaleX).toBeCloseTo(0.96)
    expect(size.scaleY).toBeCloseTo(0.96)
  })

  it('rounds small images up to the stride multiple', () => {
    const size = computeDetectorInputSize(100, 50)

    expect(size.width).toBe(128)
    expect(size.height).toBe(64)
  })

  it('keeps the current behaviour when the upscale factor is 1', () => {
    const withoutFactor = computeDetectorInputSize(1231, 1280, { limitSideLength: 1600 })
    const withFactor = computeDetectorInputSize(1231, 1280, {
      upscaleFactor: 1,
      limitSideLength: 1600,
    })

    expect(withFactor).toEqual(withoutFactor)
    expect(withFactor.width).toBe(1248)
    expect(withFactor.height).toBe(1280)
  })

  it('upscales the raster by the factor while capping the longest side', () => {
    const size = computeDetectorInputSize(1231, 1280, {
      upscaleFactor: 1.5,
      limitSideLength: 1920,
    })

    expect(size.width).toBe(1856)
    expect(size.height).toBe(1920)
    expect(size.width % 32).toBe(0)
    expect(size.height % 32).toBe(0)
    expect(size.scaleX).toBeCloseTo(1856 / 1231)
    expect(size.scaleY).toBeCloseTo(1.5)
  })

  it('still downscales oversized pages when a factor is set', () => {
    const size = computeDetectorInputSize(1231, 1280, {
      upscaleFactor: 1.5,
      limitSideLength: 1600,
    })

    expect(size.width).toBe(1568)
    expect(size.height).toBe(1600)
  })

  it('clamps the factor so the longest side never exceeds the limit', () => {
    const size = computeDetectorInputSize(720, 1280, {
      upscaleFactor: 1.5,
      limitSideLength: 1920,
    })

    expect(size.width).toBe(1088)
    expect(size.height).toBe(1920)
  })

  it('rejects non-positive dimensions', () => {
    expect(() => computeDetectorInputSize(0, 10)).toThrow(RangeError)
  })

  it('rejects non-positive options', () => {
    expect(() => computeDetectorInputSize(10, 10, { limitSideLength: 0 })).toThrow(RangeError)
  })

  it('rejects a factor below 1 and non-finite options', () => {
    expect(() => computeDetectorInputSize(10, 10, { upscaleFactor: 0.5 })).toThrow(RangeError)
    expect(() => computeDetectorInputSize(10, 10, { upscaleFactor: Number.NaN })).toThrow(
      RangeError,
    )
    expect(() =>
      computeDetectorInputSize(10, 10, { upscaleFactor: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError)
    expect(() => computeDetectorInputSize(10, 10, { limitSideLength: Number.NaN })).toThrow(
      RangeError,
    )
    expect(() =>
      computeDetectorInputSize(10, 10, { sizeMultiple: Number.POSITIVE_INFINITY }),
    ).toThrow(RangeError)
  })
})

describe('Medical Parser detector profile', () => {
  // The shipped profile is a plain set of `DetectorInputSizeOptions`, so the
  // resize it produces is exercised directly with synthetic dimensions rather
  // than through a second, hidden code path.
  it('upscales a sub-cap page by the factor and rounds both sides to the stride', () => {
    const size = computeDetectorInputSize(
      1000,
      500,
      MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
    )

    expect(size.width).toBe(1504)
    expect(size.height).toBe(768)
    expect(size.width % 32).toBe(0)
    expect(size.height % 32).toBe(0)
    expect(size.scaleX).toBeCloseTo(1504 / 1000)
    expect(size.scaleY).toBeCloseTo(768 / 500)
  })

  it('caps the longest side at 1920 instead of the factor on a tall page', () => {
    const size = computeDetectorInputSize(
      1231,
      1280,
      MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
    )

    expect(size.height).toBe(1920)
    expect(size.scaleY).toBeCloseTo(1.5)
    expect(size.scaleX).toBeCloseTo(1856 / 1231)
  })

  it('downscales a page whose native longest side exceeds the cap', () => {
    const size = computeDetectorInputSize(
      3000,
      4000,
      MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
    )

    expect(size.height).toBe(1920)
    expect(size.scaleY).toBeLessThan(1)
    expect(size.width % 32).toBe(0)
    expect(size.height % 32).toBe(0)
  })
})

describe('computeRecognizerInputSize', () => {
  it('scales the crop to the fixed height, keeping the aspect ratio', () => {
    const size = computeRecognizerInputSize(200, 50)

    expect(size.height).toBe(48)
    expect(size.width).toBe(192)
  })

  it('keeps the natural width of a long line instead of squeezing it', () => {
    // imgW = targetHeight * aspect = 48 * (1000 / 50) = 960: the crop is fed at
    // its natural width, not clamped to a fixed 320.
    const size = computeRecognizerInputSize(1000, 50)

    expect(size.width).toBe(960)
    expect(size.height).toBe(48)
  })

  it('keeps the aspect ratio of a short line', () => {
    // imgW = 48 * (20 / 40) = 24.
    const size = computeRecognizerInputSize(20, 40)

    expect(size.width).toBe(24)
    expect(size.height).toBe(48)
  })

  it('grows the width with the aspect ratio without a default cap', () => {
    expect(computeRecognizerInputSize(4000, 10).width).toBe(19200)
    expect(computeRecognizerInputSize(10000, 10).width).toBe(48000)
  })

  it('only clamps the width when an explicit cap is given', () => {
    expect(computeRecognizerInputSize(1000, 50, { maxWidth: 320 }).width).toBe(320)
    expect(computeRecognizerInputSize(1000, 50, { maxWidth: 5000 }).width).toBe(960)
  })

  it('never returns a zero width', () => {
    expect(computeRecognizerInputSize(1, 1000).width).toBeGreaterThanOrEqual(1)
  })

  it('rejects non-positive dimensions', () => {
    expect(() => computeRecognizerInputSize(0, 10)).toThrow(RangeError)
  })

  it('rejects a non-positive width cap when one is set', () => {
    expect(() => computeRecognizerInputSize(100, 10, { maxWidth: 0 })).toThrow(RangeError)
  })
})

describe('computeRecognizerBatchWidth', () => {
  it('returns the width of the widest line in the batch', () => {
    const width = computeRecognizerBatchWidth([
      { width: 100, height: 50 },
      { width: 1000, height: 50 },
      { width: 200, height: 50 },
    ])

    expect(width).toBe(960)
  })

  it('rejects an empty batch', () => {
    expect(() => computeRecognizerBatchWidth([])).toThrow(RangeError)
  })
})

describe('padNormalizedNCHWToWidth', () => {
  it('pads the shorter line on the right with zeros, keeping the data intact', () => {
    // A 2x1 tensor (3 channels) padded to width 4.
    const data = new Float32Array([1, 2, 3, 4, 5, 6])

    const padded = padNormalizedNCHWToWidth(data, 2, 1, 4)

    expect(Array.from(padded)).toEqual([1, 2, 0, 0, 3, 4, 0, 0, 5, 6, 0, 0])
  })

  it('returns a copy unchanged when the target width equals the width', () => {
    const data = new Float32Array([1, 2, 3])

    const padded = padNormalizedNCHWToWidth(data, 1, 1, 1)

    expect(Array.from(padded)).toEqual([1, 2, 3])
    expect(padded).not.toBe(data)
  })

  it('rejects a target width narrower than the tensor', () => {
    expect(() => padNormalizedNCHWToWidth(new Float32Array(6), 2, 1, 1)).toThrow(RangeError)
  })

  it('rejects a tensor whose length does not match its dimensions', () => {
    expect(() => padNormalizedNCHWToWidth(new Float32Array(3), 2, 1, 4)).toThrow(RangeError)
  })
})

describe('normalizeRgbaToNCHW', () => {
  it('writes planar RGB values normalized with the given mean and std', () => {
    const rgba = new Uint8ClampedArray([255, 0, 0, 255])

    const output = normalizeRgbaToNCHW(rgba, 1, 1, { mean: [0, 0, 0], std: [1, 1, 1] })

    expect(Array.from(output)).toEqual([1, 0, 0])
  })

  it('maps white and black to the symmetric [-1, 1] range', () => {
    const rgba = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255])

    const output = normalizeRgbaToNCHW(rgba, 2, 1, PADDLE_OCR_RECOGNIZER_NORMALIZE)

    // First pixel (white) is 1, second pixel (black) is -1, per channel.
    expect(output[0]).toBe(1)
    expect(output[1]).toBe(-1)
    expect(output[2]).toBe(1)
  })

  it('uses the ImageNet normalization of the detector', () => {
    const rgba = new Uint8ClampedArray([128, 128, 128, 255])

    const output = normalizeRgbaToNCHW(rgba, 1, 1, PADDLE_OCR_DETECTOR_NORMALIZE)

    const expected = (128 / 255 - 0.485) / 0.229
    expect(output[0]).toBeCloseTo(expected)
  })

  it('rejects a raster whose length does not match the dimensions', () => {
    expect(() =>
      normalizeRgbaToNCHW(new Uint8ClampedArray(3), 1, 1, PADDLE_OCR_RECOGNIZER_NORMALIZE),
    ).toThrow(RangeError)
  })
})
