import { afterEach, describe, expect, it, vi } from 'vitest'
import * as ort from 'onnxruntime-web'

import {
  PaddleOcrEngine,
  PaddleOcrEngineError,
  type PaddleOcrPreprocessImage,
  type PaddleOcrRaster,
  type PaddleOcrSession,
  type PaddleOcrTensor,
} from '@/infrastructure/ocr/PaddleOcrEngine.ts'
import {
  extractTextBoxesFromProbabilityMap,
  sortBoxesForReadingOrder,
  type PaddleOcrBox,
} from '@confidentscan/ocr-core'
import type { ImageSource } from '@/domain/image/index.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Build a `width x height` probability map with all pixels set to `value`. */
const filledMap = (width: number, height: number, value = 0): Float32Array =>
  new Float32Array(width * height).fill(value)

/** Fill an inclusive rectangle of a probability map with a value. */
const fillRect = (
  map: Float32Array,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  value: number,
): void => {
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      map[y * width + x] = value
    }
  }
}

/** Whether two axis-aligned boxes share at least one pixel. */
const overlaps = (a: PaddleOcrBox, b: PaddleOcrBox): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

describe('detector probability-map interpretation', () => {
  it('turns a high-probability rectangle into exactly one box', () => {
    const width = 16
    const height = 12
    const map = filledMap(width, height)
    fillRect(map, width, 3, 2, 9, 5, 1)

    // Unclip is exercised in its own test; disable it here to pin the raw
    // component geometry.
    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toEqual([{ x: 3, y: 2, width: 7, height: 4, score: 1 }])
  })

  it('keeps a pixel exactly on the threshold and drops one just below it', () => {
    const width = 6
    const height = 6
    const onThreshold = filledMap(width, height)
    fillRect(onThreshold, width, 1, 1, 2, 2, 0.3)
    const belowThreshold = filledMap(width, height)
    fillRect(belowThreshold, width, 1, 1, 2, 2, 0.29)

    // The box threshold is disabled so the test isolates the pixel threshold.
    expect(
      extractTextBoxesFromProbabilityMap(onThreshold, width, height, { boxThreshold: 0 }),
    ).toHaveLength(1)
    expect(
      extractTextBoxesFromProbabilityMap(belowThreshold, width, height, { boxThreshold: 0 }),
    ).toHaveLength(0)
  })

  it('honours a custom threshold instead of the DB default', () => {
    const width = 6
    const height = 6
    const map = filledMap(width, height)
    fillRect(map, width, 1, 1, 3, 3, 0.5)

    expect(
      extractTextBoxesFromProbabilityMap(map, width, height, { threshold: 0.6, boxThreshold: 0 }),
    ).toHaveLength(0)
    expect(
      extractTextBoxesFromProbabilityMap(map, width, height, { threshold: 0.4, boxThreshold: 0 }),
    ).toHaveLength(1)
  })

  it('returns no boxes for an all-zero map and for a single point', () => {
    const width = 8
    const height = 8

    expect(extractTextBoxesFromProbabilityMap(filledMap(width, height), width, height)).toEqual([])

    const single = filledMap(width, height)
    single[3 * width + 3] = 1
    expect(extractTextBoxesFromProbabilityMap(single, width, height)).toEqual([])
  })

  it('drops components thinner than the minimum size', () => {
    const width = 8
    const height = 8
    const thinLine = filledMap(width, height)
    fillRect(thinLine, width, 1, 1, 6, 1, 1)

    expect(extractTextBoxesFromProbabilityMap(thinLine, width, height)).toEqual([])
    expect(
      extractTextBoxesFromProbabilityMap(thinLine, width, height, { minSize: 1 }),
    ).toHaveLength(1)
  })

  it('keeps two separate components as two boxes instead of merging them', () => {
    const width = 12
    const height = 8
    const map = filledMap(width, height)
    fillRect(map, width, 1, 1, 3, 3, 0.9)
    // A one-pixel gap keeps the second component 8-connected-disjoint.
    fillRect(map, width, 5, 1, 7, 3, 0.8)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(2)
    expect(boxes.some((box) => overlaps(box, boxes[0] ?? box) && box !== boxes[0])).toBe(false)
    expect(boxes[0]?.x).toBe(1)
    expect(boxes[1]?.x).toBe(5)
  })

  it('keeps a component that touches the map border at the border', () => {
    const width = 10
    const height = 10
    const map = filledMap(width, height)
    fillRect(map, width, 0, 0, 3, 2, 1)
    fillRect(map, width, 7, 8, 9, 9, 1)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { unclipRatio: 0 })

    expect(boxes).toHaveLength(2)
    const topLeft = boxes.find((box) => box.x === 0)
    const bottomRight = boxes.find((box) => box.y === 8)
    expect(topLeft).toMatchObject({ x: 0, y: 0, width: 4, height: 3 })
    expect(bottomRight).toMatchObject({ x: 7, y: 8, width: 3, height: 2 })
  })

  it('keeps disjoint non-convex components as non-overlapping boxes', () => {
    // The DB map is reduced to axis-aligned bounding boxes; two components that
    // are 8-connected-disjoint can still have bounding boxes that intersect when
    // at least one of them is not convex. The post-processing trims the stacked
    // overlap after `unclip`, so the two boxes stay separate instead of merging
    // into one region.
    const width = 6
    const height = 6
    const map = filledMap(width, height)
    // An L-shaped component with a 3x3 bounding box.
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [2, 0],
      [0, 1],
      [0, 2],
    ] as const) {
      map[y * width + x] = 1
    }
    // A 2x2 component whose pixels are disjoint from the L but whose bounding
    // box falls inside the L's bounding box.
    for (const [x, y] of [
      [2, 2],
      [3, 2],
      [2, 3],
      [3, 3],
    ] as const) {
      map[y * width + x] = 1
    }

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height)

    expect(boxes).toHaveLength(2)
    const [first, second] = boxes
    expect(first && second && overlaps(first, second)).toBe(false)
  })

  it('limits the number of boxes to maxBoxes, keeping the highest scores', () => {
    const width = 10
    const height = 10
    const map = filledMap(width, height)
    fillRect(map, width, 0, 0, 1, 1, 0.9)
    fillRect(map, width, 4, 0, 5, 1, 0.8)
    fillRect(map, width, 8, 0, 9, 1, 0.7)

    const boxes = extractTextBoxesFromProbabilityMap(map, width, height, { maxBoxes: 2 })

    expect(boxes).toHaveLength(2)
    expect(boxes[0]?.score).toBeCloseTo(0.9)
    expect(boxes[1]?.score).toBeCloseTo(0.8)
  })

  it('orders boxes top to bottom and left to right within a row', () => {
    const boxes: PaddleOcrBox[] = [
      { x: 100, y: 0, width: 20, height: 10, score: 1 },
      { x: 0, y: 1, width: 20, height: 10, score: 1 },
      { x: 0, y: 50, width: 20, height: 10, score: 1 },
    ]

    expect(sortBoxesForReadingOrder(boxes).map((box) => [box.x, box.y])).toEqual([
      [0, 1],
      [100, 0],
      [0, 50],
    ])
  })
})

/** Detector session returning a fixed probability map and recording the feed. */
const detectorSession = (
  output: PaddleOcrTensor,
  capture: { dims?: readonly number[]; data?: Float32Array } = {},
): PaddleOcrSession => ({
  inputNames: ['x'],
  outputNames: ['sigmoid_0.tmp_0'],
  run: (feeds) => {
    const tensor = feeds['x'] as ort.Tensor
    capture.dims = tensor.dims
    capture.data = tensor.data as Float32Array
    return Promise.resolve({ 'sigmoid_0.tmp_0': output })
  },
  release: () => Promise.resolve(),
})

/** Detector session whose map does not match its declared dimensions. */
const malformedDetectorSession = (): PaddleOcrSession => ({
  inputNames: ['x'],
  outputNames: ['sigmoid_0.tmp_0'],
  run: () =>
    Promise.resolve({
      'sigmoid_0.tmp_0': { data: new Float32Array(4), dims: [1, 1, 4, 4] },
    }),
  release: () => Promise.resolve(),
})

/**
 * Recognizer session emitting the dictionary character `а` (class 1).
 *
 * The recognizer emits one class per dictionary character plus the CTC blank,
 * so a four-character dictionary needs five classes for the engine's
 * dictionary validation to pass.
 */
const charRecognizerSession = (): PaddleOcrSession => ({
  inputNames: ['x'],
  outputNames: ['softmax_0.tmp_0'],
  run: () =>
    Promise.resolve({
      'softmax_0.tmp_0': {
        data: new Float32Array([0.05, 0.9, 0.03, 0.02, 0.01]),
        dims: [1, 1, 5],
      },
    }),
  release: () => Promise.resolve(),
})

/** Raster accessor returning the given page pixels and zeroed crops. */
const rasterReturning = (page: Uint8ClampedArray): PaddleOcrRaster => ({
  page: () => Promise.resolve(page),
  crop: (_image, _box, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
})

/** Install the origin fetches the engine performs during initialization. */
const stubDictionaryFetch = (): void => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\nб\nв\n') }),
    ),
  )
}

const wasmBinaryLoader = (): Promise<ArrayBuffer> => Promise.resolve(new ArrayBuffer(8))

/** Build an engine that wires the given detector, recognizer and preprocessing. */
const engineWith = (
  detector: PaddleOcrSession,
  raster: PaddleOcrRaster,
  options: { recognizer?: PaddleOcrSession; preprocessImage?: PaddleOcrPreprocessImage } = {},
): PaddleOcrEngine =>
  new PaddleOcrEngine({
    sessionFactory: (_path, role) =>
      Promise.resolve(
        role === 'detector' ? detector : (options.recognizer ?? charRecognizerSession()),
      ),
    raster,
    wasmBinaryLoader,
    ...(options.preprocessImage ? { preprocessImage: options.preprocessImage } : {}),
  })

/** Build an `ImageSource` backed by the given encoded bytes. */
const imageSource = (blob: Blob, width: number, height: number): ImageSource => ({
  id: 'img-1',
  name: 'image1.jpg',
  blob,
  width,
  height,
  mimeType: 'image/jpeg',
})

/** Preprocessing that hands the original bytes back unchanged. */
const skipPreprocess: PaddleOcrPreprocessImage = (blob) =>
  Promise.resolve({ blob, scale: 1, preprocessed: false })

describe('detector input tensor and coordinate mapping', () => {
  it('feeds a normalized [1, 3, H, W] tensor sized from the preprocessed working image', async () => {
    const capture: { dims?: readonly number[]; data?: Float32Array } = {}
    const detector = detectorSession({ data: filledMap(2, 2, 1), dims: [1, 1, 2, 2] }, capture)
    const preprocessedBlob = new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' })
    // Explicit preprocessing: a 100x50 page is upscaled x2 to a 200x100 working
    // image, whose detector input is rounded up to 224x128 (both sides to a
    // multiple of 32). Relying on the environment to skip preprocessing would
    // make the assertion below meaningless and environment-fragile.
    const preprocessImage: PaddleOcrPreprocessImage = (blob, options) =>
      options.enabled
        ? Promise.resolve({ blob: preprocessedBlob, scale: 2, preprocessed: true })
        : Promise.resolve({ blob, scale: 1, preprocessed: false })

    const pixels = new Uint8ClampedArray(224 * 128 * 4)
    pixels[0] = 255 // red channel of the first pixel
    const engine = engineWith(detector, rasterReturning(pixels), { preprocessImage })
    stubDictionaryFetch()
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' }), 100, 50),
    )

    expect(capture.dims).toEqual([1, 3, 128, 224])
    expect(capture.data).toBeInstanceOf(Float32Array)
    expect(capture.data).toHaveLength(3 * 128 * 224)
    // Channel-planar ImageNet normalization of the first pixel (R=255, G=0, B=0).
    const pixelCount = 128 * 224
    expect(capture.data?.[0]).toBeCloseTo((255 / 255 - 0.485) / 0.229)
    expect(capture.data?.[pixelCount]).toBeCloseTo((0 - 0.456) / 0.224)
    expect(capture.data?.[2 * pixelCount]).toBeCloseTo((0 - 0.406) / 0.225)
    // The box is mapped from the 200x100 working image back to the 100x50 upload,
    // exercising the `working.scale !== 1` remap.
    expect(document.imageWidth).toBe(100)
    expect(document.imageHeight).toBe(50)
    expect(document.blocks[0]?.bounds).toEqual({ x: 0, y: 0, width: 100, height: 50 })
  })

  it('caps the detector input longest side at 1600 for large pages', async () => {
    const capture: { dims?: readonly number[]; data?: Float32Array } = {}
    const detector = detectorSession({ data: filledMap(2, 2, 1), dims: [1, 1, 2, 2] }, capture)
    // Keep preprocessing explicit (and skipped) so the source size is used as-is.
    const preprocessImage: PaddleOcrPreprocessImage = (blob) =>
      Promise.resolve({ blob, scale: 1, preprocessed: false })

    const pixels = new Uint8ClampedArray(1600 * 800 * 4)
    const engine = engineWith(detector, rasterReturning(pixels), { preprocessImage })
    stubDictionaryFetch()
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }), 2000, 1000),
    )

    // 2000x1000 -> longest side capped to 1600, both sides to a multiple of 32.
    expect(capture.dims).toEqual([1, 3, 800, 1600])
  })

  it('maps a downsampled probability map back to the source image', async () => {
    // The DB detector can emit a map coarser than its input; a 640x320 page with
    // a 160x80 map must still yield boxes in the source coordinate system.
    const mapWidth = 160
    const mapHeight = 80
    const map = filledMap(mapWidth, mapHeight)
    fillRect(map, mapWidth, 10, 5, 29, 14, 0.95)
    const detector = detectorSession({ data: map, dims: [1, 1, mapHeight, mapWidth] })
    const engine = engineWith(detector, rasterReturning(new Uint8ClampedArray(640 * 320 * 4)), {
      preprocessImage: skipPreprocess,
    })
    stubDictionaryFetch()
    await engine.initialize()

    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }), 640, 320),
    )

    // The 20x10 region at (10, 5) is unclipped by d = 200 * 1.5 / 60 = 5 to
    // (5, 0, 30, 20), then scaled by 640 / 160 = 4 on both axes.
    expect(document.blocks).toHaveLength(1)
    expect(document.blocks[0]?.bounds).toEqual({ x: 20, y: 0, width: 120, height: 80 })
  })

  it('keeps every reported box inside the source image bounds', async () => {
    const mapWidth = 8
    const mapHeight = 8
    const map = filledMap(mapWidth, mapHeight)
    // A component touching the bottom-right corner of the map.
    fillRect(map, mapWidth, 6, 6, 7, 7, 1)
    const detector = detectorSession({ data: map, dims: [1, 1, mapHeight, mapWidth] })
    const engine = engineWith(detector, rasterReturning(new Uint8ClampedArray(64 * 64 * 4)), {
      preprocessImage: skipPreprocess,
    })
    stubDictionaryFetch()
    await engine.initialize()

    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }), 64, 64),
    )

    const box = document.blocks[0]?.bounds
    expect(box).toBeDefined()
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(64)
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(64)
  })
})

describe('detector failure handling', () => {
  it('reports a typed error when the detector output is absent', async () => {
    const detector: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['sigmoid_0.tmp_0'],
      run: () => Promise.resolve({}),
      release: () => Promise.resolve(),
    }
    const engine = engineWith(detector, rasterReturning(new Uint8ClampedArray(64 * 64 * 4)), {
      preprocessImage: skipPreprocess,
    })
    stubDictionaryFetch()
    await engine.initialize()

    const error = await engine
      .recognize(imageSource(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }), 64, 64))
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(PaddleOcrEngineError)
    expect((error as PaddleOcrEngineError).code).toBe('recognition_failed')
  })

  it('rejects a probability map whose length contradicts its dimensions', async () => {
    const engine = engineWith(
      malformedDetectorSession(),
      rasterReturning(new Uint8ClampedArray(64 * 64 * 4)),
      { preprocessImage: skipPreprocess },
    )
    stubDictionaryFetch()
    await engine.initialize()

    const error = await engine
      .recognize(imageSource(new Blob([new Uint8Array([1])], { type: 'image/jpeg' }), 64, 64))
      .catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(PaddleOcrEngineError)
    expect((error as PaddleOcrEngineError).code).toBe('recognition_failed')
  })
})
