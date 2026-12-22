import { OEM, PSM, type LoggerMessage } from 'tesseract.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ImageSource } from '@/domain/image/index.ts'
import type { OCRProgress } from '@confidentscan/ocr-core'

const { createWorkerMock } = vi.hoisted(() => ({ createWorkerMock: vi.fn() }))

vi.mock('tesseract.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('tesseract.js')>()
  return { ...actual, createWorker: createWorkerMock }
})

import {
  PRODUCTION_OCR_PREPROCESS_OPTIONS,
  TESSERACT_RECOGNITION_PARAMETERS,
  TesseractEngine,
  TesseractEngineError,
} from '@/infrastructure/ocr/TesseractEngine.ts'
import { bbox, block, line, page, paragraph, word } from '../../helpers/tesseractFixtures.ts'
import { MEDICAL_PREPROCESSING_PROFILE } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'

const IMAGE: ImageSource = {
  id: 'img-1',
  name: 'scan.png',
  blob: new Blob(['x'], { type: 'image/png' }),
  width: 800,
  height: 1200,
  mimeType: 'image/png',
}

const RECOGNIZED_PAGE = page(
  [
    block(
      [
        paragraph(
          [line([word('Иванов', 93, bbox(10, 20, 70, 40))], 'Иванов', 93, bbox(10, 20, 70, 40))],
          'Иванов',
          93,
          bbox(10, 20, 70, 40),
        ),
      ],
      'Иванов',
      93,
      bbox(10, 20, 70, 40),
    ),
  ],
  'Иванов',
)

/** A page whose coordinates are expressed in a 3x upscaled raster. */
const SCALED_PAGE = page(
  [
    block(
      [
        paragraph(
          [
            line(
              [word('Иванов', 93, bbox(30, 60, 210, 120))],
              'Иванов',
              93,
              bbox(30, 60, 210, 120),
            ),
          ],
          'Иванов',
          93,
          bbox(30, 60, 210, 120),
        ),
      ],
      'Иванов',
      93,
      bbox(30, 60, 210, 120),
    ),
  ],
  'Иванов',
)

/** A page whose coordinates are expressed in the production 2x upscaled raster. */
const PRODUCTION_SCALED_PAGE = page(
  [
    block(
      [
        paragraph(
          [line([word('Иванов', 93, bbox(20, 40, 140, 80))], 'Иванов', 93, bbox(20, 40, 140, 80))],
          'Иванов',
          93,
          bbox(20, 40, 140, 80),
        ),
      ],
      'Иванов',
      93,
      bbox(20, 40, 140, 80),
    ),
  ],
  'Иванов',
)

/** Native hierarchy expected for {@link RECOGNIZED_PAGE} and {@link SCALED_PAGE}. */
const EXPECTED_NATIVE_STRUCTURE = {
  blocks: [
    {
      id: 'native-block-0',
      text: 'Иванов',
      order: 0,
      confidence: 93,
      bounds: { x: 10, y: 20, width: 60, height: 20 },
      paragraphs: [
        {
          id: 'native-paragraph-0',
          text: 'Иванов',
          order: 0,
          confidence: 93,
          bounds: { x: 10, y: 20, width: 60, height: 20 },
          lines: [
            {
              id: 'native-line-0',
              text: 'Иванов',
              order: 0,
              confidence: 93,
              bounds: { x: 10, y: 20, width: 60, height: 20 },
            },
          ],
        },
      ],
    },
  ],
}

interface FakeWorker {
  readonly recognize: ReturnType<typeof vi.fn>
  readonly setParameters: ReturnType<typeof vi.fn>
  readonly terminate: ReturnType<typeof vi.fn>
}

/** Create a fake Tesseract.js worker recording its calls. */
function createFakeWorker(): FakeWorker {
  return {
    recognize: vi.fn(() => Promise.resolve({ jobId: 'job', data: RECOGNIZED_PAGE })),
    setParameters: vi.fn(() => Promise.resolve({ jobId: 'job', data: {} })),
    terminate: vi.fn(() => Promise.resolve()),
  }
}

/** Read the options object passed to the mocked `createWorker`. */
function createWorkerOptions(): Record<string, unknown> {
  const call = createWorkerMock.mock.calls[0] as unknown[] | undefined
  return (call?.[2] ?? {}) as Record<string, unknown>
}

/**
 * Install a fake canvas environment that reports the given intrinsic size and
 * returns the given blob when the raster is encoded.
 *
 * Args:
 *   processed: Blob returned by the fake canvas encoder.
 *   width: Intrinsic width reported by the fake decoder.
 *   height: Intrinsic height reported by the fake decoder.
 */
function stubPreprocessingCanvas(processed: Blob, width: number, height: number): void {
  stubPreprocessingCanvasWithData(
    processed,
    width,
    height,
    (dataWidth, dataHeight) => new Uint8ClampedArray(dataWidth * dataHeight * 4),
  )
}

/**
 * Install a fake canvas whose raster is produced by the given factory.
 *
 * Args:
 *   processed: Blob returned by the fake canvas encoder.
 *   width: Intrinsic width reported by the fake decoder.
 *   height: Intrinsic height reported by the fake decoder.
 *   makeData: Builds the RGBA pixels the decoder reports for the canvas.
 */
function stubPreprocessingCanvasWithData(
  processed: Blob,
  width: number,
  height: number,
  makeData: (dataWidth: number, dataHeight: number) => Uint8ClampedArray,
): void {
  class FakeOffscreenCanvas {
    readonly width: number
    readonly height: number

    constructor(canvasWidth: number, canvasHeight: number) {
      this.width = canvasWidth
      this.height = canvasHeight
    }

    getContext(type: string): unknown {
      if (type !== '2d') {
        return null
      }
      return {
        drawImage: () => undefined,
        getImageData: (_x: number, _y: number, dataWidth: number, dataHeight: number) => ({
          data: makeData(dataWidth, dataHeight),
          width: dataWidth,
          height: dataHeight,
        }),
        putImageData: () => undefined,
      }
    }

    convertToBlob(): Promise<Blob> {
      return Promise.resolve(processed)
    }
  }

  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
  vi.stubGlobal('createImageBitmap', () =>
    Promise.resolve({ width, height, close: () => undefined }),
  )
}

/**
 * Build a white RGBA raster with two dark bars slanted by a known slope.
 *
 * Args:
 *   width: Raster width in pixels.
 *   height: Raster height in pixels.
 *   barYs: Center rows of the bars at the horizontal center.
 *   slope: Slope of the bars as `dy/dx`.
 *
 * Returns:
 *   The RGBA pixels of the raster.
 */
function slantedBars(
  width: number,
  height: number,
  barYs: readonly number[],
  slope: number,
): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  const centerX = (width - 1) / 2
  const half = 2
  for (let x = 0; x < width; x += 1) {
    for (const barY of barYs) {
      const centerY = barY + slope * (x - centerX)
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

beforeEach(() => {
  createWorkerMock.mockReset()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * Preprocessing description when no canvas is available.
 *
 * Preprocessing is requested but silently degrades to the original image, so
 * the steps name the fallback rather than a real transformation.
 */
const UNAVAILABLE_PREPROCESSING = {
  applied: false,
  steps: ['preprocessing unavailable; original image used'],
  scale: 1,
  sourceRaster: null,
  analysisRaster: null,
  outputRaster: null,
  deskew: null,
  bottomInterfaceBand: {
    status: 'unavailable',
    band: null,
    reason: 'preprocessing unavailable; original image used',
  },
}

/**
 * Deskew description for the all-black raster the fake canvas returns.
 *
 * The raster carries no ink, so no text line can be traced and the deskew step
 * is skipped with an explicit reason instead of a fabricated angle.
 */
const NO_TRACE_DESKEW = {
  applied: false,
  angleDeg: 0,
  model: null,
  sharpnessGain: 0,
  threshold: 0.35,
  modelKind: 'none',
  traceCount: 0,
  inlierCount: null,
  candidates: [],
  reason: 'fewer than two text lines could be traced',
  metricVersion: 2,
  rowRange: null,
  scoreRange: null,
  margin: null,
  windowWidth: 100,
  outsideRasterFraction: null,
  bandGains: null,
}

describe('TesseractEngine.initialize', () => {
  it('creates the worker with the Russian and English models, local paths and a direct script URL', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    await new TesseractEngine().initialize()

    expect(createWorkerMock).toHaveBeenCalledWith(
      'rus+eng',
      OEM.LSTM_ONLY,
      expect.objectContaining({
        workerPath: '/tesseract/worker.min.js',
        langPath: '/tessdata',
        corePath: '/tesseract/core',
        // Tesseract.js must load the worker from `workerPath` directly. Its
        // default blob-based worker wraps the path-only URL in an
        // `importScripts` call that the browser rejects, so recognition never
        // starts unless the blob indirection is disabled.
        workerBlobURL: false,
      }),
    )
    expect(createWorkerOptions().logger).toBeTypeOf('function')
  })

  it('reports initialization progress through the callback', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockImplementation((...args: unknown[]) => {
      const options = args[2] as { logger: (message: LoggerMessage) => void }
      options.logger({
        jobId: 'job',
        status: 'initializing tesseract',
        progress: 0.5,
        userJobId: 'user',
        workerId: 'worker',
      })
      return Promise.resolve(worker)
    })

    const progress: OCRProgress[] = []
    await new TesseractEngine().initialize((value) => progress.push(value))

    expect(progress).toEqual([{ status: 'initializing', progress: 0.5 }])
  })

  it('configures the worker with the deterministic recognition parameters', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    await new TesseractEngine().initialize()

    expect(worker.setParameters).toHaveBeenCalledWith(TESSERACT_RECOGNITION_PARAMETERS)
    expect(TESSERACT_RECOGNITION_PARAMETERS).toEqual({
      tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
      preserve_interword_spaces: '1',
      user_defined_dpi: '300',
    })
  })

  it('applies the parameters before the first recognition', async () => {
    const worker = createFakeWorker()
    const calls: string[] = []
    worker.setParameters.mockImplementation(() => {
      calls.push('setParameters')
      return Promise.resolve({ jobId: 'job', data: {} })
    })
    worker.recognize.mockImplementation(() => {
      calls.push('recognize')
      return Promise.resolve({ jobId: 'job', data: RECOGNIZED_PAGE })
    })
    createWorkerMock.mockResolvedValue(worker)

    const engine = new TesseractEngine()
    await engine.initialize()
    await engine.recognize(IMAGE)

    expect(calls).toEqual(['setParameters', 'recognize'])
  })

  it('wraps a parameter failure, terminates the worker and allows a retry', async () => {
    const failing = createFakeWorker()
    failing.setParameters.mockRejectedValue(new Error('unknown parameter'))
    createWorkerMock.mockResolvedValueOnce(failing)

    const engine = new TesseractEngine()
    await expect(engine.initialize()).rejects.toMatchObject({
      code: 'initialization_failed',
    })
    expect(failing.terminate).toHaveBeenCalledTimes(1)

    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValueOnce(worker)
    await expect(engine.initialize()).resolves.toBeUndefined()
    expect(worker.setParameters).toHaveBeenCalledWith(TESSERACT_RECOGNITION_PARAMETERS)
  })

  it('wraps a worker creation failure and allows a retry', async () => {
    createWorkerMock.mockRejectedValueOnce(new Error('core unavailable'))

    const engine = new TesseractEngine()
    await expect(engine.initialize()).rejects.toMatchObject({
      code: 'initialization_failed',
    })

    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValueOnce(worker)
    await expect(engine.initialize()).resolves.toBeUndefined()
    expect(createWorkerMock).toHaveBeenCalledTimes(2)
  })

  it('does not create a second worker when already initialized', async () => {
    createWorkerMock.mockResolvedValue(createFakeWorker())

    const engine = new TesseractEngine()
    await engine.initialize()
    await engine.initialize()

    expect(createWorkerMock).toHaveBeenCalledTimes(1)
  })

  it('shares a single worker between overlapping initializations', async () => {
    createWorkerMock.mockResolvedValue(createFakeWorker())

    const engine = new TesseractEngine()
    await Promise.all([engine.initialize(), engine.initialize()])

    expect(createWorkerMock).toHaveBeenCalledTimes(1)
  })
})

describe('TesseractEngine.recognize', () => {
  it('maps the Tesseract page to an OCR document in original image coordinates', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    const engine = new TesseractEngine()
    await engine.initialize()
    const document = await engine.recognize(IMAGE)

    // `blocks` must be requested explicitly, otherwise Tesseract.js returns
    // `data.blocks === null` and the document would always have no blocks.
    expect(worker.recognize).toHaveBeenCalledWith(IMAGE.blob, {}, { blocks: true })
    expect(document).toEqual({
      imageWidth: 800,
      imageHeight: 1200,
      text: 'Иванов',
      blocks: [
        {
          id: 'block-0',
          text: 'Иванов',
          confidence: 93,
          bounds: { x: 10, y: 20, width: 60, height: 20 },
        },
      ],
      nativeStructure: EXPECTED_NATIVE_STRUCTURE,
      preprocessing: UNAVAILABLE_PREPROCESSING,
    })
  })

  it('returns an empty document for an image without recognized text', async () => {
    const worker = createFakeWorker()
    worker.recognize.mockResolvedValue({ jobId: 'job', data: page(null, '') })
    createWorkerMock.mockResolvedValue(worker)

    const engine = new TesseractEngine()
    await engine.initialize()
    const document = await engine.recognize(IMAGE)

    expect(document).toEqual({
      imageWidth: 800,
      imageHeight: 1200,
      text: '',
      blocks: [],
      nativeStructure: { blocks: [] },
      preprocessing: UNAVAILABLE_PREPROCESSING,
    })
  })

  it('requests the structured blocks output from Tesseract.js', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    const engine = new TesseractEngine()
    await engine.initialize()
    await engine.recognize(IMAGE)

    const [, options, output] = worker.recognize.mock.calls[0] as [unknown, unknown, unknown]
    expect(options).toEqual({})
    expect(output).toEqual({ blocks: true })
  })

  it('rasterizes an ImageBitmap to a blob before recognition', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    const converted = new Blob(['bitmap'], { type: 'image/png' })
    class FakeOffscreenCanvas {
      readonly width: number
      readonly height: number

      constructor(width: number, height: number) {
        this.width = width
        this.height = height
      }

      getContext(): { drawImage: () => void } {
        return { drawImage: () => undefined }
      }

      convertToBlob(): Promise<Blob> {
        return Promise.resolve(converted)
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)

    const bitmap = { width: 640, height: 480 } as unknown as ImageBitmap
    const engine = new TesseractEngine()
    await engine.initialize()
    const document = await engine.recognize(bitmap)

    expect(worker.recognize).toHaveBeenCalledWith(converted, {}, { blocks: true })
    expect(document.imageWidth).toBe(640)
    expect(document.imageHeight).toBe(480)
  })

  it('rejects an ImageBitmap with unsupported_image when no canvas is available', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    const bitmap = { width: 640, height: 480 } as unknown as ImageBitmap
    const engine = new TesseractEngine()
    await engine.initialize()

    await expect(engine.recognize(bitmap)).rejects.toMatchObject({
      code: 'unsupported_image',
    })
  })

  it('applies the production preprocessing by default and maps the 2x coordinates back', async () => {
    const worker = createFakeWorker()
    worker.recognize.mockResolvedValue({ jobId: 'job', data: PRODUCTION_SCALED_PAGE })
    createWorkerMock.mockResolvedValue(worker)

    const processed = new Blob(['processed'], { type: 'image/png' })
    stubPreprocessingCanvas(processed, 100, 50)

    const small: ImageSource = { ...IMAGE, width: 100, height: 50 }
    const engine = new TesseractEngine()
    await engine.initialize()
    const document = await engine.recognize(small)

    expect(worker.recognize).toHaveBeenCalledWith(processed, {}, { blocks: true })
    expect(document.blocks[0]?.bounds).toEqual({ x: 10, y: 20, width: 60, height: 20 })
  })

  it('exposes the production preprocessing configuration', () => {
    expect(PRODUCTION_OCR_PREPROCESS_OPTIONS).toEqual({
      enabled: true,
      scale: 2,
      binarization: 'none',
      medianFilter: false,
    })
  })

  it('preprocesses the image and maps the block coordinates back to the original', async () => {
    const worker = createFakeWorker()
    worker.recognize.mockResolvedValue({ jobId: 'job', data: SCALED_PAGE })
    createWorkerMock.mockResolvedValue(worker)

    const processed = new Blob(['processed'], { type: 'image/png' })
    stubPreprocessingCanvas(processed, 100, 50)

    const small: ImageSource = { ...IMAGE, width: 100, height: 50 }
    const engine = new TesseractEngine({
      preprocess: { enabled: true },
      preprocessingProfile: MEDICAL_PREPROCESSING_PROFILE,
    })
    await engine.initialize()
    const document = await engine.recognize(small)

    expect(worker.recognize).toHaveBeenCalledWith(processed, {}, { blocks: true })
    expect(document).toEqual({
      imageWidth: 100,
      imageHeight: 50,
      text: 'Иванов',
      blocks: [
        {
          id: 'block-0',
          text: 'Иванов',
          confidence: 93,
          bounds: { x: 10, y: 20, width: 60, height: 20 },
        },
      ],
      nativeStructure: EXPECTED_NATIVE_STRUCTURE,
      preprocessing: {
        applied: true,
        steps: ['grayscale', 'upscale x3', 'binarization otsu'],
        scale: 3,
        sourceRaster: { width: 100, height: 50 },
        analysisRaster: { width: 100, height: 50 },
        outputRaster: { width: 300, height: 150 },
        deskew: NO_TRACE_DESKEW,
        bottomInterfaceBand: {
          status: 'not-detected',
          band: null,
          reason: 'no room below the search start',
        },
      },
    })
  })

  it('attaches the applied deskew diagnostics when preprocessing runs', async () => {
    const worker = createFakeWorker()
    worker.recognize.mockResolvedValue({ jobId: 'job', data: PRODUCTION_SCALED_PAGE })
    createWorkerMock.mockResolvedValue(worker)

    const processed = new Blob(['processed'], { type: 'image/png' })
    stubPreprocessingCanvasWithData(processed, 300, 150, (dataWidth, dataHeight) =>
      slantedBars(dataWidth, dataHeight, [45, 115], 0.1),
    )

    const small: ImageSource = { ...IMAGE, width: 300, height: 150 }
    const engine = new TesseractEngine({ preprocess: { enabled: true } })
    await engine.initialize()
    const document = await engine.recognize(small)

    const preprocessing = document.preprocessing
    expect(preprocessing?.applied).toBe(true)
    expect(preprocessing?.scale).toBe(3)
    expect(preprocessing?.steps[0]).toBe('grayscale')
    expect(preprocessing?.steps[1]).toMatch(/^deskew /)
    expect(preprocessing?.steps[2]).toBe('upscale x3')
    expect(preprocessing?.deskew?.applied).toBe(true)
    expect(preprocessing?.deskew?.modelKind).toBe('linear')
    expect(preprocessing?.deskew?.model?.knots.length).toBeGreaterThanOrEqual(2)
    expect(preprocessing?.deskew?.reason).toBeNull()
    expect(preprocessing?.deskew?.outsideRasterFraction).not.toBeNull()
    expect(preprocessing?.deskew?.bandGains).toHaveLength(3)
  })

  it('recognizes the original bytes untouched when preprocessing is disabled', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    // A canvas that would otherwise replace the image bytes.
    stubPreprocessingCanvas(new Blob(['processed'], { type: 'image/png' }), 100, 50)

    const engine = new TesseractEngine({ preprocess: { enabled: false } })
    await engine.initialize()
    const document = await engine.recognize(IMAGE)

    expect(worker.recognize).toHaveBeenCalledWith(IMAGE.blob, {}, { blocks: true })
    expect(document.imageWidth).toBe(800)
    expect(document.imageHeight).toBe(1200)
    expect(document.preprocessing).toEqual({
      applied: false,
      steps: ['preprocessing disabled'],
      scale: 1,
      sourceRaster: null,
      analysisRaster: null,
      outputRaster: null,
      deskew: null,
      bottomInterfaceBand: {
        status: 'unavailable',
        band: null,
        reason: 'preprocessing disabled',
      },
    })
  })

  it('recognizes the original bytes when no preprocessing canvas is available', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)
    vi.stubGlobal('createImageBitmap', undefined)

    const engine = new TesseractEngine({ preprocess: { enabled: true } })
    await engine.initialize()
    const document = await engine.recognize(IMAGE)

    expect(worker.recognize).toHaveBeenCalledWith(IMAGE.blob, {}, { blocks: true })
    expect(document.imageWidth).toBe(800)
    expect(document.imageHeight).toBe(1200)
    expect(document.preprocessing).toEqual(UNAVAILABLE_PREPROCESSING)
  })

  it('lets a run option disable preprocessing enabled on the constructor', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    // A canvas that would otherwise replace the image bytes.
    stubPreprocessingCanvas(new Blob(['processed'], { type: 'image/png' }), 100, 50)

    const engine = new TesseractEngine({ preprocess: { enabled: true } })
    await engine.initialize()
    await engine.recognize(IMAGE, undefined, { preprocessingEnabled: false })

    expect(worker.recognize).toHaveBeenCalledWith(IMAGE.blob, {}, { blocks: true })
  })

  it('lets a run option enable preprocessing disabled on the constructor', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    const processed = new Blob(['processed'], { type: 'image/png' })
    stubPreprocessingCanvas(processed, 100, 50)

    const engine = new TesseractEngine({ preprocess: { enabled: false } })
    await engine.initialize()
    await engine.recognize(IMAGE, undefined, { preprocessingEnabled: true })

    expect(worker.recognize).toHaveBeenCalledWith(processed, {}, { blocks: true })
  })

  it('keeps the constructor mode when the run options omit it', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    // A canvas that would otherwise replace the image bytes.
    stubPreprocessingCanvas(new Blob(['processed'], { type: 'image/png' }), 100, 50)

    const engine = new TesseractEngine({ preprocess: { enabled: false } })
    await engine.initialize()
    await engine.recognize(IMAGE, undefined, {})

    expect(worker.recognize).toHaveBeenCalledWith(IMAGE.blob, {}, { blocks: true })
  })

  it('switches the preprocessing mode between runs without re-creating the worker', async () => {
    const worker = createFakeWorker()
    createWorkerMock.mockResolvedValue(worker)

    const processed = new Blob(['processed'], { type: 'image/png' })
    stubPreprocessingCanvas(processed, 100, 50)

    const engine = new TesseractEngine()
    await engine.initialize()

    await engine.recognize(IMAGE, undefined, { preprocessingEnabled: false })
    await engine.recognize(IMAGE)

    expect(createWorkerMock).toHaveBeenCalledTimes(1)
    expect(worker.recognize).toHaveBeenNthCalledWith(1, IMAGE.blob, {}, { blocks: true })
    expect(worker.recognize).toHaveBeenNthCalledWith(2, processed, {}, { blocks: true })
  })

  it('reports recognition progress through the callback', async () => {
    let logger: ((message: LoggerMessage) => void) | undefined
    const worker = createFakeWorker()
    worker.recognize.mockImplementation(() => {
      logger?.({
        jobId: 'job',
        status: 'recognizing text',
        progress: 0.25,
        userJobId: 'user',
        workerId: 'worker',
      })
      return Promise.resolve({ jobId: 'job', data: RECOGNIZED_PAGE })
    })
    createWorkerMock.mockImplementation((...args: unknown[]) => {
      logger = (args[2] as { logger: (message: LoggerMessage) => void }).logger
      return Promise.resolve(worker)
    })

    const engine = new TesseractEngine()
    await engine.initialize()
    const progress: OCRProgress[] = []
    await engine.recognize(IMAGE, (value) => progress.push(value))

    expect(progress).toEqual([{ status: 'recognizing', progress: 0.25 }])
  })

  it('rejects with a recognition_failed error when the engine is not initialized', async () => {
    const engine = new TesseractEngine()

    await expect(engine.recognize(IMAGE)).rejects.toBeInstanceOf(TesseractEngineError)
    await expect(engine.recognize(IMAGE)).rejects.toMatchObject({ code: 'recognition_failed' })
  })

  it('wraps a recognition failure into a TesseractEngineError', async () => {
    const worker = createFakeWorker()
    worker.recognize.mockRejectedValue(new Error('worker crashed'))
    createWorkerMock.mockResolvedValue(worker)

    const engine = new TesseractEngine()
    await engine.initialize()

    await expect(engine.recognize(IMAGE)).rejects.toMatchObject({ code: 'recognition_failed' })
    await expect(engine.recognize(IMAGE)).rejects.toThrow('worker crashed')
  })

  it('runs overlapping recognitions sequentially', async () => {
    const worker = createFakeWorker()
    const pending: Array<(value: { jobId: string; data: typeof RECOGNIZED_PAGE }) => void> = []
    worker.recognize.mockImplementation(
      () =>
        new Promise<{ jobId: string; data: typeof RECOGNIZED_PAGE }>((resolve) => {
          pending.push(resolve)
        }),
    )
    createWorkerMock.mockResolvedValue(worker)

    const engine = new TesseractEngine()
    await engine.initialize()

    const first = engine.recognize(IMAGE)
    const second = engine.recognize(IMAGE)

    await vi.waitFor(() => expect(worker.recognize).toHaveBeenCalledTimes(1))

    pending[0]?.({ jobId: 'job', data: RECOGNIZED_PAGE })
    await first

    await vi.waitFor(() => expect(worker.recognize).toHaveBeenCalledTimes(2))

    pending[1]?.({ jobId: 'job', data: RECOGNIZED_PAGE })
    await second
  })
})

describe('TesseractEngine.terminate', () => {
  it('releases the worker and allows a fresh initialization', async () => {
    const first = createFakeWorker()
    createWorkerMock.mockResolvedValue(first)

    const engine = new TesseractEngine()
    await engine.initialize()
    await engine.terminate()

    expect(first.terminate).toHaveBeenCalledTimes(1)

    const second = createFakeWorker()
    createWorkerMock.mockResolvedValue(second)
    await engine.initialize()

    expect(createWorkerMock).toHaveBeenCalledTimes(2)
    expect(createWorkerOptions()).toHaveProperty('logger')
  })

  it('is a no-op when the engine was never initialized', async () => {
    await expect(new TesseractEngine().terminate()).resolves.toBeUndefined()
  })
})
