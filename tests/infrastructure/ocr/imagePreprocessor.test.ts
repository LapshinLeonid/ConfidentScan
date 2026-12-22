import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DESKEW_METRIC_VERSION,
  normalizeImageGeometry,
  preprocessImageForOCR,
  rejectSlopeOutliers,
  type ImagePreprocessOptions,
  type PreprocessedImage,
} from '@confidentscan/image-processing'
import { detectBottomInterfaceBand } from '@/infrastructure/ocr/bottomInterfaceBand.ts'
import { MEDICAL_PREPROCESSING_PROFILE } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'

const ORIGINAL = new Blob(['original'], { type: 'image/png' })

/** Recorded state of the fake canvas installed for a test. */
interface FakeRaster {
  /** Widths of every canvas that was created, in creation order. */
  readonly widths: number[]

  /** Heights of every canvas that was created, in creation order. */
  readonly heights: number[]

  /**
   * Every canvas that was created, in creation order, with its own pixel
   * buffer. The first entry is the canonical (source-space) raster, the second
   * the engine-sized raster when one is allocated.
   */
  readonly instances: FakeCanvasInstance[]

  /** Every `drawImage` call, with the source kind, source size and target box. */
  readonly drawCalls: FakeDrawCall[]

  /** Last image data returned by `getImageData` or written by `putImageData`. */
  lastImageData: { data: Uint8ClampedArray; width: number; height: number } | null

  /** Options passed to the fake `createImageBitmap`, if it was called. */
  bitmapOptions: unknown
}

/** One canvas allocated by the fake `OffscreenCanvas`, with its pixels. */
interface FakeCanvasInstance {
  /** Canvas width in pixels. */
  readonly width: number

  /** Canvas height in pixels. */
  readonly height: number

  /** Current RGBA pixels of the canvas. */
  readonly pixels: Uint8ClampedArray
}

/** One recorded `drawImage` call. */
interface FakeDrawCall {
  /** Whether the source was the decoded bitmap or another canvas. */
  readonly sourceKind: 'bitmap' | 'canvas'

  /** Width of the drawn source in pixels. */
  readonly sourceWidth: number

  /** Height of the drawn source in pixels. */
  readonly sourceHeight: number

  /** Target box of the draw call. */
  readonly dx: number

  /** Target box of the draw call. */
  readonly dy: number

  /** Target width of the draw call. */
  readonly dw: number

  /** Target height of the draw call. */
  readonly dh: number
}

/** Configuration of the fake canvas environment. */
interface FakeCanvasOptions {
  /** Intrinsic width reported by the fake `createImageBitmap`. */
  readonly sourceWidth: number

  /** Intrinsic height reported by the fake `createImageBitmap`. */
  readonly sourceHeight: number

  /** Pixels returned by `getImageData`; defaults to a transparent buffer. */
  readonly pixels?: number[]

  /** When `false`, the canvas reports that no 2D context is available. */
  readonly contextAvailable?: boolean

  /** Custom encoder; defaults to a successful PNG blob. */
  readonly convertToBlob?: () => Promise<Blob>
}

/**
 * Copy a source RGBA buffer into a target RGBA buffer with nearest-neighbour
 * resampling.
 *
 * The real canvas resamples a `drawImage` source; the fake reproduces that
 * deterministically so a test can assert what actually reaches the final
 * raster, rather than a constant buffer shared by every canvas.
 *
 * Args:
 *   source: Source RGBA pixels.
 *   sourceWidth: Source width in pixels.
 *   sourceHeight: Source height in pixels.
 *   target: Target RGBA pixels, overwritten in place.
 *   targetWidth: Target width in pixels.
 *   targetHeight: Target height in pixels.
 */
function resizeNearest(
  source: Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
  target: Uint8ClampedArray,
  targetWidth: number,
  targetHeight: number,
): void {
  for (let y = 0; y < targetHeight; y += 1) {
    const sourceY = Math.min(sourceHeight - 1, Math.floor((y * sourceHeight) / targetHeight))
    for (let x = 0; x < targetWidth; x += 1) {
      const sourceX = Math.min(sourceWidth - 1, Math.floor((x * sourceWidth) / targetWidth))
      const sourceIndex = (sourceY * sourceWidth + sourceX) * 4
      const targetIndex = (y * targetWidth + x) * 4
      target[targetIndex] = source[sourceIndex] ?? 0
      target[targetIndex + 1] = source[sourceIndex + 1] ?? 0
      target[targetIndex + 2] = source[sourceIndex + 2] ?? 0
      target[targetIndex + 3] = source[sourceIndex + 3] ?? 0
    }
  }
}

/**
 * Install a fake `OffscreenCanvas` and `createImageBitmap` for a test.
 *
 * The fake records the canvas sizes it is asked to allocate, keeps a pixel
 * buffer per canvas and applies a deterministic nearest-neighbour resize on
 * `drawImage`, so the tests can assert the upscale factor, the pixel
 * transformation and the content that reaches the final raster without a real
 * rasterizer.
 *
 * Args:
 *   options: Fake environment configuration.
 *
 * Returns:
 *   The recorded raster state.
 */
function installFakeCanvas(options: FakeCanvasOptions): FakeRaster {
  const raster: FakeRaster = {
    widths: [],
    heights: [],
    instances: [],
    drawCalls: [],
    lastImageData: null,
    bitmapOptions: undefined,
  }

  const sourcePixels =
    options.pixels && options.pixels.length > 0
      ? new Uint8ClampedArray(options.pixels)
      : new Uint8ClampedArray(options.sourceWidth * options.sourceHeight * 4)

  const bitmap = {
    width: options.sourceWidth,
    height: options.sourceHeight,
    pixels: sourcePixels,
    close: () => undefined,
  }

  class FakeOffscreenCanvas {
    readonly width: number
    readonly height: number
    readonly pixels: Uint8ClampedArray

    constructor(width: number, height: number) {
      this.width = width
      this.height = height
      this.pixels = new Uint8ClampedArray(width * height * 4)
      raster.widths.push(width)
      raster.heights.push(height)
      raster.instances.push(this)
    }

    getContext(type: string): unknown {
      if (type !== '2d' || options.contextAvailable === false) {
        return null
      }

      return {
        drawImage: (image: unknown, dx: number, dy: number, dw: number, dh: number) => {
          const isBitmap = image === bitmap
          const source = isBitmap
            ? bitmap
            : (image as { width: number; height: number; pixels: Uint8ClampedArray })
          raster.drawCalls.push({
            sourceKind: isBitmap ? 'bitmap' : 'canvas',
            sourceWidth: source.width,
            sourceHeight: source.height,
            dx,
            dy,
            dw,
            dh,
          })
          // A caller-supplied bitmap without pixels (e.g. a stub that only
          // reports its size) leaves the target untouched, like an opaque
          // source the fake cannot read.
          if (source.pixels instanceof Uint8ClampedArray) {
            resizeNearest(source.pixels, source.width, source.height, this.pixels, dw, dh)
          }
        },
        getImageData: (_x: number, _y: number, width: number, height: number) => {
          const data = new Uint8ClampedArray(this.pixels)
          const imageData = { data, width, height }
          raster.lastImageData = imageData
          return imageData
        },
        putImageData: (imageData: { data: Uint8ClampedArray; width: number; height: number }) => {
          this.pixels.set(imageData.data.subarray(0, this.pixels.length))
          raster.lastImageData = {
            data: new Uint8ClampedArray(this.pixels),
            width: this.width,
            height: this.height,
          }
        },
      }
    }

    convertToBlob(): Promise<Blob> {
      if (options.convertToBlob) {
        return options.convertToBlob()
      }
      return Promise.resolve(new Blob(['processed'], { type: 'image/png' }))
    }
  }

  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
  vi.stubGlobal('createImageBitmap', (_blob: Blob, bitmapOptions: unknown) => {
    raster.bitmapOptions = bitmapOptions
    return Promise.resolve(bitmap)
  })

  return raster
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/**
 * Build grayscale RGBA pixels of a light page with a dark bottom panel.
 *
 * The panel starts at 90% of the height and spans the full width, which is the
 * shape the bottom-interface detector looks for.
 *
 * Args:
 *   width: Raster width in pixels.
 *   height: Raster height in pixels.
 *
 * Returns:
 *   The RGBA pixels as a flat number array accepted by the fake canvas.
 */
function panelPixels(width: number, height: number): number[] {
  const pixels: number[] = []

  for (let y = 0; y < height; y += 1) {
    const value = y >= Math.round(0.9 * height) ? 30 : 200
    for (let x = 0; x < width; x += 1) {
      pixels.push(value, value, value, 255)
    }
  }

  return pixels
}

describe('preprocessImageForOCR', () => {
  it('is enabled by default', async () => {
    const raster = installFakeCanvas({ sourceWidth: 100, sourceHeight: 50 })

    const result = await preprocessImageForOCR(ORIGINAL)

    expect(result.preprocessed).toBe(true)
    expect(result.scale).toBe(3)
    // The canonical raster is allocated at the source size first, then the
    // engine-sized raster is drawn from it.
    expect(raster.widths).toEqual([100, 300])
    expect(raster.heights).toEqual([50, 150])
  })

  it('upscales a small image and reports the applied scale', async () => {
    const raster = installFakeCanvas({ sourceWidth: 100, sourceHeight: 50 })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true })

    expect(result.preprocessed).toBe(true)
    expect(result.scale).toBe(3)
    expect(result.blob).not.toBe(ORIGINAL)
    expect(raster.widths).toEqual([100, 300])
    expect(raster.heights).toEqual([50, 150])
    // EXIF orientation must be ignored so the raster stays in the raw pixel
    // space of the file, matching `ImageSource.width`/`height`.
    expect(raster.bitmapOptions).toEqual({ imageOrientation: 'none' })
  })

  it('keeps the scale at one when the image already meets the target', async () => {
    const raster = installFakeCanvas({ sourceWidth: 1200, sourceHeight: 1100 })

    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      binarization: 'none',
    })

    expect(result.preprocessed).toBe(true)
    expect(result.scale).toBe(1)
    expect(raster.widths).toEqual([1200])
    expect(raster.heights).toEqual([1100])
  })

  it('transforms a large image without upscaling when the options omit a fixed scale', async () => {
    // Custom options with no `scale` on a >= 1000 px image: the raster keeps
    // its size, but grayscale/binarization still change the pixels, so the
    // result is a transformed blob with `scale === 1` and `preprocessed === true`.
    const raster = installFakeCanvas({
      sourceWidth: 1200,
      sourceHeight: 1100,
      pixels: [0, 0, 0, 255],
    })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true, binarization: 'otsu' })

    expect(result.preprocessed).toBe(true)
    expect(result.scale).toBe(1)
    expect(result.blob).not.toBe(ORIGINAL)
    expect(raster.widths).toEqual([1200])
    expect(raster.heights).toEqual([1100])
  })

  it('caps the upscale factor at maxScale', async () => {
    const raster = installFakeCanvas({ sourceWidth: 20, sourceHeight: 10 })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true, maxScale: 2 })

    expect(result.scale).toBe(2)
    expect(raster.widths).toEqual([20, 40])
    expect(raster.heights).toEqual([10, 20])
  })

  it('uses a fixed scale factor and ignores the reference resolution target', async () => {
    const raster = installFakeCanvas({ sourceWidth: 1200, sourceHeight: 1100 })

    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      scale: 2,
      binarization: 'none',
    })

    expect(result.scale).toBe(2)
    expect(raster.widths).toEqual([1200, 2400])
    expect(raster.heights).toEqual([1100, 2200])
  })

  it('clamps a fixed scale below one so that only upscaling is performed', async () => {
    const raster = installFakeCanvas({ sourceWidth: 100, sourceHeight: 50 })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true, scale: 0.5 })

    expect(result.scale).toBe(1)
    expect(raster.widths).toEqual([100])
    expect(raster.heights).toEqual([50])
  })

  it('converts the pixels to grayscale', async () => {
    const raster = installFakeCanvas({
      sourceWidth: 2,
      sourceHeight: 1,
      pixels: [10, 20, 30, 255, 200, 100, 50, 255],
    })

    await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'none',
      medianFilter: false,
    })

    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(Array.from(data.slice(0, 4))).toEqual([18, 18, 18, 255])
    expect(Array.from(data.slice(4, 8))).toEqual([124, 124, 124, 255])
  })

  it('transfers the same bottom-interface band for scale 1 and scale 2', async () => {
    const width = 400
    const height = 400
    const pixels = panelPixels(width, height)
    const expected = detectBottomInterfaceBand(new Uint8ClampedArray(pixels), width, height)

    expect(expected.status).toBe('detected')

    installFakeCanvas({ sourceWidth: width, sourceHeight: height, pixels })
    const result1 = await preprocessImageForOCR(
      ORIGINAL,
      {
        enabled: true,
        scale: 1,
        binarization: 'none',
      },
      MEDICAL_PREPROCESSING_PROFILE,
    )

    expect(result1.scale).toBe(1)
    expect(result1.observation?.status).toBe('detected')
    expect(result1.observation?.band).toEqual(expected.band)

    installFakeCanvas({ sourceWidth: width, sourceHeight: height, pixels })
    const result2 = await preprocessImageForOCR(
      ORIGINAL,
      {
        enabled: true,
        scale: 2,
        binarization: 'none',
      },
      MEDICAL_PREPROCESSING_PROFILE,
    )

    expect(result2.scale).toBe(2)
    expect(result2.observation?.band).toEqual(expected.band)
  })

  it('produces no raster observation in the neutral mode', async () => {
    installFakeCanvas({ sourceWidth: 400, sourceHeight: 400, pixels: panelPixels(400, 400) })

    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      scale: 1,
      binarization: 'none',
    })

    // The neutral pipeline knows nothing about the medical panel, so it must
    // not attach any observation even on a raster that carries a dark panel.
    expect(result.observation).toBeUndefined()
  })

  it('skips the raster observation when the geometry branch is disabled', async () => {
    installFakeCanvas({ sourceWidth: 400, sourceHeight: 400, pixels: panelPixels(400, 400) })

    const result = await preprocessImageForOCR(
      ORIGINAL,
      {
        enabled: true,
        deskew: false,
        scale: 1,
        binarization: 'none',
      },
      MEDICAL_PREPROCESSING_PROFILE,
    )

    // The profile only observes the canonical (geometry) raster; the branch
    // that skips the geometry stage produces no observation.
    expect(result.observation).toBeUndefined()
  })

  it('binarizes the pixels with the Otsu threshold', async () => {
    const raster = installFakeCanvas({
      sourceWidth: 2,
      sourceHeight: 1,
      pixels: [0, 0, 0, 255, 255, 255, 255, 255],
    })

    await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'otsu',
    })

    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(Array.from(data.slice(0, 4))).toEqual([0, 0, 0, 255])
    expect(Array.from(data.slice(4, 8))).toEqual([255, 255, 255, 255])
  })

  it('binarizes the pixels with the adaptive threshold', async () => {
    const pixels = new Array<number>(9 * 4).fill(100)
    for (let index = 3; index < pixels.length; index += 4) {
      pixels[index] = 255
    }
    const raster = installFakeCanvas({ sourceWidth: 3, sourceHeight: 3, pixels })

    await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'adaptive',
    })

    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(Array.from(data.filter((_value, index) => index % 4 === 0))).toEqual(
      new Array<number>(9).fill(255),
    )
  })

  it('removes an isolated pixel with the median filter', async () => {
    const pixels = new Array<number>(9 * 4).fill(0)
    const center = 4 * 4
    pixels[center] = 255
    pixels[center + 1] = 255
    pixels[center + 2] = 255
    for (let pixel = 0; pixel < 9; pixel += 1) {
      pixels[pixel * 4 + 3] = 255
    }
    const raster = installFakeCanvas({ sourceWidth: 3, sourceHeight: 3, pixels })

    await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'none',
      medianFilter: true,
    })

    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(data[center]).toBe(0)
  })

  it('flattens a transparent background onto white', async () => {
    const raster = installFakeCanvas({
      sourceWidth: 2,
      sourceHeight: 1,
      pixels: [0, 0, 0, 0, 0, 0, 0, 255],
    })

    await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'otsu',
    })

    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(Array.from(data.slice(0, 4))).toEqual([255, 255, 255, 255])
    expect(Array.from(data.slice(4, 8))).toEqual([0, 0, 0, 255])
  })

  it('honors the adaptive threshold options', async () => {
    const pixels = new Array<number>(9 * 4).fill(200)
    for (let index = 3; index < pixels.length; index += 4) {
      pixels[index] = 255
    }
    const raster = installFakeCanvas({ sourceWidth: 3, sourceHeight: 3, pixels })

    await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'adaptive',
      adaptiveWindowSize: 3,
      adaptiveConstant: -1000,
    })

    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(Array.from(data.filter((_value, index) => index % 4 === 0))).toEqual(
      new Array<number>(9).fill(0),
    )
  })

  it('returns the original blob untouched when preprocessing is disabled', async () => {
    installFakeCanvas({ sourceWidth: 100, sourceHeight: 50 })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: false })

    expect(result).toEqual({ blob: ORIGINAL, scale: 1, preprocessed: false })
  })

  it('falls back to the original blob when no decoder is available', async () => {
    vi.stubGlobal('createImageBitmap', undefined)

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true })

    expect(result).toEqual({ blob: ORIGINAL, scale: 1, preprocessed: false })
  })

  it('falls back to the original blob when decoding fails', async () => {
    vi.stubGlobal('createImageBitmap', () => Promise.reject(new Error('decode failed')))

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true })

    expect(result).toEqual({ blob: ORIGINAL, scale: 1, preprocessed: false })
  })

  it('retries decoding without EXIF options when the option is unsupported', async () => {
    installFakeCanvas({ sourceWidth: 100, sourceHeight: 50 })

    const calls: unknown[] = []
    vi.stubGlobal('createImageBitmap', (_blob: Blob, options?: unknown) => {
      calls.push(options)
      if (options) {
        return Promise.reject(new Error('unsupported option'))
      }
      return Promise.resolve({ width: 100, height: 50, close: () => undefined })
    })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true })

    expect(result.preprocessed).toBe(true)
    expect(result.scale).toBe(3)
    expect(calls).toEqual([{ imageOrientation: 'none' }, undefined])
  })

  it('falls back to the original blob when the canvas has no 2D context', async () => {
    installFakeCanvas({ sourceWidth: 100, sourceHeight: 100, contextAvailable: false })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true })

    expect(result).toEqual({ blob: ORIGINAL, scale: 1, preprocessed: false })
  })

  it('falls back to the original blob when the raster cannot be encoded', async () => {
    installFakeCanvas({
      sourceWidth: 100,
      sourceHeight: 100,
      convertToBlob: () => Promise.reject(new Error('encode failed')),
    })

    const result = await preprocessImageForOCR(ORIGINAL, { enabled: true })

    expect(result).toEqual({ blob: ORIGINAL, scale: 1, preprocessed: false })
  })

  it('falls back to the DOM canvas when OffscreenCanvas is unavailable', async () => {
    vi.stubGlobal('OffscreenCanvas', undefined)
    vi.stubGlobal('createImageBitmap', () =>
      Promise.resolve({ width: 2, height: 1, close: () => undefined }),
    )

    const processed = new Blob(['dom'], { type: 'image/png' })
    const context = {
      drawImage: () => undefined,
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
        width,
        height,
      }),
      putImageData: () => undefined,
    }
    const canvas = {
      width: 0,
      height: 0,
      getContext: (type: string) => (type === '2d' ? context : null),
      toBlob: (callback: (blob: Blob | null) => void) => callback(processed),
    }
    vi.stubGlobal('document', { createElement: () => canvas })

    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'none',
    })

    expect(result).toEqual({
      blob: processed,
      scale: 1,
      preprocessed: true,
      steps: ['grayscale'],
      sourceRaster: { width: 2, height: 1 },
      analysisRaster: { width: 2, height: 1 },
      outputRaster: { width: 2, height: 1 },
      deskew: {
        applied: false,
        angleDeg: 0,
        model: null,
        sharpnessGain: 0,
        threshold: 0.35,
        modelKind: 'none',
        traceCount: null,
        inlierCount: null,
        candidates: [],
        reason: 'image too small to analyze',
        metricVersion: DESKEW_METRIC_VERSION,
        rowRange: null,
        scoreRange: null,
        margin: null,
        windowWidth: 100,
        outsideRasterFraction: null,
        bandGains: null,
      },
    })
  })
})

/** A dark bar described by its center row and its slope. */
interface BarSpec {
  /** Center row of the bar at the horizontal center of the image. */
  readonly y: number

  /** Slope of the bar as `dy/dx`. */
  readonly slope: number
}

/**
 * Build a white RGBA image with dark slanted bars.
 *
 * Args:
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   bars: Bars to draw.
 *   thickness: Bar thickness in pixels.
 *
 * Returns:
 *   The grayscale RGBA buffer with opaque pixels.
 */
function buildBarsImage(
  width: number,
  height: number,
  bars: readonly BarSpec[],
  thickness: number,
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < data.length; index += 4) {
    data[index] = 255
    data[index + 1] = 255
    data[index + 2] = 255
    data[index + 3] = 255
  }

  const centerX = (width - 1) / 2
  const half = Math.floor(thickness / 2)
  for (let x = 0; x < width; x += 1) {
    for (const bar of bars) {
      const centerY = bar.y + bar.slope * (x - centerX)
      for (let offset = -half; offset <= half; offset += 1) {
        const y = Math.round(centerY) + offset
        if (y < 0 || y >= height) {
          continue
        }
        const index = (y * width + x) * 4
        data[index] = 0
        data[index + 1] = 0
        data[index + 2] = 0
      }
    }
  }
  return data
}

/** Row of the darkest pixel of every column inside a vertical band. */
function darkestRows(
  data: Uint8ClampedArray,
  width: number,
  top: number,
  bottom: number,
): number[] {
  const rows: number[] = []
  for (let x = 0; x < width; x += 1) {
    let best = Number.POSITIVE_INFINITY
    let bestY = -1
    for (let y = top; y <= bottom; y += 1) {
      const value = data[(y * width + x) * 4] ?? 255
      if (value < best) {
        best = value
        bestY = y
      }
    }
    rows.push(bestY)
  }
  return rows
}

/** Difference between the largest and the smallest value of a sample. */
function spread(values: readonly number[]): number {
  return Math.max(...values) - Math.min(...values)
}

/** Length of the longest run of dark pixels in any single column. */
function longestVerticalDarkRun(data: Uint8ClampedArray, width: number, height: number): number {
  let longest = 0
  for (let x = 0; x < width; x += 1) {
    let run = 0
    for (let y = 0; y < height; y += 1) {
      const value = data[(y * width + x) * 4] ?? 255
      if (value < 128) {
        run += 1
        longest = Math.max(longest, run)
      } else {
        run = 0
      }
    }
  }
  return longest
}

/** Overwrite one full row of a grayscale RGBA buffer with black pixels. */
function addDarkRow(data: Uint8ClampedArray, width: number, height: number, row: number): void {
  if (row < 0 || row >= height) {
    return
  }
  for (let x = 0; x < width; x += 1) {
    const index = (row * width + x) * 4
    data[index] = 0
    data[index + 1] = 0
    data[index + 2] = 0
  }
}

/** Deterministic pseudo-random generator (mulberry32). */
function createRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Sprinkle deterministic speckle noise over a grayscale RGBA buffer.
 *
 * Args:
 *   data: Grayscale RGBA buffer to modify in place.
 *   probability: Chance of a pixel being overwritten.
 *   seed: Seed of the deterministic generator.
 *   minValue: Smallest value a noisy pixel may take.
 */
function addSpeckle(
  data: Uint8ClampedArray,
  probability: number,
  seed: number,
  minValue = 0,
): void {
  const random = createRandom(seed)
  for (let pixel = 0; pixel < data.length / 4; pixel += 1) {
    if (random() < probability) {
      const value = minValue + Math.round(random() * (255 - minValue))
      const index = pixel * 4
      data[index] = value
      data[index + 1] = value
      data[index + 2] = value
    }
  }
}

/**
 * Add deterministic uniform noise to every pixel of a grayscale RGBA buffer.
 *
 * Args:
 *   data: Grayscale RGBA buffer to modify in place.
 *   amplitude: Largest absolute change applied to a pixel.
 *   seed: Seed of the deterministic generator.
 */
function addUniformNoise(data: Uint8ClampedArray, amplitude: number, seed: number): void {
  const random = createRandom(seed)
  for (let pixel = 0; pixel < data.length / 4; pixel += 1) {
    const delta = Math.round((random() * 2 - 1) * amplitude)
    const value = Math.max(0, Math.min(255, (data[pixel * 4] ?? 0) + delta))
    const index = pixel * 4
    data[index] = value
    data[index + 1] = value
    data[index + 2] = value
  }
}

const DESKEW_BARS: readonly BarSpec[] = [
  { y: 45, slope: 0.1 },
  { y: 115, slope: 0.1 },
]

/**
 * Control points of an S-shaped skew profile, mimicking the perspective
 * distortion of a photographed page: the slope is positive at the top, crosses
 * zero near the middle and becomes increasingly negative towards the bottom.
 */
const S_CURVE_SKEW: readonly BarSpec[] = [
  { y: 0, slope: 0.02 },
  { y: 400, slope: 0 },
  { y: 770, slope: -0.03 },
  { y: 1000, slope: -0.06 },
]

/**
 * Evaluate the S-shaped skew profile at a row.
 *
 * Args:
 *   y: Row to evaluate.
 *
 * Returns:
 *   The interpolated skew slope (`dy/dx`) at that row.
 */
function sCurveSkew(y: number): number {
  const first = S_CURVE_SKEW[0]
  if (!first) {
    return 0
  }
  if (y <= first.y) {
    return first.slope
  }
  for (let index = 1; index < S_CURVE_SKEW.length; index += 1) {
    const previous = S_CURVE_SKEW[index - 1]
    const current = S_CURVE_SKEW[index]
    if (!previous || !current) {
      continue
    }
    if (y <= current.y) {
      const ratio = (y - previous.y) / (current.y - previous.y)
      return previous.slope + (current.slope - previous.slope) * ratio
    }
  }
  const last = S_CURVE_SKEW[S_CURVE_SKEW.length - 1]
  return last ? last.slope : 0
}

/**
 * Build a page whose bars follow the S-shaped skew profile.
 *
 * Args:
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   barYs: Center rows of the bars.
 *   thickness: Bar thickness in pixels.
 *
 * Returns:
 *   The grayscale RGBA buffer with opaque pixels.
 */
function buildCurvedPage(
  width: number,
  height: number,
  barYs: readonly number[],
  thickness: number,
): Uint8ClampedArray {
  const bars = barYs.map((y) => ({ y, slope: sCurveSkew(y) }))
  return buildBarsImage(width, height, bars, thickness)
}

describe('rejectSlopeOutliers', () => {
  it('drops a single line whose slope is a gross outlier', () => {
    const samples = [
      { y: 100, slope: 0.1 },
      { y: 200, slope: 0.1 },
      { y: 300, slope: 0.1 },
      { y: 400, slope: 0.106 },
    ]

    const kept = rejectSlopeOutliers(samples)

    expect(kept).toHaveLength(3)
    expect(kept.every((sample) => sample.slope === 0.1)).toBe(true)
  })

  it('keeps a genuinely curved profile where the slopes vary smoothly', () => {
    const samples = [
      { y: 0, slope: 0.02 },
      { y: 250, slope: 0.0 },
      { y: 500, slope: -0.03 },
      { y: 750, slope: -0.05 },
      { y: 1000, slope: -0.06 },
    ]

    expect(rejectSlopeOutliers(samples)).toEqual(samples)
  })

  it('keeps every sample when the rejection would leave too few to fit', () => {
    const samples = [
      { y: 100, slope: 0.1 },
      { y: 200, slope: 0.5 },
    ]

    expect(rejectSlopeOutliers(samples)).toEqual(samples)
  })

  it('is a no-op for very small samples', () => {
    const samples = [{ y: 100, slope: 0.4 }]

    expect(rejectSlopeOutliers(samples)).toEqual(samples)
  })
})

describe('normalizeImageGeometry', () => {
  it('straightens slanted text lines', () => {
    const width = 300
    const height = 160
    const data = buildBarsImage(width, height, DESKEW_BARS, 5)
    expect(spread(darkestRows(data, width, 10, 70))).toBeGreaterThan(10)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(true)
    expect(result.angleDeg).toBeGreaterThan(5)
    expect(spread(darkestRows(data, width, 10, 70))).toBeLessThanOrEqual(2)
    expect(spread(darkestRows(data, width, 80, 150))).toBeLessThanOrEqual(2)
  })

  it('straightens lines that slant in the opposite direction', () => {
    const width = 300
    const height = 160
    const bars: readonly BarSpec[] = [
      { y: 45, slope: -0.12 },
      { y: 115, slope: -0.12 },
    ]
    const data = buildBarsImage(width, height, bars, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(true)
    expect(spread(darkestRows(data, width, 10, 70))).toBeLessThanOrEqual(2)
    expect(spread(darkestRows(data, width, 80, 150))).toBeLessThanOrEqual(2)
  })

  it('leaves an already straight page untouched', () => {
    const width = 300
    const height = 160
    const bars: readonly BarSpec[] = [
      { y: 45, slope: 0 },
      { y: 115, slope: 0 },
    ]
    const data = buildBarsImage(width, height, bars, 5)
    const original = Uint8ClampedArray.from(data)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(result.angleDeg).toBe(0)
    expect(Array.from(data)).toEqual(Array.from(original))
  })

  it('reports no skew for a blank page', () => {
    const width = 200
    const height = 120
    const data = new Uint8ClampedArray(width * height * 4).fill(255)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(result.angleDeg).toBe(0)
  })

  it('does nothing for images smaller than the minimum size', () => {
    const data = new Uint8ClampedArray(4 * 4 * 4).fill(255)

    const result = normalizeImageGeometry(data, 4, 4)

    expect(result).toEqual({
      applied: false,
      angleDeg: 0,
      model: null,
      sharpnessGain: 0,
      threshold: 0.35,
      modelKind: 'none',
      traceCount: null,
      inlierCount: null,
      candidates: [],
      reason: 'image too small to analyze',
      metricVersion: DESKEW_METRIC_VERSION,
      rowRange: null,
      scoreRange: null,
      margin: null,
      windowWidth: 100,
      outsideRasterFraction: null,
      bandGains: null,
    })
  })

  it('ignores a non-positive maximum angle', () => {
    const data = buildBarsImage(300, 160, DESKEW_BARS, 5)

    const result = normalizeImageGeometry(data, 300, 160, { maxAngleDeg: 0 })

    expect(result.applied).toBe(false)
  })

  it('clamps the applied correction to the maximum angle', () => {
    const width = 300
    const height = 160
    const data = buildBarsImage(width, height, DESKEW_BARS, 5)
    const before = spread(darkestRows(data, width, 10, 70))

    const result = normalizeImageGeometry(data, width, height, {
      windowWidth: 50,
      maxAngleDeg: 3,
    })

    expect(result.applied).toBe(true)
    expect(result.angleDeg).toBeGreaterThan(2.9)
    expect(result.angleDeg).toBeLessThanOrEqual(3.0001)
    // The clamp only partially straightens the line, but it must reduce the
    // slant rather than leave the page untouched.
    expect(spread(darkestRows(data, width, 10, 70))).toBeLessThan(before)
  })

  it('honors the minimum angle below which the page is treated as straight', () => {
    const width = 300
    const height = 160
    const bars: readonly BarSpec[] = [
      { y: 45, slope: 0.05 },
      { y: 115, slope: 0.05 },
    ]
    const applied = buildBarsImage(width, height, bars, 5)
    const skipped = buildBarsImage(width, height, bars, 5)

    const appliedResult = normalizeImageGeometry(applied, width, height, { windowWidth: 50 })
    const skippedResult = normalizeImageGeometry(skipped, width, height, {
      windowWidth: 50,
      minAngleDeg: 5,
    })

    expect(appliedResult.applied).toBe(true)
    expect(skippedResult.applied).toBe(false)
    expect(Array.from(skipped)).toEqual(Array.from(buildBarsImage(width, height, bars, 5)))
  })

  it('does not deskew when fewer than two lines can be traced', () => {
    const width = 300
    const height = 160
    const data = buildBarsImage(width, height, [{ y: 80, slope: 0.1 }], 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
  })

  it('does not rotate a blank page that only carries speckle noise', () => {
    const width = 400
    const height = 200
    const data = new Uint8ClampedArray(width * height * 4).fill(255)
    addSpeckle(data, 0.01, 7)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(result.angleDeg).toBe(0)
  })

  it('does not rotate a straight page with a single line and speckle noise', () => {
    const width = 400
    const height = 200
    const data = buildBarsImage(width, height, [{ y: 100, slope: 0 }], 3)
    addSpeckle(data, 0.01, 1)
    const noisy = Uint8ClampedArray.from(data)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(Array.from(data)).toEqual(Array.from(noisy))
  })

  it('does not rotate a straight two-line page with light speckle noise', () => {
    const width = 400
    const height = 200
    const bars: readonly BarSpec[] = [
      { y: 60, slope: 0 },
      { y: 140, slope: 0 },
    ]
    const data = buildBarsImage(width, height, bars, 4)
    addSpeckle(data, 0.002, 1)
    const noisy = Uint8ClampedArray.from(data)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(Array.from(data)).toEqual(Array.from(noisy))
  })

  it('does not rotate straight pages across many seeds, densities and line counts', () => {
    const width = 400
    const height = 200
    const layouts: readonly (readonly BarSpec[])[] = [
      [
        { y: 60, slope: 0 },
        { y: 140, slope: 0 },
      ],
      [
        { y: 30, slope: 0 },
        { y: 100, slope: 0 },
        { y: 170, slope: 0 },
      ],
      Array.from({ length: 20 }, (_value, index) => ({ y: 8 + index * 9, slope: 0 })),
    ]

    for (const layout of layouts) {
      for (let seed = 1; seed <= 60; seed += 1) {
        for (const probability of [0.002, 0.01]) {
          const data = buildBarsImage(width, height, layout, 4)
          addSpeckle(data, probability, seed)

          const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

          expect(
            result.applied,
            `lines=${layout.length} seed=${seed} probability=${probability}`,
          ).toBe(false)
        }
      }
    }
  })

  it('still straightens a genuinely slanted page in the presence of light speckle noise', () => {
    const width = 400
    const height = 200
    const bars: readonly BarSpec[] = [
      { y: 40, slope: 0.1 },
      { y: 100, slope: 0.1 },
      { y: 160, slope: 0.1 },
    ]
    for (const seed of [1, 2, 3, 5, 8]) {
      const data = buildBarsImage(width, height, bars, 4)
      addSpeckle(data, 0.002, seed, 40)

      const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

      expect(result.applied, `seed=${seed}`).toBe(true)
      expect(result.angleDeg).toBeGreaterThan(5)
    }
  })

  it('still straightens a slanted page in the presence of light speckle noise', () => {
    const width = 400
    const height = 200
    const data = buildBarsImage(
      width,
      height,
      [
        { y: 60, slope: 0.1 },
        { y: 140, slope: 0.1 },
      ],
      4,
    )
    addSpeckle(data, 0.002, 5, 40)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(true)
    expect(spread(darkestRows(data, width, 20, 100))).toBeLessThanOrEqual(3)
  })

  it('rejects speckle noise across seeds and densities', () => {
    const width = 400
    const height = 200
    for (const seed of [1, 2, 3, 4, 5, 11, 42, 99]) {
      for (const probability of [0.002, 0.01, 0.02]) {
        const data = new Uint8ClampedArray(width * height * 4).fill(255)
        addSpeckle(data, probability, seed)

        const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

        expect(result.applied, `seed=${seed} probability=${probability}`).toBe(false)
      }
    }
  })

  it('rejects uniform additive noise on blank and straight pages', () => {
    const width = 400
    const height = 200
    for (const seed of [1, 2, 3, 5, 8, 13, 21, 42, 99, 123]) {
      for (const amplitude of [10, 25, 50, 80]) {
        const blank = new Uint8ClampedArray(width * height * 4).fill(255)
        addUniformNoise(blank, amplitude, seed)
        expect(
          normalizeImageGeometry(blank, width, height, { windowWidth: 50 }).applied,
          `blank seed=${seed} amplitude=${amplitude}`,
        ).toBe(false)

        const line = buildBarsImage(width, height, [{ y: 100, slope: 0 }], 3)
        addUniformNoise(line, amplitude, seed)
        expect(
          normalizeImageGeometry(line, width, height, { windowWidth: 50 }).applied,
          `line seed=${seed} amplitude=${amplitude}`,
        ).toBe(false)
      }
    }
  })

  it('straightens an S-shaped perspective skew that a straight line cannot describe', () => {
    const width = 1000
    const height = 1000
    const barYs = Array.from({ length: 16 }, (_value, index) => 40 + index * 60)
    const data = buildCurvedPage(width, height, barYs, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(true)
    for (const y of barYs) {
      const spreadAfter = spread(darkestRows(data, width, y - 25, y + 25))
      expect(spreadAfter, `row ${y}`).toBeLessThanOrEqual(8)
    }
  })

  it('leaves the S-shaped page with a straight-line model as good as the curved model', () => {
    // A pure rotation is the linear special case; the curved candidate must not
    // make the correction worse than the straight-line candidate.
    const width = 800
    const height = 600
    const bars: readonly BarSpec[] = [
      { y: 60, slope: 0.08 },
      { y: 200, slope: 0.08 },
      { y: 340, slope: 0.08 },
      { y: 480, slope: 0.08 },
    ]
    const data = buildBarsImage(width, height, bars, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(true)
    for (const bar of bars) {
      expect(spread(darkestRows(data, width, bar.y - 30, bar.y + 30))).toBeLessThanOrEqual(3)
    }
  })

  it('does not rotate an already straight multi-line page after the model change', () => {
    const width = 1000
    const height = 1000
    const barYs = Array.from({ length: 16 }, (_value, index) => 40 + index * 60)
    const data = buildBarsImage(
      width,
      height,
      barYs.map((y) => ({ y, slope: 0 })),
      5,
    )
    const original = Uint8ClampedArray.from(data)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(false)
    expect(Array.from(data)).toEqual(Array.from(original))
  })

  it('still straightens the S-shaped page in the presence of light speckle noise', () => {
    const width = 1000
    const height = 1000
    const barYs = Array.from({ length: 16 }, (_value, index) => 40 + index * 60)
    for (const seed of [1, 3, 7, 11]) {
      const data = buildCurvedPage(width, height, barYs, 5)
      addSpeckle(data, 0.002, seed, 40)

      const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

      expect(result.applied, `seed=${seed}`).toBe(true)
      for (const y of barYs) {
        expect(
          spread(darkestRows(data, width, y - 25, y + 25)),
          `seed=${seed} row ${y}`,
        ).toBeLessThanOrEqual(8)
      }
    }
  })

  it('produces the same correction for a clean and a noisy rendering of one page', () => {
    // The same photo uploaded as a lossless PNG and as a JPEG differs by
    // compression noise. The decision and the residual skew must not change by
    // a jump between the two renderings.
    const width = 1000
    const height = 1000
    const barYs = Array.from({ length: 16 }, (_value, index) => 40 + index * 60)

    const clean = buildCurvedPage(width, height, barYs, 5)
    const cleanResult = normalizeImageGeometry(clean, width, height, { windowWidth: 100 })

    const noisy = buildCurvedPage(width, height, barYs, 5)
    addUniformNoise(noisy, 8, 42)
    const noisyResult = normalizeImageGeometry(noisy, width, height, { windowWidth: 100 })

    expect(cleanResult.applied).toBe(true)
    expect(noisyResult.applied).toBe(true)
    expect(Math.abs(noisyResult.angleDeg - cleanResult.angleDeg)).toBeLessThanOrEqual(0.5)
    for (const y of barYs) {
      expect(spread(darkestRows(noisy, width, y - 25, y + 25)), `row ${y}`).toBeLessThanOrEqual(8)
    }
  })

  it('ignores a single outlier line whose slope is impossible for the page', () => {
    // Three slanted text lines and one spurious horizontal rule. The horizontal
    // line is a gross slope outlier; without the robust rejection it would drag
    // the model and the correction would no longer match the majority slope.
    const width = 600
    const height = 600
    const textLines: readonly BarSpec[] = [
      { y: 100, slope: 0.15 },
      { y: 300, slope: 0.15 },
      { y: 500, slope: 0.15 },
    ]
    const data = buildBarsImage(width, height, [...textLines, { y: 200, slope: 0 }], 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(true)
    expect(result.angleDeg).toBeGreaterThan(7)
    expect(result.angleDeg).toBeLessThan(10)
    for (const bar of textLines) {
      expect(
        spread(darkestRows(data, width, bar.y - 30, bar.y + 30)),
        `row ${bar.y}`,
      ).toBeLessThanOrEqual(8)
    }
  })
})

describe('normalizeImageGeometry boundary sampling', () => {
  it('does not replicate a clipped dark boundary row into vertical stripes', () => {
    const width = 300
    const height = 200
    for (const slope of [0.12, -0.12]) {
      for (const row of [0, height - 1]) {
        const data = buildBarsImage(
          width,
          height,
          [
            { y: 45, slope },
            { y: 115, slope },
          ],
          3,
        )
        addDarkRow(data, width, height, row)

        const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

        const label = `slope=${slope} row=${row}`
        expect(result.applied, label).toBe(true)
        // The dark row would be copied into a stripe as tall as the shear at the
        // edges if the sampler clamped outside the raster. Sampling a neutral
        // value keeps the longest dark run down to the bar thickness.
        expect(longestVerticalDarkRun(data, width, height), label).toBeLessThanOrEqual(4)
      }
    }
  })

  it('does not inflate the gain with a dark row clipped at the boundary', () => {
    const width = 300
    const height = 200
    const bars: readonly BarSpec[] = [
      { y: 45, slope: 0.12 },
      { y: 115, slope: 0.12 },
    ]
    const clean = buildBarsImage(width, height, bars, 3)
    const withClippedRow = buildBarsImage(width, height, bars, 3)
    addDarkRow(withClippedRow, width, height, height - 1)

    const cleanGain = normalizeImageGeometry(clean, width, height, {
      windowWidth: 50,
    }).sharpnessGain
    const clippedGain = normalizeImageGeometry(withClippedRow, width, height, {
      windowWidth: 50,
    }).sharpnessGain

    // Replicating the dark row outside the raster used to add a sharp artificial
    // peak to the sheared projection and inflate the gain well beyond the clean
    // page's. The gain must stay essentially the same as without the row.
    expect(clippedGain).toBeCloseTo(cleanGain, 1)
  })

  it('leaves a straight page with a clipped dark frame untouched', () => {
    const width = 300
    const height = 200
    const data = buildBarsImage(
      width,
      height,
      [
        { y: 45, slope: 0 },
        { y: 115, slope: 0 },
      ],
      3,
    )
    addDarkRow(data, width, height, height - 1)
    const original = Uint8ClampedArray.from(data)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(Array.from(data)).toEqual(Array.from(original))
  })

  it('corrects the visible lines of a page whose content is clipped at the boundary', () => {
    const width = 400
    const height = 200
    const bars: readonly BarSpec[] = [
      { y: 60, slope: 0.1 },
      { y: 140, slope: 0.1 },
    ]
    const data = buildBarsImage(width, height, bars, 4)
    // A content row cut by the bottom edge: only the visible lines above the
    // boundary may be corrected, nothing is reconstructed below it.
    addDarkRow(data, width, height, height - 1)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(true)
    for (const bar of bars) {
      expect(
        spread(darkestRows(data, width, bar.y - 25, bar.y + 25)),
        `row ${bar.y}`,
      ).toBeLessThanOrEqual(3)
    }
  })

  it('still corrects slanted text above a UI frame at the bottom', () => {
    const width = 600
    const height = 600
    const bars: readonly BarSpec[] = [
      { y: 100, slope: 0.1 },
      { y: 300, slope: 0.1 },
      { y: 500, slope: 0.1 },
    ]
    const data = buildBarsImage(width, height, bars, 5)
    for (let y = 570; y <= 585; y += 1) {
      addDarkRow(data, width, height, y)
    }

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(true)
    for (const bar of bars) {
      expect(
        spread(darkestRows(data, width, bar.y - 30, bar.y + 30)),
        `row ${bar.y}`,
      ).toBeLessThanOrEqual(3)
    }
  })
})

describe('normalizeImageGeometry candidate comparison', () => {
  it('measures every candidate gain on the same common row range', () => {
    const width = 1000
    const height = 1000
    const barYs = Array.from({ length: 16 }, (_value, index) => 40 + index * 60)
    const data = buildCurvedPage(width, height, barYs, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(true)
    const measured = (result.candidates ?? []).filter(
      (candidate) => candidate.sharpnessGain !== null,
    )
    expect(measured.length).toBeGreaterThanOrEqual(2)
    // Both the straight and the curved candidate are scored, and the selected
    // one is the candidate with the highest gain.
    const gains = measured.map((candidate) => candidate.sharpnessGain ?? Number.NEGATIVE_INFINITY)
    const selected = result.candidates?.find((candidate) => candidate.selected)
    expect(selected?.sharpnessGain).toBeCloseTo(Math.max(...gains), 9)
  })

  it('rejects a candidate that would smear an informative band', () => {
    // Two slanted text lines the model fits well, plus a long horizontal line in
    // the bottom third. The global gain is positive, but applying the shear
    // would smear that bottom line, so the guard must reject the candidate.
    const width = 600
    const height = 600
    const data = buildBarsImage(
      width,
      height,
      [
        { y: 100, slope: 0.1 },
        { y: 300, slope: 0.1 },
        { y: 520, slope: 0 },
      ],
      5,
    )

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(false)
    expect(result.reason).toBe('no candidate model passed the guards')
    const rejected = result.candidates?.find(
      (candidate) => candidate.reason === 'correction would degrade an informative band',
    )
    expect(rejected).toBeDefined()
    expect(rejected?.selected).toBe(false)
  })
})

describe('normalizeImageGeometry diagnostics', () => {
  it('reports a linear model whose knots reconstruct the fitted correction', () => {
    const width = 300
    const height = 160
    const data = buildBarsImage(width, height, DESKEW_BARS, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(true)
    expect(result.modelKind).toBe('linear')
    expect(result.model?.kind).toBe('linear')
    // A plain rotation is summarized exactly by a two-knot straight line.
    const knots = result.model?.knots ?? []
    expect(knots.length).toBe(2)
    const first = knots[0]
    const last = knots[knots.length - 1]
    expect(first?.y).toBe(0)
    expect(last?.y).toBe(height - 1)
    expect(result.model?.intercept).toBeCloseTo(first?.skew ?? 0, 9)
    // The summary slope is the chord between the two extreme knots.
    const expectedSlope = ((last?.skew ?? 0) - (first?.skew ?? 0)) / (height - 1)
    expect(result.model?.slope).toBeCloseTo(expectedSlope, 9)
    // Traces and inliers describe how the model was fitted.
    expect(result.traceCount).toBeGreaterThanOrEqual(2)
    expect(result.inlierCount).toBe(result.traceCount)
    expect(result.rowRange).not.toBeNull()
    // The selected candidate is marked and carries no rejection reason.
    const selected = result.candidates?.find((candidate) => candidate.selected)
    expect(selected?.kind).toBe('linear')
    expect(selected?.sharpnessGain).not.toBeNull()
    expect(selected?.reason).toBeNull()
    expect(result.reason).toBeNull()
    // The remap-quality details are available for the applied correction.
    expect(result.outsideRasterFraction).not.toBeNull()
    expect(result.bandGains).toHaveLength(3)
  })

  it('reports a piecewise model with all of its knots and a chord summary', () => {
    const width = 1000
    const height = 1000
    const barYs = Array.from({ length: 16 }, (_value, index) => 40 + index * 60)
    const data = buildCurvedPage(width, height, barYs, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(true)
    expect(result.modelKind).toBe('piecewise')
    expect(result.model?.kind).toBe('piecewise')
    // The full curved model is recoverable, not only its endpoints.
    const knots = result.model?.knots ?? []
    expect(knots.length).toBeGreaterThan(2)
    const first = knots[0]
    const last = knots[knots.length - 1]
    expect(first?.y).toBe(0)
    expect(last?.y).toBe(height - 1)
    expect(result.model?.intercept).toBeCloseTo(first?.skew ?? 0, 9)
    const expectedSlope = ((last?.skew ?? 0) - (first?.skew ?? 0)) / (height - 1)
    expect(result.model?.slope).toBeCloseTo(expectedSlope, 9)
    // The candidates record which models were checked and which won.
    const kinds = result.candidates?.map((candidate) => candidate.kind) ?? []
    expect(kinds).toContain('piecewise')
    const selected = result.candidates?.find((candidate) => candidate.selected)
    expect(selected?.kind).toBe('piecewise')
  })

  it('explains that a straight page was skipped because the skew is below the minimum', () => {
    const width = 300
    const height = 160
    const bars: readonly BarSpec[] = [
      { y: 45, slope: 0 },
      { y: 115, slope: 0 },
    ]
    const data = buildBarsImage(width, height, bars, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(result.reason).toBe('estimated skew below the minimum angle')
    // The checked candidate is recorded with its rejection reason and without a
    // fabricated gain.
    expect(result.candidates?.length).toBeGreaterThanOrEqual(1)
    expect(result.candidates?.[0]?.sharpnessGain).toBeNull()
    expect(result.candidates?.[0]?.selected).toBe(false)
    expect(result.candidates?.[0]?.reason).toBe('estimated skew below the minimum angle')
    // No remap ran, so the remap-quality details stay unknown rather than zero.
    expect(result.outsideRasterFraction).toBeNull()
    expect(result.bandGains).toBeNull()
  })

  it('explains that a blank page carried no traceable text line', () => {
    const width = 200
    const height = 120
    const data = new Uint8ClampedArray(width * height * 4).fill(255)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(result.modelKind).toBe('none')
    expect(result.traceCount).toBe(0)
    expect(result.inlierCount).toBeNull()
    expect(result.reason).toBe('fewer than two text lines could be traced')
    expect(result.candidates).toEqual([])
  })
})

describe('normalizeImageGeometry diagnostic contract', () => {
  it('separates the trace range from the score range and reports the window width', () => {
    const width = 300
    const height = 160
    const data = buildBarsImage(width, height, DESKEW_BARS, 5)

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(true)
    // The window width is the one actually used to trace the lines, in source
    // raster pixels, so it is independent of the engine upscale.
    expect(result.windowWidth).toBe(50)
    // The trace range and the score range are reported separately: the score
    // range removes the boundary margin the remap needs, so it is a strict
    // sub-range of the page and starts exactly at the margin.
    expect(result.margin).not.toBeNull()
    expect(result.margin).toBeGreaterThan(0)
    expect(result.scoreRange).toEqual({
      fromInclusive: result.margin,
      toExclusive: height - (result.margin ?? 0),
    })
    expect(result.rowRange).not.toBeNull()
    // The trace range is a range of trace coordinates, not of the score range:
    // it stays inside the page and is not forced to the margin.
    expect(result.rowRange?.from).toBeGreaterThanOrEqual(0)
    expect(result.rowRange?.to).toBeLessThanOrEqual(height - 1)
  })

  it('marks a best candidate rejected by the threshold as not applied and keeps its band gains', () => {
    const width = 600
    const height = 400
    // A skew above the minimum angle whose gain stays below the threshold, so
    // the best model is measured but not applied.
    const data = buildBarsImage(
      width,
      height,
      [
        { y: 120, slope: 0.008 },
        { y: 280, slope: 0.008 },
      ],
      6,
    )

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 50 })

    expect(result.applied).toBe(false)
    expect(result.reason).toBe(
      'best model did not raise the row-projection sharpness above the threshold',
    )
    // The fitted model and the best gain are still reported.
    expect(result.model).not.toBeNull()
    expect(result.sharpnessGain).toBeGreaterThan(0)
    expect(result.sharpnessGain).toBeLessThan(result.threshold)
    const candidate = result.candidates?.[0]
    expect(candidate).toBeDefined()
    // The winner is the best candidate but is never marked as applied.
    expect(candidate?.best).toBe(true)
    expect(candidate?.selected).toBe(false)
    expect(candidate?.sharpnessGain).not.toBeNull()
    expect(candidate?.reason).toBe(
      'best model did not raise the row-projection sharpness above the threshold',
    )
    // The per-band gain is measured even though nothing was applied, so a
    // potential band degradation stays visible.
    expect(candidate?.bandGains).not.toBeNull()
    expect(candidate?.bandGains).toHaveLength(3)
    expect(result.bandGains).toHaveLength(3)
    // No remap ran, so the actual outside-raster fraction stays unknown.
    expect(result.outsideRasterFraction).toBeNull()
  })

  it('reports the per-band gain of a candidate rejected by a band guard', () => {
    const width = 600
    const height = 600
    const data = buildBarsImage(
      width,
      height,
      [
        { y: 100, slope: 0.1 },
        { y: 300, slope: 0.1 },
        { y: 520, slope: 0 },
      ],
      5,
    )

    const result = normalizeImageGeometry(data, width, height, { windowWidth: 100 })

    expect(result.applied).toBe(false)
    const rejected = result.candidates?.find(
      (candidate) => candidate.reason === 'correction would degrade an informative band',
    )
    expect(rejected).toBeDefined()
    expect(rejected?.selected).toBe(false)
    // A candidate rejected by the band guard can still be the best measured
    // candidate: `best` is the winner of the evaluation, which is a different
    // notion from the candidate that is actually applied (`selected`).
    expect(rejected?.best).toBe(true)
    expect(rejected?.bandGains).not.toBeNull()
    expect(rejected?.bandGains).toHaveLength(3)
  })

  it('records a non-monotonic candidate without a fabricated gain or band gains', () => {
    const width = 180
    const height = 240
    // A page whose top half slopes one way and bottom half the other needs a
    // piecewise model that folds the rows; the candidate must be rejected.
    const data = buildBarsImage(
      width,
      height,
      [
        { y: 40, slope: 0.5 },
        { y: 70, slope: 0.5 },
        { y: 170, slope: -0.5 },
        { y: 200, slope: -0.5 },
      ],
      4,
    )

    const result = normalizeImageGeometry(data, width, height, {
      windowWidth: 24,
      maxAngleDeg: 30,
    })

    expect(result.applied).toBe(false)
    const nonMonotonic = result.candidates?.find(
      (candidate) =>
        candidate.reason === 'remap geometry is not monotonic and would duplicate rows',
    )
    expect(nonMonotonic).toBeDefined()
    expect(nonMonotonic?.kind).toBe('piecewise')
    expect(nonMonotonic?.selected).toBe(false)
    expect(nonMonotonic?.best).toBe(false)
    expect(nonMonotonic?.sharpnessGain).toBeNull()
    expect(nonMonotonic?.bandGains).toBeNull()
  })
})

describe('preprocessImageForOCR geometry normalization', () => {
  it('normalizes the geometry of a slanted page before binarization', async () => {
    const width = 300
    const height = 160
    const pixels = Array.from(buildBarsImage(width, height, DESKEW_BARS, 5))
    const raster = installFakeCanvas({ sourceWidth: width, sourceHeight: height, pixels })

    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'none',
      deskewWindowWidth: 50,
    })

    expect(result.preprocessed).toBe(true)
    expect(result.deskew?.applied).toBe(true)
    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(spread(darkestRows(data, width, 10, 70))).toBeLessThanOrEqual(2)
  })

  it('keeps the original geometry when deskew is disabled', async () => {
    const width = 300
    const height = 160
    const pixels = Array.from(buildBarsImage(width, height, DESKEW_BARS, 5))
    const raster = installFakeCanvas({ sourceWidth: width, sourceHeight: height, pixels })

    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      maxScale: 1,
      binarization: 'none',
      deskew: false,
    })

    expect(result.deskew?.applied).toBe(false)
    const data = raster.lastImageData?.data ?? new Uint8ClampedArray()
    expect(spread(darkestRows(data, width, 10, 70))).toBeGreaterThan(10)
  })
})

/** Final raster allocated by a preprocessing run: the last canvas created. */
function finalInstance(raster: FakeRaster): FakeCanvasInstance {
  const instance = raster.instances[raster.instances.length - 1]
  if (!instance) {
    throw new Error('no raster was allocated')
  }
  return instance
}

/** Run preprocessing for a set of source pixels at a fixed scale. */
async function runAtScale(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  scale: number,
  extra: ImagePreprocessOptions = {},
): Promise<{ result: PreprocessedImage; raster: FakeRaster }> {
  const raster = installFakeCanvas({
    sourceWidth: width,
    sourceHeight: height,
    pixels: Array.from(pixels),
  })
  const result = await preprocessImageForOCR(ORIGINAL, {
    enabled: true,
    scale,
    binarization: 'none',
    deskewWindowWidth: 50,
    ...extra,
  })
  return { result, raster }
}

/** Extract the luminance channel of an RGBA buffer as a plain array. */
function luminanceChannel(data: Uint8ClampedArray): number[] {
  const values: number[] = []
  for (let index = 0; index < data.length; index += 4) {
    values.push(data[index] ?? 0)
  }
  return values
}

describe('preprocessImageForOCR scale-independent geometry', () => {
  it('estimates the same geometry at scale 1 and scale 2 and upscales the deskewed raster', async () => {
    const width = 600
    const height = 400
    const pixels = buildBarsImage(
      width,
      height,
      [
        { y: 120, slope: 0.1 },
        { y: 280, slope: 0.1 },
      ],
      6,
    )

    const one = await runAtScale(pixels, width, height, 1)
    const two = await runAtScale(pixels, width, height, 2)

    // Both runs estimate the geometry on the decoded source raster, so the
    // canonical canvas always has the source dimensions.
    expect(one.raster.instances[0]?.width).toBe(width)
    expect(one.raster.instances[0]?.height).toBe(height)
    expect(two.raster.instances[0]?.width).toBe(width)
    expect(two.raster.instances[0]?.height).toBe(height)

    // The decision, the model and the gain are identical across the scales.
    expect(one.result.deskew?.applied).toBe(true)
    expect(two.result.deskew?.applied).toBe(true)
    expect(two.result.deskew?.modelKind).toBe(one.result.deskew?.modelKind)
    expect(two.result.deskew?.reason).toBe(one.result.deskew?.reason)
    expect(two.result.deskew?.angleDeg).toBeCloseTo(one.result.deskew?.angleDeg ?? 0, 9)
    expect(two.result.deskew?.sharpnessGain).toBeCloseTo(one.result.deskew?.sharpnessGain ?? 0, 9)
    expect(two.result.deskew?.model?.knots).toEqual(one.result.deskew?.model?.knots)

    // scale=1 reuses the canonical canvas; scale=2 allocates exactly one more.
    expect(one.raster.instances).toHaveLength(1)
    expect(one.raster.drawCalls).toHaveLength(1)
    expect(one.raster.drawCalls[0]?.sourceKind).toBe('bitmap')
    expect(two.raster.instances).toHaveLength(2)
    expect(two.raster.drawCalls).toHaveLength(2)

    // The second raster is drawn from the canonical canvas, not from a
    // re-decoded PNG, and doubles the source dimensions.
    const final = finalInstance(two.raster)
    expect(final.width).toBe(width * 2)
    expect(final.height).toBe(height * 2)
    const lastDraw = two.raster.drawCalls[1]
    expect(lastDraw?.sourceKind).toBe('canvas')
    expect(lastDraw?.sourceWidth).toBe(width)
    expect(lastDraw?.sourceHeight).toBe(height)
    expect(lastDraw?.dw).toBe(width * 2)
    expect(lastDraw?.dh).toBe(height * 2)

    // The pixels handed to the engine are actually straightened: the bars are
    // horizontal in both outputs, only their scale differs.
    const oneFinal = finalInstance(one.raster)
    expect(spread(darkestRows(oneFinal.pixels, width, 60, 180))).toBeLessThanOrEqual(3)
    expect(spread(darkestRows(oneFinal.pixels, width, 220, 340))).toBeLessThanOrEqual(3)
    expect(spread(darkestRows(final.pixels, width * 2, 120, 360))).toBeLessThanOrEqual(6)
    expect(spread(darkestRows(final.pixels, width * 2, 440, 680))).toBeLessThanOrEqual(6)
  })

  it('reports the same source and analysis rasters for both engines while the output raster differs', async () => {
    const width = 600
    const height = 400
    const pixels = buildBarsImage(
      width,
      height,
      [
        { y: 120, slope: 0.1 },
        { y: 280, slope: 0.1 },
      ],
      6,
    )

    const one = await runAtScale(pixels, width, height, 1)
    const two = await runAtScale(pixels, width, height, 2)

    // The decoded input raster is the same for both engines.
    expect(one.result.sourceRaster).toEqual({ width, height })
    expect(two.result.sourceRaster).toEqual({ width, height })
    // Both engines estimate and apply the geometry on the decoded source raster,
    // so the analysis raster is identical and differs from the output raster.
    expect(one.result.analysisRaster).toEqual({ width, height })
    expect(two.result.analysisRaster).toEqual({ width, height })
    expect(one.result.outputRaster).toEqual({ width, height })
    expect(two.result.outputRaster).toEqual({ width: width * 2, height: height * 2 })
    // The window width and the score range are expressed in source raster
    // pixels, so they are identical across the engine upscale.
    expect(one.result.deskew?.windowWidth).toBe(50)
    expect(two.result.deskew?.windowWidth).toBe(50)
    expect(two.result.deskew?.scoreRange).toEqual(one.result.deskew?.scoreRange)
    expect(two.result.deskew?.margin).toBe(one.result.deskew?.margin)
    expect(two.result.deskew?.rowRange).toEqual(one.result.deskew?.rowRange)
  })

  it('rounds the output size for a fractional scale while keeping the decision', async () => {
    const width = 301
    const height = 201
    const pixels = buildBarsImage(
      width,
      height,
      [
        { y: 60, slope: 0.1 },
        { y: 140, slope: 0.1 },
      ],
      5,
    )

    const one = await runAtScale(pixels, width, height, 1)
    const half = await runAtScale(pixels, width, height, 1.5)

    expect(half.result.scale).toBe(1.5)
    expect(half.raster.instances).toHaveLength(2)
    const final = finalInstance(half.raster)
    expect(final.width).toBe(Math.round(width * 1.5))
    expect(final.height).toBe(Math.round(height * 1.5))
    expect(final.width).not.toBe(width * 1.5)

    expect(half.result.deskew?.applied).toBe(one.result.deskew?.applied)
    expect(half.result.deskew?.modelKind).toBe(one.result.deskew?.modelKind)
    expect(half.result.deskew?.reason).toBe(one.result.deskew?.reason)
    expect(half.result.deskew?.angleDeg).toBeCloseTo(one.result.deskew?.angleDeg ?? 0, 9)
  })

  it('keeps the same guard decision across scales for straight, empty, noisy and framed pages', async () => {
    const width = 400
    const height = 260

    const noisy = new Uint8ClampedArray(width * height * 4).fill(255)
    addSpeckle(noisy, 0.01, 7)

    const framed = buildBarsImage(
      width,
      height,
      [
        { y: 60, slope: 0.1 },
        { y: 140, slope: 0.1 },
      ],
      4,
    )
    addDarkRow(framed, width, height, height - 1)

    const scenarios: readonly { readonly name: string; readonly pixels: Uint8ClampedArray }[] = [
      {
        name: 'straight',
        pixels: buildBarsImage(
          width,
          height,
          [
            { y: 80, slope: 0 },
            { y: 180, slope: 0 },
          ],
          5,
        ),
      },
      { name: 'empty', pixels: new Uint8ClampedArray(width * height * 4).fill(255) },
      { name: 'noisy', pixels: noisy },
      { name: 'framed', pixels: framed },
    ]

    for (const scenario of scenarios) {
      const one = await runAtScale(scenario.pixels, width, height, 1)
      const two = await runAtScale(scenario.pixels, width, height, 2)

      expect(two.result.deskew?.applied, scenario.name).toBe(one.result.deskew?.applied)
      expect(two.result.deskew?.modelKind, scenario.name).toBe(one.result.deskew?.modelKind)
      expect(two.result.deskew?.reason, scenario.name).toBe(one.result.deskew?.reason)
      expect(two.result.deskew?.angleDeg ?? 0, scenario.name).toBeCloseTo(
        one.result.deskew?.angleDeg ?? 0,
        9,
      )

      // Straight, empty and noisy pages must not be distorted: the geometry
      // stage leaves the source pixels untouched.
      if (scenario.name !== 'framed') {
        expect(one.result.deskew?.applied, scenario.name).toBe(false)
        expect(Array.from(finalInstance(one.raster).pixels), scenario.name).toEqual(
          Array.from(scenario.pixels),
        )
      }
    }
  })

  it('applies the same piecewise perspective correction at scale 1 and scale 2', async () => {
    const width = 1000
    const height = 1000
    const barYs = Array.from({ length: 16 }, (_value, index) => 40 + index * 60)
    const pixels = buildCurvedPage(width, height, barYs, 5)

    const one = await runAtScale(pixels, width, height, 1)
    const two = await runAtScale(pixels, width, height, 2)

    expect(one.result.deskew?.applied).toBe(true)
    expect(two.result.deskew?.applied).toBe(true)
    expect(one.result.deskew?.modelKind).toBe('piecewise')
    expect(two.result.deskew?.modelKind).toBe('piecewise')
    expect(two.result.deskew?.model?.knots).toEqual(one.result.deskew?.model?.knots)
    expect(two.result.deskew?.angleDeg).toBeCloseTo(one.result.deskew?.angleDeg ?? 0, 9)
    expect(two.result.deskew?.sharpnessGain).toBeCloseTo(one.result.deskew?.sharpnessGain ?? 0, 9)
  })

  it('binarizes the upscaled raster instead of upscaling a binary image', async () => {
    const width = 40
    const height = 20
    const pixels = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const value = Math.round((x / (width - 1)) * 255)
        const index = (y * width + x) * 4
        pixels[index] = value
        pixels[index + 1] = value
        pixels[index + 2] = value
        pixels[index + 3] = 255
      }
    }

    const raster = installFakeCanvas({
      sourceWidth: width,
      sourceHeight: height,
      pixels: Array.from(pixels),
    })
    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      scale: 2,
      binarization: 'otsu',
    })

    expect(result.scale).toBe(2)
    expect(raster.instances).toHaveLength(2)

    // The canonical raster keeps the full grayscale ramp: binarization did not
    // run in the source space.
    const canonicalValues = new Set(
      luminanceChannel(raster.instances[0]?.pixels ?? new Uint8ClampedArray()),
    )
    expect(canonicalValues.size).toBeGreaterThan(2)

    // The engine-sized raster is binarized: every pixel is black or white.
    const finalValues = new Set(luminanceChannel(finalInstance(raster).pixels))
    expect(finalValues.size).toBeGreaterThan(1)
    for (const value of finalValues) {
      expect([0, 255]).toContain(value)
    }
  })

  it('keeps the single-raster path when deskew is disabled', async () => {
    const width = 100
    const height = 50
    const raster = installFakeCanvas({ sourceWidth: width, sourceHeight: height })

    const result = await preprocessImageForOCR(ORIGINAL, {
      enabled: true,
      scale: 2,
      deskew: false,
      binarization: 'none',
    })

    expect(result.scale).toBe(2)
    expect(result.deskew?.applied).toBe(false)
    expect(result.deskew?.reason).toBe('deskew step disabled')
    // No intermediate canonical raster: the source is drawn once at the final
    // size and processed there.
    expect(raster.instances).toHaveLength(1)
    expect(raster.widths).toEqual([200])
    expect(raster.heights).toEqual([100])
    expect(raster.drawCalls).toHaveLength(1)
    expect(raster.drawCalls[0]?.sourceKind).toBe('bitmap')
    expect(raster.drawCalls[0]?.dw).toBe(200)
  })
})
