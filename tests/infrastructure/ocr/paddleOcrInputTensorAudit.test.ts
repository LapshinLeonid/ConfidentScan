import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ImageSource } from '@/domain/image/index.ts'
import {
  PaddleOcrEngine,
  type PaddleOcrPreprocessImage,
  type PaddleOcrRaster,
  type PaddleOcrSession,
  type PaddleOcrTensor,
} from '@/infrastructure/ocr/PaddleOcrEngine.ts'
import { preprocessImageForOCR } from '@confidentscan/image-processing'
import {
  PADDLE_OCR_DETECTOR_NORMALIZE,
  PADDLE_OCR_RECOGNIZER_NORMALIZE,
  computeDetectorInputSize,
  computeRecognizerInputSize,
  normalizeRgbaToNCHW,
  type PaddleOcrNormalizeOptions,
} from '@confidentscan/ocr-core'

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * A tensor exactly as it is handed to `session.run`, together with the dtype
 * declared on the `ort.Tensor` wrapper.
 */
interface CapturedTensor {
  readonly data: Float32Array
  readonly dims: readonly number[]
  readonly type?: string
}

/** The constant RGBA pixel the raster returns for every stage of the audit. */
const PIXEL = { r: 10, g: 20, b: 30, a: 255 } as const

/**
 * Build a session that records every tensor it is asked to run.
 *
 * The detector and recognizer feeds are captured verbatim so a test can pin
 * the exact shape, dtype, layout and value range that reaches ONNX Runtime.
 */
function capturingSession(
  outputName: string,
  output: PaddleOcrTensor,
  captured: CapturedTensor[],
): PaddleOcrSession {
  return {
    inputNames: ['x'],
    outputNames: [outputName],
    run: (feeds) => {
      const tensor = Object.values(feeds)[0] as CapturedTensor
      captured.push(tensor)
      return Promise.resolve({ [outputName]: output })
    },
    release: () => Promise.resolve(),
  }
}

/** Detector session whose probability map is fully covered by text. */
const fullCoverageDetector = (captured: CapturedTensor[]): PaddleOcrSession =>
  capturingSession(
    'sigmoid_0.tmp_0',
    { data: new Float32Array([1, 1, 1, 1]), dims: [1, 1, 2, 2] },
    captured,
  )

/** Recognizer session emitting a single time step over a blank + one character. */
const singleCharacterRecognizer = (captured: CapturedTensor[]): PaddleOcrSession =>
  capturingSession(
    'softmax_0.tmp_0',
    // One class per dictionary character plus the CTC blank, so the class count
    // matches the two-character dictionary the fetch stub returns below.
    { data: new Float32Array([0.05, 0.9, 0.05]), dims: [1, 1, 3] },
    captured,
  )

/** Raster that returns the same colored RGBA pixel for the page and every crop. */
function constantRaster(): PaddleOcrRaster {
  const fill = (width: number, height: number): Uint8ClampedArray => {
    const rgba = new Uint8ClampedArray(width * height * 4)
    for (let index = 0; index < rgba.length; index += 4) {
      rgba[index] = PIXEL.r
      rgba[index + 1] = PIXEL.g
      rgba[index + 2] = PIXEL.b
      rgba[index + 3] = PIXEL.a
    }
    return rgba
  }

  return {
    page: (_image, width, height) => Promise.resolve(fill(width, height)),
    crop: (_image, _box, width, height) => Promise.resolve(fill(width, height)),
  }
}

/** Preprocessing stage that hands the original bytes back untouched. */
const passthroughPreprocess: PaddleOcrPreprocessImage = (blob) =>
  Promise.resolve({ blob, scale: 1, preprocessed: false })

/** Build a same-origin image source of the given intrinsic size. */
function imageSource(width: number, height: number): ImageSource {
  return {
    id: 'img-1',
    name: 'image.png',
    blob: new Blob([new Uint8Array([1])], { type: 'image/png' }),
    width,
    height,
    mimeType: 'image/png',
  }
}

/**
 * Initialize an engine whose detector and recognizer tensors are captured.
 *
 * Args:
 *   detectorFeeds: Receives the detector tensor passed to `run`.
 *   recognizerFeeds: Receives the recognizer tensor passed to `run`.
 *
 * Returns:
 *   An initialized engine wired to the recording sessions.
 */
async function initializedEngine(
  detectorFeeds: CapturedTensor[],
  recognizerFeeds: CapturedTensor[],
): Promise<PaddleOcrEngine> {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
  )
  const sessionFactory = vi.fn((_path: string, role: string) =>
    Promise.resolve(
      role === 'detector'
        ? fullCoverageDetector(detectorFeeds)
        : singleCharacterRecognizer(recognizerFeeds),
    ),
  )
  const engine = new PaddleOcrEngine({
    sessionFactory,
    raster: constantRaster(),
    preprocessImage: passthroughPreprocess,
    wasmBinaryLoader: () => Promise.resolve(new ArrayBuffer(8)),
  })
  await engine.initialize()
  // Initialization probes the recognizer once to validate the dictionary, so
  // drop that warm-up feed before the caller starts recording real runs.
  recognizerFeeds.length = 0
  return engine
}

/**
 * Whether `tensor` is the RGB-order, NCHW-normalized form of `rgba`.
 *
 * This is the reference check the audit relies on: it recomputes the expected
 * tensor from the source raster and compares it value by value, so a raster
 * that reaches the model with swapped channels or a different normalization is
 * reported as a mismatch.
 */
function isRgbNchwNormalized(
  rgba: ArrayLike<number>,
  tensor: ArrayLike<number>,
  width: number,
  height: number,
  options: PaddleOcrNormalizeOptions,
): boolean {
  const expected = normalizeRgbaToNCHW(rgba, width, height, options)
  if (tensor.length !== expected.length) {
    return false
  }
  for (let index = 0; index < expected.length; index += 1) {
    if (Math.abs((tensor[index] ?? 0) - (expected[index] ?? 0)) > 1e-6) {
      return false
    }
  }
  return true
}

/** Reorder an RGBA buffer from RGB into BGR, keeping the alpha channel. */
function swapRedAndBlue(rgba: ArrayLike<number>): Uint8ClampedArray {
  const swapped = new Uint8ClampedArray(rgba.length)
  for (let index = 0; index < rgba.length; index += 4) {
    swapped[index] = rgba[index + 2] ?? 0
    swapped[index + 1] = rgba[index + 1] ?? 0
    swapped[index + 2] = rgba[index] ?? 0
    swapped[index + 3] = rgba[index + 3] ?? 0
  }
  return swapped
}

/** A 2x1 raster with distinct R and B channels, so a swap is observable. */
const COLORED_RASTER = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255])

describe('PaddleOCR input tensor audit: detector', () => {
  it('feeds a float32 [1, 3, H, W] NCHW tensor sized by the detector rules', async () => {
    const detectorFeeds: CapturedTensor[] = []
    const recognizerFeeds: CapturedTensor[] = []
    const engine = await initializedEngine(detectorFeeds, recognizerFeeds)

    await engine.recognize(imageSource(200, 100))

    expect(detectorFeeds).toHaveLength(1)
    const tensor = detectorFeeds[0]
    const size = computeDetectorInputSize(200, 100)

    // Actual tensor parameters observed immediately before `session.run`.
    expect(tensor?.dims).toEqual([1, 3, size.height, size.width])
    expect(tensor?.dims).toEqual([1, 3, 128, 224])
    expect(tensor?.type).toBe('float32')
    expect(tensor?.data).toBeInstanceOf(Float32Array)
    expect(tensor?.data.length).toBe(3 * 128 * 224)

    // The DB detector downsamples by a stride of 32, so both sides are multiples.
    expect(size.width % 32).toBe(0)
    expect(size.height % 32).toBe(0)
  })

  it('normalizes the detector input with the ImageNet mean/std over [0, 1]', async () => {
    const detectorFeeds: CapturedTensor[] = []
    const engine = await initializedEngine(detectorFeeds, [])

    await engine.recognize(imageSource(200, 100))

    const data = detectorFeeds[0]?.data ?? new Float32Array()
    const plane = 128 * 224

    expect(data[0]).toBeCloseTo((PIXEL.r / 255 - 0.485) / 0.229)
    expect(data[plane]).toBeCloseTo((PIXEL.g / 255 - 0.456) / 0.224)
    expect(data[2 * plane]).toBeCloseTo((PIXEL.b / 255 - 0.406) / 0.225)

    // Every value is finite and stays inside the ImageNet range.
    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    let allFinite = true
    for (const value of data) {
      allFinite = allFinite && Number.isFinite(value)
      min = Math.min(min, value)
      max = Math.max(max, value)
    }
    expect(allFinite).toBe(true)
    expect(min).toBeGreaterThanOrEqual(-2.12)
    expect(max).toBeLessThanOrEqual(2.65)
  })

  it('places the red channel first (RGB), the order produced by canvas getImageData', async () => {
    const detectorFeeds: CapturedTensor[] = []
    const engine = await initializedEngine(detectorFeeds, [])

    await engine.recognize(imageSource(200, 100))

    const data = detectorFeeds[0]?.data ?? new Float32Array()
    const plane = 128 * 224
    const redValue =
      (PIXEL.r / 255 - PADDLE_OCR_DETECTOR_NORMALIZE.mean[0]) / PADDLE_OCR_DETECTOR_NORMALIZE.std[0]
    const blueValue =
      (PIXEL.b / 255 - PADDLE_OCR_DETECTOR_NORMALIZE.mean[2]) / PADDLE_OCR_DETECTOR_NORMALIZE.std[2]

    expect(data[0]).toBeCloseTo(redValue)
    expect(data[2 * plane]).toBeCloseTo(blueValue)
    // Channel 0 carries the red sample, not the blue one: the tensor is RGB.
    expect(data[0]).not.toBeCloseTo(blueValue)
  })
})

describe('PaddleOCR input tensor audit: recognizer', () => {
  it('feeds a float32 [1, 3, 48, W] NCHW tensor with the recognizer height', async () => {
    const detectorFeeds: CapturedTensor[] = []
    const recognizerFeeds: CapturedTensor[] = []
    const engine = await initializedEngine(detectorFeeds, recognizerFeeds)

    await engine.recognize(imageSource(200, 100))

    expect(recognizerFeeds).toHaveLength(1)
    const tensor = recognizerFeeds[0]
    const size = computeRecognizerInputSize(200, 100)

    expect(tensor?.dims).toEqual([1, 3, size.height, size.width])
    expect(tensor?.dims).toEqual([1, 3, 48, 96])
    expect(tensor?.type).toBe('float32')
    expect(tensor?.data).toBeInstanceOf(Float32Array)
    expect(tensor?.data.length).toBe(3 * 48 * 96)
  })

  it('normalizes the recognizer input symmetrically into [-1, 1]', async () => {
    const recognizerFeeds: CapturedTensor[] = []
    const engine = await initializedEngine([], recognizerFeeds)

    await engine.recognize(imageSource(200, 100))

    const data = recognizerFeeds[0]?.data ?? new Float32Array()
    const plane = 48 * 96

    expect(data[0]).toBeCloseTo((PIXEL.r / 255 - 0.5) / 0.5)
    expect(data[plane]).toBeCloseTo((PIXEL.g / 255 - 0.5) / 0.5)
    expect(data[2 * plane]).toBeCloseTo((PIXEL.b / 255 - 0.5) / 0.5)

    let min = Number.POSITIVE_INFINITY
    let max = Number.NEGATIVE_INFINITY
    let allFinite = true
    for (const value of data) {
      allFinite = allFinite && Number.isFinite(value)
      min = Math.min(min, value)
      max = Math.max(max, value)
    }
    expect(allFinite).toBe(true)
    expect(min).toBeGreaterThanOrEqual(-1)
    expect(max).toBeLessThanOrEqual(1)
  })

  it('keeps the red channel first (RGB) for the recognizer as well', async () => {
    const recognizerFeeds: CapturedTensor[] = []
    const engine = await initializedEngine([], recognizerFeeds)

    await engine.recognize(imageSource(200, 100))

    const data = recognizerFeeds[0]?.data ?? new Float32Array()
    const plane = 48 * 96

    expect(data[0]).toBeCloseTo((PIXEL.r / 255 - 0.5) / 0.5)
    expect(data[2 * plane]).toBeCloseTo((PIXEL.b / 255 - 0.5) / 0.5)
    expect(data[0]).not.toBeCloseTo(data[2 * plane] ?? 0)
  })
})

describe('PaddleOCR input tensor audit: boundary images', () => {
  it('handles a 1x1 image with a stride-aligned detector tensor', async () => {
    const detectorFeeds: CapturedTensor[] = []
    const recognizerFeeds: CapturedTensor[] = []
    const engine = await initializedEngine(detectorFeeds, recognizerFeeds)

    await engine.recognize(imageSource(1, 1))

    expect(detectorFeeds[0]?.dims).toEqual([1, 3, 32, 32])
    expect(recognizerFeeds[0]?.dims).toEqual([1, 3, 48, 48])
  })

  it('caps the detector long side but keeps the recognizer at its natural width', async () => {
    const detectorFeeds: CapturedTensor[] = []
    const recognizerFeeds: CapturedTensor[] = []
    const engine = await initializedEngine(detectorFeeds, recognizerFeeds)

    await engine.recognize(imageSource(4000, 10))

    expect(detectorFeeds[0]?.dims).toEqual([1, 3, 32, 1600])
    // The single detected line spans the whole 4000x10 page, so the recognizer
    // is fed at imgW = 48 * (4000 / 10) = 19200 instead of a squeezed 320.
    expect(recognizerFeeds[0]?.dims).toEqual([1, 3, 48, 19200])
  })

  it('keeps a single column for an extremely narrow image', async () => {
    const detectorFeeds: CapturedTensor[] = []
    const recognizerFeeds: CapturedTensor[] = []
    const engine = await initializedEngine(detectorFeeds, recognizerFeeds)

    await engine.recognize(imageSource(10, 4000))

    expect(detectorFeeds[0]?.dims).toEqual([1, 3, 1600, 32])
    expect(recognizerFeeds[0]?.dims).toEqual([1, 3, 48, 1])
  })
})

describe('PaddleOCR input tensor audit: normalization checks', () => {
  it('accepts the tensor the pipeline actually produces', () => {
    const tensor = normalizeRgbaToNCHW(COLORED_RASTER, 2, 1, PADDLE_OCR_DETECTOR_NORMALIZE)

    expect(isRgbNchwNormalized(COLORED_RASTER, tensor, 2, 1, PADDLE_OCR_DETECTOR_NORMALIZE)).toBe(
      true,
    )
  })

  it('detects a deliberately swapped red/blue channel order', () => {
    const bgrTensor = normalizeRgbaToNCHW(
      swapRedAndBlue(COLORED_RASTER),
      2,
      1,
      PADDLE_OCR_DETECTOR_NORMALIZE,
    )

    expect(
      isRgbNchwNormalized(COLORED_RASTER, bgrTensor, 2, 1, PADDLE_OCR_DETECTOR_NORMALIZE),
    ).toBe(false)
  })

  it('detects a tensor normalized with the wrong mean/std', () => {
    const wrongNormalization = normalizeRgbaToNCHW(COLORED_RASTER, 2, 1, {
      mean: [0, 0, 0],
      std: [1, 1, 1],
    })

    expect(
      isRgbNchwNormalized(COLORED_RASTER, wrongNormalization, 2, 1, PADDLE_OCR_DETECTOR_NORMALIZE),
    ).toBe(false)
  })

  it('detects a tensor with the recognizer normalization applied to the detector model', () => {
    const recognizerTensor = normalizeRgbaToNCHW(
      COLORED_RASTER,
      2,
      1,
      PADDLE_OCR_RECOGNIZER_NORMALIZE,
    )

    expect(
      isRgbNchwNormalized(COLORED_RASTER, recognizerTensor, 2, 1, PADDLE_OCR_DETECTOR_NORMALIZE),
    ).toBe(false)
  })
})

describe('PaddleOCR input tensor audit: grayscale masking of the channel order', () => {
  it('converts the preprocessed raster to gray, making R, G and B identical', async () => {
    const produced: { data: Uint8ClampedArray } = { data: new Uint8ClampedArray() }

    class FakeOffscreenCanvas {
      readonly width: number
      readonly height: number

      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }

      getContext(type: string): unknown {
        if (type !== '2d') {
          return null
        }
        return {
          drawImage: () => undefined,
          getImageData: (_x: number, _y: number, width: number, height: number) => ({
            // A colored pixel that must become gray after preprocessing.
            data: new Uint8ClampedArray(
              [200, 100, 50, 255, 30, 60, 90, 255].slice(0, width * height * 4),
            ),
            width,
            height,
          }),
          putImageData: (imageData: { data: Uint8ClampedArray }) => {
            produced.data = imageData.data
          },
        }
      }

      convertToBlob(): Promise<Blob> {
        return Promise.resolve(new Blob([new Uint8Array([9])], { type: 'image/png' }))
      }
    }

    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
    vi.stubGlobal('createImageBitmap', () =>
      Promise.resolve({ width: 2, height: 1, close: () => undefined }),
    )

    await preprocessImageForOCR(new Blob(['x'], { type: 'image/png' }), {
      enabled: true,
      scale: 1,
      binarization: 'none',
    })

    // Every pixel is grayscale, so R === G === B. The RGB/BGR order therefore
    // has no effect on the tensor once this preprocessing has run.
    for (let index = 0; index < produced.data.length; index += 4) {
      expect(produced.data[index]).toBe(produced.data[index + 1])
      expect(produced.data[index + 1]).toBe(produced.data[index + 2])
    }
  })
})
