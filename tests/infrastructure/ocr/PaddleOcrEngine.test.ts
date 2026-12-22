import { afterEach, describe, expect, it, vi } from 'vitest'
import * as ort from 'onnxruntime-web'

import {
  DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS,
  PaddleOcrEngine,
  PaddleOcrEngineError,
  PRODUCTION_PADDLE_OCR_PREPROCESS_OPTIONS,
  type PaddleOcrPreprocessImage,
  type PaddleOcrRaster,
  type PaddleOcrSession,
  type PaddleOcrTensor,
  type PaddleRecognizerOutputObservation,
} from '@/infrastructure/ocr/PaddleOcrEngine.ts'
import type { PaddleOcrImageSnapshot } from '@confidentscan/ocr-core'
import type { PaddleOcrBox } from '@confidentscan/ocr-core'
import { DESKEW_METRIC_VERSION } from '@confidentscan/image-processing'
import type { PipelineDiagnosticsReport } from '@/domain/diagnostics/index.ts'
import type { ImageSource } from '@/domain/image/index.ts'
import { createDiagnosisPrefixRetryStrategy } from '@/domain/ocr/DiagnosisPrefixRetryStrategy.ts'
import type {
  OCRLineSliceReader,
  OCRLineSliceResult,
  OCRRecognitionLine,
  OCRRecognizedDocumentInspectionContext,
} from '@confidentscan/ocr-core'

/** Build a fake session that always returns the given output. */
const fakeSession = (outputName: string, output: PaddleOcrTensor): PaddleOcrSession => ({
  inputNames: ['x'],
  outputNames: [outputName],
  run: () => Promise.resolve({ [outputName]: output }),
  release: () => Promise.resolve(),
})

/** Raster accessor returning an all-zero RGBA buffer of the requested size. */
const zeroRaster: PaddleOcrRaster = {
  page: (_image, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
  crop: (_image, _box, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
}

/**
 * WASM binary loader returning a tiny placeholder buffer.
 *
 * The engine fetches the ONNX Runtime WASM binary itself; tests inject this so
 * the initialization path can be exercised without downloading the real,
 * multi-megabyte runtime.
 */
const wasmBinaryLoader = vi.fn(() => Promise.resolve(new ArrayBuffer(8)))

afterEach(() => {
  vi.unstubAllGlobals()
  wasmBinaryLoader.mockClear()
  delete ort.env.wasm.wasmBinary
})

describe('PaddleOcrEngine', () => {
  it('reports a typed recognition error when used before initialization', async () => {
    const engine = new PaddleOcrEngine()
    const image = {} as unknown as ImageBitmap

    await expect(engine.recognize(image)).rejects.toMatchObject({
      name: 'PaddleOcrEngineError',
      code: 'recognition_failed',
    })
  })

  it('terminate is a no-op before initialization', async () => {
    const engine = new PaddleOcrEngine()
    await expect(engine.terminate()).resolves.toBeUndefined()
  })

  it('reports a typed initialization error when the local assets are missing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('network is unavailable'))),
    )
    const engine = new PaddleOcrEngine()

    const error = await engine.initialize().catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(PaddleOcrEngineError)
    expect((error as PaddleOcrEngineError).code).toBe('initialization_failed')
  })

  it('releases the detector session when the recognizer cannot be created', async () => {
    const release = vi.fn(() => Promise.resolve())
    const detector: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['y'],
      run: () => Promise.resolve({}),
      release,
    }
    const sessionFactory = vi.fn((_path: string, role: string) =>
      role === 'detector'
        ? Promise.resolve(detector)
        : Promise.reject(new Error('recognizer unavailable')),
    )
    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })

    await expect(engine.initialize()).rejects.toMatchObject({
      code: 'initialization_failed',
    })
    // The detector was created before the failure and must not leak.
    expect(release).toHaveBeenCalledTimes(1)
  })

  it('releases both sessions when the dictionary cannot be loaded', async () => {
    const detectorRelease = vi.fn(() => Promise.resolve())
    const recognizerRelease = vi.fn(() => Promise.resolve())
    const detector: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['y'],
      run: () => Promise.resolve({}),
      release: detectorRelease,
    }
    const recognizer: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['y'],
      run: () => Promise.resolve({}),
      release: recognizerRelease,
    }
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') })),
    )
    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })

    await expect(engine.initialize()).rejects.toMatchObject({
      code: 'initialization_failed',
    })
    expect(detectorRelease).toHaveBeenCalledTimes(1)
    expect(recognizerRelease).toHaveBeenCalledTimes(1)
  })

  it('bounds the ONNX Runtime WASM initialization with the configured timeout', async () => {
    const sessionFactory = vi.fn(() =>
      Promise.resolve(fakeSession('out', { data: new Float32Array([1, 0, 0]), dims: [1, 1, 3] })),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
    )
    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmInitTimeoutMs: 4321,
      wasmBinaryLoader,
    })

    await engine.initialize()

    expect(ort.env.wasm.initTimeout).toBe(4321)
    expect(DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS).toBeGreaterThan(0)
  })

  it('downloads the ONNX Runtime WASM binary before creating the sessions', async () => {
    const sessionFactory = vi.fn(() =>
      Promise.resolve(fakeSession('out', { data: new Float32Array([1, 0, 0]), dims: [1, 1, 3] })),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
    )
    const binary = new ArrayBuffer(16)
    const loadBinary = vi.fn(() => Promise.resolve(binary))
    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmBinaryLoader: loadBinary,
    })

    await engine.initialize()

    // The runtime binary is fetched by the engine (from the local runtime
    // directory) and handed to ONNX Runtime, so the large cold download is not
    // counted against the WASM initialization timeout.
    expect(loadBinary).toHaveBeenCalledWith(
      expect.stringContaining('ort-wasm-simd-threaded.jsep.wasm'),
    )
    expect(ort.env.wasm.wasmBinary).toBe(binary)
    expect(sessionFactory).toHaveBeenCalled()
  })

  it('completes initialization when the first WASM download is slow', async () => {
    const order: string[] = []
    const sessionFactory = vi.fn((_path: string, role: string) => {
      order.push(`session:${role}`)
      return Promise.resolve(
        fakeSession('out', { data: new Float32Array([1, 0, 0]), dims: [1, 1, 3] }),
      )
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
    )
    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      // The cold first load downloads tens of megabytes; the engine must wait
      // for it and only then create the sessions, so the download is never
      // counted against the WASM initialization timeout.
      wasmBinaryLoader: async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        order.push('binary')
        return new ArrayBuffer(8)
      },
    })

    await engine.initialize()

    expect(order).toEqual(['binary', 'session:detector', 'session:recognizer'])
  })

  it('reports a typed initialization error when the WASM binary cannot be downloaded', async () => {
    const sessionFactory = vi.fn(() =>
      Promise.resolve(fakeSession('out', { data: new Float32Array([1, 0, 0]), dims: [1, 1, 3] })),
    )
    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmBinaryLoader: () => Promise.reject(new Error('runtime missing')),
    })

    await expect(engine.initialize()).rejects.toMatchObject({
      name: 'PaddleOcrEngineError',
      code: 'initialization_failed',
    })
    // The failure happens before any session is created, so no half-initialized
    // runtime is left behind.
    expect(sessionFactory).not.toHaveBeenCalled()
  })

  it('recognizes text end-to-end through the detector and recognizer sessions', async () => {
    // Detector: a 2x2 map fully covered by text -> one box over the whole page.
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([1, 1, 1, 1]),
      dims: [1, 1, 2, 2],
    })
    // Recognizer: softmax probabilities (as the exported model already emits
    // them) for three time steps over a blank + 3-character dictionary + the
    // `use_space_char` space, i.e. five classes.
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([
        0.05, 0.9, 0.03, 0.02, 0.0, 0.1, 0.05, 0.8, 0.05, 0.0, 0.9, 0.03, 0.04, 0.03, 0.0,
      ]),
      dims: [1, 3, 5],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\nб\nв\n') }),
      ),
    )

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })
    await engine.initialize()
    const document = await engine.recognize({ width: 100, height: 50 } as unknown as ImageBitmap)

    expect(sessionFactory).toHaveBeenCalledWith(expect.any(String), 'detector')
    expect(sessionFactory).toHaveBeenCalledWith(expect.any(String), 'recognizer')
    expect(document.text).toBe('аб')
    expect(document.blocks).toHaveLength(1)
    const block = document.blocks[0]
    expect(block?.id).toBe('block-0')
    expect(block?.text).toBe('аб')
    expect(block?.bounds).toEqual({ x: 0, y: 0, width: 100, height: 50 })
    // The recognizer output is already a probability distribution; a second
    // softmax would collapse this to ~25 (1 / classCount).
    expect(block?.confidence).toBeCloseTo(85)
  })

  it('drops recognized lines whose confidence is below the threshold', async () => {
    // Detector: a 2x2 map fully covered by text -> one box over the whole page.
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([1, 1, 1, 1]),
      dims: [1, 1, 2, 2],
    })
    // Recognizer: three emitted characters, each winning with a probability of
    // 0.45, so the mean confidence is below the 0.5 threshold and the whole
    // line is treated as recognition garbage.
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([
        0.4, 0.45, 0.05, 0.05, 0.05, 0.4, 0.05, 0.45, 0.05, 0.05, 0.4, 0.05, 0.05, 0.45, 0.05,
      ]),
      dims: [1, 3, 5],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\nб\nв\n') }),
      ),
    )

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })
    await engine.initialize()
    const document = await engine.recognize({ width: 100, height: 50 } as unknown as ImageBitmap)

    expect(document.blocks).toHaveLength(0)
    expect(document.text).toBe('')
  })

  it('decodes the trailing use_space_char class into a space', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([1, 1, 1, 1]),
      dims: [1, 1, 2, 2],
    })
    // The dictionary file has a single character `а`; the recognizer appends
    // the `use_space_char` space, so class 2 must decode to a space.
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([0.05, 0.9, 0.05, 0.05, 0.05, 0.9, 0.05, 0.9, 0.05]),
      dims: [1, 3, 3],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
    )

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })
    await engine.initialize()
    const document = await engine.recognize({ width: 100, height: 50 } as unknown as ImageBitmap)

    expect(document.text).toBe('а а')
  })

  it('fails initialization with a typed error when the recognizer class count does not match the dictionary', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([1, 1, 1, 1]),
      dims: [1, 1, 2, 2],
    })
    // The dictionary (`а` plus the appended space) needs three classes, but the
    // recognizer only emits two, so decoding would be shifted by one. The
    // mismatch is detected during initialization, before any image is decoded.
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([0.05, 0.9]),
      dims: [1, 1, 2],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
    )

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })

    await expect(engine.initialize()).rejects.toMatchObject({
      name: 'PaddleOcrEngineError',
      code: 'initialization_failed',
    })
  })

  it('initializes the sessions only once across repeated calls', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([0, 0, 0, 0]),
      dims: [1, 1, 2, 2],
    })
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([1, 0, 0]),
      dims: [1, 1, 3],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    const fetchMock = vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })
    await engine.initialize()
    await engine.initialize()

    expect(sessionFactory).toHaveBeenCalledTimes(2)
    // The dictionary is fetched once and reused by the repeated `initialize`.
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('can be re-initialized after terminate', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([0, 0, 0, 0]),
      dims: [1, 1, 2, 2],
    })
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([1, 0, 0]),
      dims: [1, 1, 3],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
    )

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })
    await engine.initialize()
    await engine.terminate()
    await engine.initialize()

    expect(sessionFactory).toHaveBeenCalledTimes(4)
  })

  it('produces an empty document when the detector finds no text', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([0, 0, 0, 0]),
      dims: [1, 1, 2, 2],
    })
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([1, 0, 0]),
      dims: [1, 1, 3],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\n') })),
    )

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })
    await engine.initialize()
    const document = await engine.recognize({ width: 10, height: 10 } as unknown as ImageBitmap)

    expect(document.text).toBe('')
    expect(document.blocks).toEqual([])
    expect(document.imageWidth).toBe(10)
    expect(document.imageHeight).toBe(10)
  })

  it('recognizes a batch of images sequentially', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([1, 1, 1, 1]),
      dims: [1, 1, 2, 2],
    })
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([0.05, 0.9, 0.03, 0.02, 0.0]),
      dims: [1, 1, 5],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve('а\nб\nв\n') }),
      ),
    )

    const engine = new PaddleOcrEngine({ sessionFactory, raster: zeroRaster, wasmBinaryLoader })
    await engine.initialize()
    const documents = await Promise.all([
      engine.recognize({ width: 100, height: 50 } as unknown as ImageBitmap),
      engine.recognize({ width: 100, height: 50 } as unknown as ImageBitmap),
    ])

    expect(documents).toHaveLength(2)
    // CTC class 0 is the blank, so class index 1 maps to the first dictionary
    // character (`а`).
    expect(documents[0]?.text).toBe('а')
    expect(documents[1]?.text).toBe('а')
  })

  it('emits a pipeline diagnostic report with models, tensors, regions and crops', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()
    const modelAssetLoader = vi.fn(() => Promise.resolve(new Uint8Array([1, 2, 3, 4])))

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmBinaryLoader,
      modelAssetLoader,
      applicationVersion: '9.9.9',
      now: () => 0,
      pipelineDiagnostics: (report) => reports.push(report),
    })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1])]), 100, 50), undefined, {
      preprocessingEnabled: false,
    })

    expect(reports).toHaveLength(1)
    const report = reports[0]!
    expect(report.applicationVersion).toBe('9.9.9')
    expect(report.preprocessingEnabled).toBe(false)

    // The model identities are read and hashed through the asset loader.
    expect(modelAssetLoader).toHaveBeenCalledTimes(2)
    expect(report.models.map((model) => model.role)).toEqual(['detector', 'recognizer'])
    for (const model of report.models) {
      expect(model.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(model.byteLength).toBe(4)
    }

    expect(report.dictionary).toMatchObject({ size: 1, useSpaceChar: true })
    expect(report.dictionary?.sha256).toMatch(/^[0-9a-f]{64}$/)

    expect(report.stages.map((stage) => stage.stage)).toEqual([
      'preprocessing',
      'detection',
      'recognition',
    ])

    const detection = report.stages[1]!
    // The detector input is the page rounded up to a multiple of 32.
    expect(detection.inputs[0]?.shape).toEqual([1, 3, 64, 128])
    expect(detection.outputs[0]?.shape).toEqual([1, 1, 2, 2])
    expect(detection.regionCount).toBe(1)
    expect(detection.regions[0]).toEqual({ x: 0, y: 0, width: 100, height: 50 })
    expect(Number.isFinite(detection.inputs[0]?.mean ?? Number.NaN)).toBe(true)

    const recognition = report.stages[2]!
    expect(recognition.crops).toHaveLength(1)
    expect(recognition.crops[0]?.input.shape).toEqual([1, 3, 48, 96])
    expect(recognition.crops[0]?.output.shape).toEqual([1, 1, 3])
    expect(recognition.crops[0]?.box).toEqual({ x: 0, y: 0, width: 100, height: 50 })
  })

  it('records a warning and a null hash when a model cannot be read', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmBinaryLoader,
      modelAssetLoader: () => Promise.reject(new Error('model missing')),
      now: () => 0,
      pipelineDiagnostics: (report) => reports.push(report),
    })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1])]), 100, 50))

    const report = reports[0]!
    expect(report.models.every((model) => model.sha256 === null)).toBe(true)
    expect(report.warnings.join(' ')).toContain('model missing')
  })

  it('records the failure in the report when recognition cannot complete', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const detector: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['missing'],
      run: () => Promise.resolve({}),
      release: () => Promise.resolve(),
    }
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmBinaryLoader,
      now: () => 0,
      pipelineDiagnostics: (report) => reports.push(report),
    })
    await engine.initialize()

    await expect(
      engine.recognize(imageSource(new Blob([new Uint8Array([1])]), 100, 50)),
    ).rejects.toMatchObject({ code: 'recognition_failed' })

    expect(reports).toHaveLength(1)
    expect(reports[0]?.errors).toHaveLength(1)
    expect(reports[0]?.errors[0]).toContain('missing')
  })

  it('reports zero regions and zero crops when the detector finds no text', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const emptyDetector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([0, 0, 0, 0]),
      dims: [1, 1, 2, 2],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? emptyDetector : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmBinaryLoader,
      now: () => 0,
      pipelineDiagnostics: (report) => reports.push(report),
    })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1])]), 100, 50))

    const detection = reports[0]?.stages.find((stage) => stage.stage === 'detection')
    const recognition = reports[0]?.stages.find((stage) => stage.stage === 'recognition')
    expect(detection?.regionCount).toBe(0)
    expect(detection?.regions).toEqual([])
    expect(recognition?.crops).toEqual([])
    expect(reports[0]?.errors).toEqual([])
  })

  it('produces the same report for two runs on the same synthetic image', async () => {
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const runOnce = async (): Promise<PipelineDiagnosticsReport> => {
      const reports: PipelineDiagnosticsReport[] = []
      const engine = new PaddleOcrEngine({
        sessionFactory,
        raster: zeroRaster,
        wasmBinaryLoader,
        applicationVersion: '1.0.0',
        now: () => 0,
        pipelineDiagnostics: (report) => reports.push(report),
      })
      await engine.initialize()
      await engine.recognize(imageSource(new Blob([new Uint8Array([1, 2, 3])]), 100, 50))
      return reports[0]!
    }

    const first = await runOnce()
    const second = await runOnce()

    // Only the wall-clock timestamp may differ; every other field — models,
    // dictionary, tensor statistics, regions, crops and durations — is equal,
    // so the pipeline is reproducible on the same image.
    const withoutTimestamp = (report: PipelineDiagnosticsReport) => ({
      ...report,
      processingDate: 'fixed',
    })
    expect(withoutTimestamp(second)).toEqual(withoutTimestamp(first))
  })
})

describe('PaddleOcrEngine rotated crops', () => {
  it('crops a slanted line with a rotated, oriented recognizer input', async () => {
    const mapWidth = 20
    const mapHeight = 20
    const map = new Float32Array(mapWidth * mapHeight)
    for (let x = 2; x <= 17; x += 1) {
      const y = Math.round(0.5 * x + 2)
      for (let dy = -1; dy <= 1; dy += 1) {
        map[(y + dy) * mapWidth + x] = 1
      }
    }
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: map,
      dims: [1, 1, mapHeight, mapWidth],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : charRecognizer()),
    )
    stubDictionary()

    const crops: { box: PaddleOcrBox; width: number; height: number }[] = []
    const raster: PaddleOcrRaster = {
      page: (_image, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
      crop: (_image, box, width, height) => {
        crops.push({ box, width, height })
        return Promise.resolve(new Uint8ClampedArray(width * height * 4))
      },
    }

    const engine = new PaddleOcrEngine({ sessionFactory, raster, wasmBinaryLoader })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1, 2, 3])]), 40, 40), undefined, {
      preprocessingEnabled: false,
    })

    expect(crops).toHaveLength(1)
    const rotation = crops[0]?.box.rotation
    expect(rotation).toBeDefined()
    expect(rotation?.angle).toBeCloseTo(Math.atan(0.5), 1)
    // The recognizer input is sized from the oriented extents, not the
    // oversized bounding rectangle: height 48, width proportional to
    // length / thickness.
    expect(crops[0]?.height).toBe(48)
    expect(crops[0]?.width).toBe(
      Math.max(1, Math.round((48 * (rotation?.length ?? 0)) / (rotation?.thickness ?? 1))),
    )
  })

  it('reports the oriented geometry of a slanted line on the recognized block', async () => {
    const mapWidth = 20
    const mapHeight = 20
    const map = new Float32Array(mapWidth * mapHeight)
    for (let x = 2; x <= 17; x += 1) {
      const y = Math.round(0.5 * x + 2)
      for (let dy = -1; dy <= 1; dy += 1) {
        map[(y + dy) * mapWidth + x] = 1
      }
    }
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: map,
      dims: [1, 1, mapHeight, mapWidth],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : charRecognizer()),
    )
    stubDictionary()

    const raster: PaddleOcrRaster = {
      page: (_image, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
      crop: (_image, _box, width, height) =>
        Promise.resolve(new Uint8ClampedArray(width * height * 4)),
    }

    const engine = new PaddleOcrEngine({ sessionFactory, raster, wasmBinaryLoader })
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 40, 40),
      undefined,
      { preprocessingEnabled: false },
    )

    // The oriented geometry of the detected line reaches the domain block, so
    // the layout can recover the upright line height from it.
    const block = document.blocks[0]
    expect(block?.rotation).toBeDefined()
    expect(block?.rotation?.angle).toBeCloseTo(Math.atan(0.5), 1)
    expect(block?.rotation?.thickness ?? 0).toBeGreaterThan(0)
  })

  it('applies a rotated translate/scale/rotate transform for a slanted line', async () => {
    const operations: string[] = []
    class RecordingOffscreenCanvas {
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
          translate: (x: number, y: number) => operations.push(`translate ${x} ${y}`),
          scale: (x: number, y: number) => operations.push(`scale ${x} ${y}`),
          rotate: (angle: number) => operations.push(`rotate ${angle}`),
          drawImage: () => operations.push('drawImage'),
          getImageData: (_x: number, _y: number, width: number, height: number) => ({
            data: new Uint8ClampedArray(width * height * 4),
          }),
        }
      }
    }
    vi.stubGlobal('OffscreenCanvas', RecordingOffscreenCanvas)

    const mapWidth = 20
    const mapHeight = 20
    const map = new Float32Array(mapWidth * mapHeight)
    for (let x = 2; x <= 17; x += 1) {
      const y = Math.round(0.5 * x + 2)
      for (let dy = -1; dy <= 1; dy += 1) {
        map[(y + dy) * mapWidth + x] = 1
      }
    }
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: map,
      dims: [1, 1, mapHeight, mapWidth],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : charRecognizer()),
    )
    stubDictionary()

    // An `ImageBitmap` input is rasterized by the engine's own canvas raster, so
    // the rotated transform reaches the recording context.
    const bitmap = { width: 40, height: 40 } as unknown as ImageBitmap
    const engine = new PaddleOcrEngine({ sessionFactory, wasmBinaryLoader })
    await engine.initialize()
    await engine.recognize(bitmap)

    // The rotated crop translates to the centre, scales by the oriented size,
    // rotates by the negative baseline angle and only then draws the page.
    const rotate = operations.find((operation) => operation.startsWith('rotate'))
    expect(rotate).toBeDefined()
    expect(Number(rotate?.slice('rotate '.length))).toBeCloseTo(-Math.atan(0.5), 1)
    expect(operations.some((operation) => operation.startsWith('scale'))).toBe(true)
    expect(operations.some((operation) => operation.startsWith('translate'))).toBe(true)
  })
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

/** Detector session whose probability map is fully covered by text. */
const coveredDetector = (): PaddleOcrSession =>
  fakeSession('sigmoid_0.tmp_0', {
    data: new Float32Array([1, 1, 1, 1]),
    dims: [1, 1, 2, 2],
  })

/** Recognizer session emitting the dictionary character `а` (class 1). */
const charRecognizer = (): PaddleOcrSession =>
  fakeSession('softmax_0.tmp_0', {
    // One class per dictionary character (`а` plus the appended space) and the
    // CTC blank, so the model emits three classes and the second one wins.
    data: new Float32Array([0.05, 0.9, 0.0]),
    dims: [1, 1, 3],
  })

/**
 * Stub the origin fetches the engine performs during initialization: the
 * dictionary text and the ONNX Runtime WASM binary.
 */
const stubDictionary = (): void => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve('а\n'),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      }),
    ),
  )
}

/** Recorded raster call. */
interface RasterCall {
  readonly image: unknown
  readonly width: number
  readonly height: number
}

/**
 * Build a raster that records the images it rasterizes and returns pixels whose
 * value depends on the source: a preprocessed PNG yields `200`, anything else
 * yields `0`, so two runs with different inputs hash differently even at the
 * same size.
 */
const recordingRaster = (): {
  raster: PaddleOcrRaster
  pages: RasterCall[]
  crops: RasterCall[]
} => {
  const pages: RasterCall[] = []
  const crops: RasterCall[] = []
  const fillFor = (image: unknown): number =>
    typeof image === 'object' && image !== null && (image as ImageSource).mimeType === 'image/png'
      ? 200
      : 0
  const raster: PaddleOcrRaster = {
    page: (image, width, height) => {
      pages.push({ image, width, height })
      return Promise.resolve(new Uint8ClampedArray(width * height * 4).fill(fillFor(image)))
    },
    crop: (image, _box, width, height) => {
      crops.push({ image, width, height })
      return Promise.resolve(new Uint8ClampedArray(width * height * 4).fill(fillFor(image)))
    },
  }
  return { raster, pages, crops }
}

/**
 * Install a fake canvas environment so the real `preprocessImageForOCR` can
 * transform pixels without a browser, reporting the given source size.
 */
const installFakePreprocessCanvas = (sourceWidth: number, sourceHeight: number): void => {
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
          data: new Uint8ClampedArray(width * height * 4).fill(128),
          width,
          height,
        }),
        putImageData: () => undefined,
      }
    }

    convertToBlob(): Promise<Blob> {
      return Promise.resolve(new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' }))
    }
  }

  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas)
  vi.stubGlobal('createImageBitmap', () =>
    Promise.resolve({ width: sourceWidth, height: sourceHeight, close: () => undefined }),
  )
}

describe('PaddleOcrEngine preprocessing', () => {
  it('feeds the preprocessed image to the detector and the recognizer', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const preprocessedBlob = new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>(() =>
      Promise.resolve({ blob: preprocessedBlob, scale: 2, preprocessed: true }),
    )
    const { raster, pages, crops } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    const document = await engine.recognize(imageSource(originalBlob, 100, 50))

    expect(preprocessImage).toHaveBeenCalledWith(
      originalBlob,
      expect.objectContaining({ enabled: true }),
      undefined,
    )
    // The detector input is sized from the preprocessed image (200x100).
    expect(pages[0]?.width).toBe(224)
    expect(pages[0]?.height).toBe(128)
    expect((pages[0]?.image as ImageSource).blob).toBe(preprocessedBlob)
    expect((pages[0]?.image as ImageSource).width).toBe(200)
    expect((pages[0]?.image as ImageSource).height).toBe(100)
    // Crops are taken from the preprocessed image as well.
    expect((crops[0]?.image as ImageSource).blob).toBe(preprocessedBlob)
    // The block bounds are mapped back to the original image.
    expect(document.imageWidth).toBe(100)
    expect(document.imageHeight).toBe(50)
    expect(document.blocks[0]?.bounds).toEqual({ x: 0, y: 0, width: 100, height: 50 })
  })

  it('keeps the production detector input size by default', async () => {
    const preprocessedBlob = new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>(() =>
      Promise.resolve({ blob: preprocessedBlob, scale: 1, preprocessed: true }),
    )
    const { raster, pages } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1231, 1280))

    expect(pages[0]?.width).toBe(1248)
    expect(pages[0]?.height).toBe(1280)
  })

  it('upscales the detector input when detectorInputSizeOptions override the default', async () => {
    const preprocessedBlob = new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>(() =>
      Promise.resolve({ blob: preprocessedBlob, scale: 1, preprocessed: true }),
    )
    const { raster, pages } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster,
      preprocessImage,
      detectorInputSizeOptions: { upscaleFactor: 1.5, limitSideLength: 1920 },
    })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1231, 1280))

    expect(pages[0]?.width).toBe(1856)
    expect(pages[0]?.height).toBe(1920)
  })

  it('records the applied steps and the deskew outcome on the OCR result', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const preprocessedBlob = new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>(() =>
      Promise.resolve({
        blob: preprocessedBlob,
        scale: 2,
        preprocessed: true,
        deskew: {
          applied: true,
          angleDeg: 1.5,
          model: {
            intercept: 0.01,
            slope: 0.0002,
            kind: 'linear',
            knots: [
              { y: 0, skew: 0.01 },
              { y: 99, skew: 0.0298 },
            ],
          },
          sharpnessGain: 0.9,
          threshold: 0.5,
          modelKind: 'linear',
          traceCount: 4,
          inlierCount: 4,
          candidates: [
            {
              kind: 'linear',
              maxAngleDeg: 1.5,
              sharpnessGain: 0.9,
              best: true,
              selected: true,
              bandGains: [1.1, 0.9, 0.7],
              reason: null,
            },
          ],
          reason: null,
          metricVersion: DESKEW_METRIC_VERSION,
          rowRange: { from: 10, to: 90 },
          scoreRange: { fromInclusive: 10, toExclusive: 90 },
          margin: 10,
          windowWidth: 100,
          outsideRasterFraction: 0.02,
          bandGains: [1.1, 0.9, 0.7],
        },
      }),
    )
    const { raster } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    const document = await engine.recognize(imageSource(originalBlob, 100, 50))

    expect(document.preprocessing?.applied).toBe(true)
    expect(document.preprocessing?.scale).toBe(2)
    expect(document.preprocessing?.steps).toEqual(['grayscale', 'deskew 1.50°', 'upscale x2'])
    expect(document.preprocessing?.deskew).toEqual({
      applied: true,
      angleDeg: 1.5,
      model: {
        intercept: 0.01,
        slope: 0.0002,
        kind: 'linear',
        knots: [
          { y: 0, skew: 0.01 },
          { y: 99, skew: 0.0298 },
        ],
      },
      sharpnessGain: 0.9,
      threshold: 0.5,
      modelKind: 'linear',
      traceCount: 4,
      inlierCount: 4,
      candidates: [
        {
          kind: 'linear',
          maxAngleDeg: 1.5,
          sharpnessGain: 0.9,
          best: true,
          selected: true,
          bandGains: [1.1, 0.9, 0.7],
          reason: null,
        },
      ],
      reason: null,
      metricVersion: DESKEW_METRIC_VERSION,
      rowRange: { from: 10, to: 90 },
      scoreRange: { fromInclusive: 10, toExclusive: 90 },
      margin: 10,
      windowWidth: 100,
      outsideRasterFraction: 0.02,
      bandGains: [1.1, 0.9, 0.7],
    })
  })

  it('records that preprocessing did not change the image', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>((blob) =>
      Promise.resolve({ blob, scale: 1, preprocessed: false }),
    )
    const { raster } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    const document = await engine.recognize(imageSource(originalBlob, 100, 50), undefined, {
      preprocessingEnabled: false,
    })

    expect(document.preprocessing?.applied).toBe(false)
    expect(document.preprocessing?.steps).toEqual(['preprocessing disabled'])
    expect(document.preprocessing?.deskew).toBeNull()
  })

  it('reports a silent fallback when preprocessing is requested but cannot run', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    // The canvas is unavailable, so preprocessing degrades to the original
    // image even though it was requested. This must be distinguishable from a
    // disabled preprocessing mode.
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>((blob) =>
      Promise.resolve({ blob, scale: 1, preprocessed: false }),
    )
    const { raster } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    const document = await engine.recognize(imageSource(originalBlob, 100, 50))

    expect(document.preprocessing?.applied).toBe(false)
    expect(document.preprocessing?.steps).toEqual([
      'preprocessing unavailable; original image used',
    ])
    expect(document.preprocessing?.deskew).toBeNull()
  })

  it('recognizes the original image unchanged when preprocessing is disabled for the run', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>((blob) =>
      Promise.resolve({ blob, scale: 1, preprocessed: false }),
    )
    const { raster, pages } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    const source = imageSource(originalBlob, 100, 50)
    await engine.recognize(source, undefined, { preprocessingEnabled: false })

    expect(preprocessImage).toHaveBeenCalledWith(
      originalBlob,
      expect.objectContaining({ enabled: false }),
      undefined,
    )
    // The original image is rasterized unchanged (100x50 -> 128x64 detector input).
    expect(pages[0]?.image).toBe(source)
    expect(pages[0]?.width).toBe(128)
    expect(pages[0]?.height).toBe(64)
  })

  it('lets the per-run mode override the constructor mode', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>((blob) =>
      Promise.resolve({ blob, scale: 1, preprocessed: false }),
    )
    const { raster } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster,
      preprocessImage,
      preprocess: { enabled: false },
    })
    await engine.initialize()
    await engine.recognize(imageSource(originalBlob, 100, 50), undefined, {
      preprocessingEnabled: true,
    })

    expect(preprocessImage).toHaveBeenCalledWith(
      originalBlob,
      expect.objectContaining({ enabled: true }),
      undefined,
    )
  })

  it('skips preprocessing when the input cannot be encoded', async () => {
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>()
    const { raster, pages } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    const bitmap = { width: 100, height: 50 } as unknown as ImageBitmap
    await engine.recognize(bitmap)

    // Without a canvas the bitmap cannot be encoded, so preprocessing is
    // skipped and the original bitmap is rasterized unchanged.
    expect(preprocessImage).not.toHaveBeenCalled()
    expect(pages[0]?.image).toBe(bitmap)
  })

  it('feeds a size-preserving preprocessed blob to the detector (scale === 1)', async () => {
    // Preprocessing can transform the pixels without upscaling (grayscale or
    // binarization on an already large image), so it reports `preprocessed:
    // true` with `scale: 1`. The transformed blob must still reach the engine
    // instead of being discarded in favour of the original image.
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const transformedBlob = new Blob([new Uint8Array([7, 7, 7])], { type: 'image/png' })
    const preprocessImage = vi.fn<PaddleOcrPreprocessImage>(() =>
      Promise.resolve({ blob: transformedBlob, scale: 1, preprocessed: true }),
    )
    const { raster, pages, crops } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({ sessionFactory, raster, preprocessImage })
    await engine.initialize()
    const document = await engine.recognize(imageSource(originalBlob, 1200, 1100))

    expect((pages[0]?.image as ImageSource).blob).toBe(transformedBlob)
    expect((crops[0]?.image as ImageSource).blob).toBe(transformedBlob)
    // The size is unchanged, so the bounds need no remapping.
    expect(document.imageWidth).toBe(1200)
    expect(document.blocks[0]?.bounds).toEqual({ x: 0, y: 0, width: 1200, height: 1100 })
  })

  it('describes size-preserving transformations without a spurious upscale step', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const transformedBlob = new Blob([new Uint8Array([7, 7, 7])], { type: 'image/png' })
    const snapshots: PaddleOcrImageSnapshot[] = []
    const { raster } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster,
      preprocess: { enabled: true, binarization: 'otsu', medianFilter: true },
      preprocessImage: () =>
        Promise.resolve({ blob: transformedBlob, scale: 1, preprocessed: true }),
      diagnostics: (snapshot) => snapshots.push(snapshot),
    })
    await engine.initialize()
    await engine.recognize(imageSource(originalBlob, 1200, 1100))

    const preprocessed = snapshots.find((snapshot) => snapshot.stage === 'preprocessed')
    expect(preprocessed?.transformations).toEqual([
      'grayscale',
      'median filter',
      'binarization otsu',
    ])
  })

  it('uses the real preprocessing result when it transforms a large image without upscaling', async () => {
    installFakePreprocessCanvas(1200, 1100)
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const { raster, pages } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    // Custom options that omit a fixed `scale` on a >= 1000 px input.
    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster,
      preprocess: { enabled: true, binarization: 'otsu' },
    })
    await engine.initialize()
    const document = await engine.recognize(imageSource(originalBlob, 1200, 1100))

    const workingImage = pages[0]?.image as ImageSource
    // The preprocessed PNG is recognized, not the original JPEG bytes.
    expect(workingImage.blob).not.toBe(originalBlob)
    expect(workingImage.mimeType).toBe('image/png')
    expect(workingImage.width).toBe(1200)
    expect(workingImage.height).toBe(1100)
    expect(document.imageWidth).toBe(1200)
    expect(document.blocks[0]?.bounds).toEqual({ x: 0, y: 0, width: 1200, height: 1100 })
  })

  it('exposes the production preprocessing configuration with scale 1', () => {
    expect(PRODUCTION_PADDLE_OCR_PREPROCESS_OPTIONS).toEqual({
      enabled: true,
      scale: 1,
      binarization: 'none',
      medianFilter: false,
    })
  })

  it('keeps the production working image at the source size (scale === 1)', async () => {
    installFakePreprocessCanvas(1200, 1100)
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const { raster, pages } = recordingRaster()
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    // No `preprocess` override: the production options (scale 1) apply.
    const engine = new PaddleOcrEngine({ sessionFactory, raster })
    await engine.initialize()
    const document = await engine.recognize(imageSource(originalBlob, 1200, 1100))

    const workingImage = pages[0]?.image as ImageSource
    expect(workingImage.mimeType).toBe('image/png')
    // Paddle never upscales: the working image keeps the decoded source size.
    expect(workingImage.width).toBe(1200)
    expect(workingImage.height).toBe(1100)
    expect(document.imageWidth).toBe(1200)
    expect(document.imageHeight).toBe(1100)
  })

  it('emits diagnostics that prove preprocessing changes the detector input', async () => {
    const originalBlob = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
    const preprocessedBlob = new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? coveredDetector() : charRecognizer()),
    )
    stubDictionary()

    const runSnapshots = async (
      preprocessingEnabled: boolean,
    ): Promise<PaddleOcrImageSnapshot[]> => {
      const snapshots: PaddleOcrImageSnapshot[] = []
      const { raster } = recordingRaster()
      const preprocessImage: PaddleOcrPreprocessImage = (blob, options) =>
        options.enabled
          ? Promise.resolve({ blob: preprocessedBlob, scale: 2, preprocessed: true })
          : Promise.resolve({ blob, scale: 1, preprocessed: false })
      const engine = new PaddleOcrEngine({
        sessionFactory,
        raster,
        preprocessImage,
        diagnostics: (snapshot) => snapshots.push(snapshot),
      })
      await engine.initialize()
      await engine.recognize(imageSource(originalBlob, 100, 50), undefined, {
        preprocessingEnabled,
      })
      return snapshots
    }

    const withPreprocessing = await runSnapshots(true)
    const withoutPreprocessing = await runSnapshots(false)

    expect(withPreprocessing.map((snapshot) => snapshot.stage)).toEqual([
      'original',
      'preprocessed',
      'detector-input',
      'recognizer-input',
    ])
    expect(withoutPreprocessing.map((snapshot) => snapshot.stage)).toEqual([
      'original',
      'preprocessed',
      'detector-input',
      'recognizer-input',
    ])

    const detectorWith = withPreprocessing.find((snapshot) => snapshot.stage === 'detector-input')
    const detectorWithout = withoutPreprocessing.find(
      (snapshot) => snapshot.stage === 'detector-input',
    )
    expect(detectorWith?.sha256).not.toBe(detectorWithout?.sha256)

    const preprocessedWith = withPreprocessing.find((snapshot) => snapshot.stage === 'preprocessed')
    expect(preprocessedWith?.scale).toBe(2)
    expect(preprocessedWith?.transformations).toContain('upscale x2')

    const preprocessedWithout = withoutPreprocessing.find(
      (snapshot) => snapshot.stage === 'preprocessed',
    )
    expect(preprocessedWithout?.scale).toBe(1)
    expect(preprocessedWithout?.transformations).toEqual(['preprocessing disabled'])
  })
})

/** Ordered unique characters of the given texts, without whitespace. */
function uniqueNonSpaceCharacters(texts: readonly string[]): string[] {
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const text of texts) {
    for (const character of text) {
      if (character.trim() === '' || seen.has(character)) {
        continue
      }
      seen.add(character)
      ordered.push(character)
    }
  }
  return ordered
}

/**
 * Build a one-hot recognizer output for the given text and dictionary.
 *
 * When `lowConfidence` is set, every occurrence of that character wins its
 * step with the given probability instead of `1`, so a crop whose label is
 * confident but whose code glyph is not can be modelled.
 */
function oneHotRecognizerOutput(
  text: string,
  dictionary: readonly string[],
  lowConfidence?: { readonly character: string; readonly probability: number },
): PaddleOcrTensor {
  const classCount = dictionary.length + 1
  const timeSteps = Math.max(1, text.length)
  const data = new Float32Array(timeSteps * classCount)
  for (let step = 0; step < text.length; step += 1) {
    const character = text[step] ?? ''
    const index = dictionary.indexOf(character)
    const probability =
      lowConfidence !== undefined && character === lowConfidence.character
        ? lowConfidence.probability
        : 1
    data[step * classCount + (index === -1 ? 0 : index + 1)] = probability
  }
  return { data, dims: [1, timeSteps, classCount] }
}

/**
 * Stub the dictionary fetch and return the recognizer character list.
 *
 * The file carries one non-space character per line; the engine appends the
 * `use_space_char` space, so the returned list matches the loaded dictionary.
 */
function installRecognizerDictionary(texts: readonly string[]): string[] {
  const characters = uniqueNonSpaceCharacters(texts)
  const content = `${characters.join('\n')}\n`
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        text: () => Promise.resolve(content),
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      }),
    ),
  )
  return [...characters, ' ']
}

/**
 * Recognizer that returns the given texts on successive calls.
 *
 * The first entry is consumed by the initialization warm-up inference, so the
 * callers pass a throwaway leading entry before the first-pass and retry texts.
 */
function queuedRecognizer(
  texts: readonly string[],
  dictionary: readonly string[],
): { readonly session: PaddleOcrSession; readonly calls: () => number } {
  let calls = 0
  let index = 0
  const session: PaddleOcrSession = {
    inputNames: ['x'],
    outputNames: ['softmax_0.tmp_0'],
    run: () => {
      calls += 1
      const text = texts[Math.min(index, texts.length - 1)] ?? ''
      index += 1
      return Promise.resolve({ 'softmax_0.tmp_0': oneHotRecognizerOutput(text, dictionary) })
    },
    release: () => Promise.resolve(),
  }
  return { session, calls: () => calls }
}

/** Detector covering the whole page with a single box. */
function singleBoxDetector(): PaddleOcrSession {
  return fakeSession('sigmoid_0.tmp_0', {
    data: new Float32Array([1, 1, 1, 1]),
    dims: [1, 1, 2, 2],
  })
}

/** Detector emitting two separate covered regions, i.e. two boxes. */
function twoBoxDetector(): PaddleOcrSession {
  // Two wide, axis-aligned components. Narrow vertical components are
  // rejected as rotated before the multiple-plan guard can be reached.
  const mapWidth = 40
  const mapHeight = 16
  const map = new Float32Array(mapWidth * mapHeight)
  for (const top of [1, 11]) {
    for (let y = top; y < top + 2; y += 1) {
      for (let x = 1; x < mapWidth - 1; x += 1) {
        map[y * mapWidth + x] = 1
      }
    }
  }
  return fakeSession('sigmoid_0.tmp_0', { data: map, dims: [1, 1, mapHeight, mapWidth] })
}

/** Build an engine from a detector and recognizer session. */
function retryEngine(detector: PaddleOcrSession, recognizer: PaddleOcrSession): PaddleOcrEngine {
  return new PaddleOcrEngine({
    sessionFactory: vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    ),
    raster: zeroRaster,
    wasmBinaryLoader,
    additionalRecognition: createDiagnosisPrefixRetryStrategy(),
  })
}

const RETRY_MAIN =
  'Основное заболевание: 48 2 Персистирующая форма атипичного трепетания предсердий'
const RETRY_CROP_FIRST = 'Основное заболевание: I48 2 Персистирующая'
const RETRY_CROP_SECOND = 'Основное заболевание: I48 2 Персистирующая форма'

describe('PaddleOcrEngine diagnosis prefix retry', () => {
  it('re-reads two bounded crops and attaches confirmed evidence to the block', async () => {
    const dictionary = installRecognizerDictionary([
      RETRY_MAIN,
      RETRY_CROP_FIRST,
      RETRY_CROP_SECOND,
    ])
    const { session, calls } = queuedRecognizer(
      // The leading entry is the initialization warm-up inference.
      [RETRY_MAIN, RETRY_MAIN, RETRY_CROP_FIRST, RETRY_CROP_SECOND],
      dictionary,
    )
    let detectorCalls = 0
    const detector: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['sigmoid_0.tmp_0'],
      run: () => {
        detectorCalls += 1
        return Promise.resolve({
          'sigmoid_0.tmp_0': { data: new Float32Array([1, 1, 1, 1]), dims: [1, 1, 2, 2] },
        })
      },
      release: () => Promise.resolve(),
    }

    const engine = retryEngine(detector, session)
    await engine.initialize()
    const baseline = calls()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    // One detector run and exactly N + 2 recognizer runs for the image.
    expect(detectorCalls).toBe(1)
    expect(calls() - baseline).toBe(3)
    expect(document.blocks).toHaveLength(1)
    expect(document.blocks[0]?.text).toBe(RETRY_MAIN)

    const evidence = document.blocks[0]?.prefixRetry
    expect(evidence?.status).toBe('confirmed')
    expect(evidence?.confirmedCode).toBe('I48 2')
    expect(evidence?.crops).toHaveLength(2)
    for (const crop of evidence?.crops ?? []) {
      expect(crop.inputHeight).toBe(48)
      expect(crop.bounds.x).toBe(0)
      expect(crop.bounds.width).toBeGreaterThan(0)
      expect(crop.bounds.width).toBeLessThan(1203)
    }
    expect(evidence?.crops[1]?.bounds.width).toBeGreaterThan(evidence?.crops[0]?.bounds.width ?? 0)
  })

  it('checks the confidence of the recovered glyph, not of the label glyph', async () => {
    const dictionary = installRecognizerDictionary([
      RETRY_MAIN,
      RETRY_CROP_FIRST,
      RETRY_CROP_SECOND,
    ])
    let calls = 0
    const recognizer: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['softmax_0.tmp_0'],
      run: () => {
        calls += 1
        // Calls 1 and 2 are the warm-up and the first pass; the two retry crops
        // keep the label confident but emit the recovered `I` at 0.3.
        const lowConfidence = { character: 'I', probability: 0.3 }
        const text = calls <= 2 ? RETRY_MAIN : calls === 3 ? RETRY_CROP_FIRST : RETRY_CROP_SECOND
        return Promise.resolve({
          'softmax_0.tmp_0':
            calls <= 2
              ? oneHotRecognizerOutput(text, dictionary)
              : oneHotRecognizerOutput(text, dictionary, lowConfidence),
        })
      },
      release: () => Promise.resolve(),
    }

    const engine = retryEngine(singleBoxDetector(), recognizer)
    await engine.initialize()
    const baseline = calls
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(calls - baseline).toBe(3)
    expect(document.blocks[0]?.text).toBe(RETRY_MAIN)
    expect(document.blocks[0]?.prefixRetry?.status).toBe('rejected')
    expect(document.blocks[0]?.prefixRetry?.confirmedCode).toBeNull()
    for (const crop of document.blocks[0]?.prefixRetry?.crops ?? []) {
      expect(crop.leadingGlyphConfidence).toBeCloseTo(0.3)
    }
  })

  it('does not retry an already canonical code', async () => {
    const canonical = 'Основное заболевание: I48.2 Персистирующая форма трепетания предсердий'
    const ordinary = 'Обычная строка документа'
    const dictionary = installRecognizerDictionary([canonical, ordinary])
    const { session, calls } = queuedRecognizer([canonical, canonical, ordinary], dictionary)

    const engine = retryEngine(twoBoxDetector(), session)
    await engine.initialize()
    const baseline = calls()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1200, 160),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(calls() - baseline).toBe(2)
    expect(document.blocks.every((block) => block.prefixRetry === undefined)).toBe(true)
    expect(document.blocks.map((block) => block.prefixRetrySkippedReason)).toEqual([
      'the line does not open with an incomplete 48 prefix',
      undefined,
    ])
  })

  it('does not retry a line without the main-diagnosis label', async () => {
    const unlabeled = 'Диагноз: 48 2 Персистирующая форма трепетания предсердий'
    const dictionary = installRecognizerDictionary([unlabeled])
    const { session, calls } = queuedRecognizer([unlabeled, unlabeled, unlabeled], dictionary)

    const engine = retryEngine(twoBoxDetector(), session)
    await engine.initialize()
    const baseline = calls()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1200, 160),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(calls() - baseline).toBe(2)
    expect(document.blocks.every((block) => block.prefixRetry === undefined)).toBe(true)
    expect(document.blocks.map((block) => block.prefixRetrySkippedReason)).toEqual([
      'the line does not open with the main-diagnosis label',
      'the line does not open with the main-diagnosis label',
    ])
  })

  it('does not retry a rotated block', async () => {
    const dictionary = installRecognizerDictionary([RETRY_MAIN])
    const mapWidth = 20
    const mapHeight = 20
    const map = new Float32Array(mapWidth * mapHeight)
    for (let x = 2; x <= 17; x += 1) {
      const y = Math.round(0.5 * x + 2)
      for (let dy = -1; dy <= 1; dy += 1) {
        map[(y + dy) * mapWidth + x] = 1
      }
    }
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: map,
      dims: [1, 1, mapHeight, mapWidth],
    })
    const { session, calls } = queuedRecognizer([RETRY_MAIN, RETRY_MAIN], dictionary)

    const engine = retryEngine(detector, session)
    await engine.initialize()
    const baseline = calls()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1, 2, 3])]), 40, 40), undefined, {
      preprocessingEnabled: false,
    })

    expect(calls() - baseline).toBe(1)
  })

  it('does not retry when more than one block qualifies', async () => {
    const dictionary = installRecognizerDictionary([RETRY_MAIN])
    const { session, calls } = queuedRecognizer([RETRY_MAIN, RETRY_MAIN, RETRY_MAIN], dictionary)

    const engine = retryEngine(twoBoxDetector(), session)
    await engine.initialize()
    const baseline = calls()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1200, 160),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(calls() - baseline).toBe(2)
    expect(document.blocks).toHaveLength(2)
    expect(document.blocks.every((block) => block.prefixRetry === undefined)).toBe(true)
    expect(document.blocks.map((block) => block.prefixRetrySkippedReason)).toEqual([
      'multiple qualifying diagnosis blocks; retry not attributed',
      'multiple qualifying diagnosis blocks; retry not attributed',
    ])
  })

  it('keeps the first-pass result when a retry crop fails', async () => {
    const dictionary = installRecognizerDictionary([RETRY_MAIN])
    let calls = 0
    const recognizer: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['softmax_0.tmp_0'],
      run: () => {
        calls += 1
        // The first two calls are the initialization warm-up and the first-pass
        // box recognition; only the two retry crops fail.
        if (calls <= 2) {
          return Promise.resolve({
            'softmax_0.tmp_0': oneHotRecognizerOutput(RETRY_MAIN, dictionary),
          })
        }
        throw new Error('retry recognizer unavailable')
      },
      release: () => Promise.resolve(),
    }

    const engine = retryEngine(singleBoxDetector(), recognizer)
    await engine.initialize()
    const baseline = calls
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(calls - baseline).toBe(3)
    expect(document.blocks[0]?.text).toBe(RETRY_MAIN)
    expect(document.blocks[0]?.prefixRetry?.status).toBe('rejected')
    expect(document.blocks[0]?.prefixRetry?.crops.every((crop) => !crop.recognized)).toBe(true)
  })

  it('rejects conflicting crops but keeps the first-pass result', async () => {
    const conflicting = 'Основное заболевание: I48 0 Персистирующая форма'
    const dictionary = installRecognizerDictionary([RETRY_MAIN, RETRY_CROP_FIRST, conflicting])
    const { session, calls } = queuedRecognizer(
      [RETRY_MAIN, RETRY_MAIN, RETRY_CROP_FIRST, conflicting],
      dictionary,
    )

    const engine = retryEngine(singleBoxDetector(), session)
    await engine.initialize()
    const baseline = calls()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(calls() - baseline).toBe(3)
    expect(document.blocks[0]?.text).toBe(RETRY_MAIN)
    expect(document.blocks[0]?.prefixRetry?.status).toBe('rejected')
    expect(document.blocks[0]?.prefixRetry?.confirmedCode).toBeNull()
  })

  it('labels the extra crops as subject-neutral additional recognition', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const dictionary = installRecognizerDictionary([
      RETRY_MAIN,
      RETRY_CROP_FIRST,
      RETRY_CROP_SECOND,
    ])
    const { session } = queuedRecognizer(
      [RETRY_MAIN, RETRY_MAIN, RETRY_CROP_FIRST, RETRY_CROP_SECOND],
      dictionary,
    )
    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      additionalRecognition: createDiagnosisPrefixRetryStrategy(),
      pipelineDiagnostics: (report) => reports.push(report),
    })
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    const recognition = reports[0]?.stages.find((stage) => stage.stage === 'recognition')
    const roles = recognition?.crops.map((crop) => crop.role)
    expect(roles).toEqual(['first-pass', 'additional-recognition', 'additional-recognition'])
    expect(roles).not.toContain('prefix-retry')
    expect(document.blocks[0]?.prefixRetry?.status).toBe('confirmed')
  })
})

/** Build an engine without an additional-recognition strategy. */
function neutralEngine(detector: PaddleOcrSession, recognizer: PaddleOcrSession): PaddleOcrEngine {
  return new PaddleOcrEngine({
    sessionFactory: vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    ),
    raster: zeroRaster,
    wasmBinaryLoader,
  })
}

describe('PaddleOcrEngine neutral additional-recognition mode', () => {
  it('performs no additional recognition when no strategy is configured', async () => {
    const dictionary = installRecognizerDictionary([
      RETRY_MAIN,
      RETRY_CROP_FIRST,
      RETRY_CROP_SECOND,
    ])
    const { session, calls } = queuedRecognizer(
      // The leading entry is the initialization warm-up inference.
      [RETRY_MAIN, RETRY_MAIN, RETRY_CROP_FIRST, RETRY_CROP_SECOND],
      dictionary,
    )

    const engine = neutralEngine(singleBoxDetector(), session)
    await engine.initialize()
    const baseline = calls()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    // One first-pass recognizer run and no retry crop: the default engine is
    // application-neutral and performs no additional recognition.
    expect(calls() - baseline).toBe(1)
    expect(document.blocks).toHaveLength(1)
    expect(document.blocks[0]?.text).toBe(RETRY_MAIN)
    expect(document.blocks[0]?.prefixRetry).toBeUndefined()
    expect(document.blocks[0]?.prefixRetrySkippedReason).toBeUndefined()
  })

  it('leaves the raw OCR text untouched and does not observe additional crops', async () => {
    const dictionary = installRecognizerDictionary([
      RETRY_MAIN,
      RETRY_CROP_FIRST,
      RETRY_CROP_SECOND,
    ])
    const { session } = queuedRecognizer(
      [RETRY_MAIN, RETRY_MAIN, RETRY_CROP_FIRST, RETRY_CROP_SECOND],
      dictionary,
    )
    const observer = vi.fn<(observation: PaddleRecognizerOutputObservation) => void>()
    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      recognizerOutputObserver: observer,
    })
    await engine.initialize()

    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(document.blocks[0]?.text).toBe(RETRY_MAIN)
    expect(document.text).toBe(RETRY_MAIN)
    expect(observer).toHaveBeenCalledTimes(1)
  })

  it('records a strategy-reported warning on the recognition stage', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const dictionary = installRecognizerDictionary([RETRY_MAIN])
    const { session } = queuedRecognizer([RETRY_MAIN, RETRY_MAIN], dictionary)
    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      additionalRecognition: {
        apply: (context) => {
          context.reportWarning?.('additional recognition skipped')
          return Promise.resolve([])
        },
      },
      pipelineDiagnostics: (report) => reports.push(report),
    })
    await engine.initialize()

    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    const recognition = reports[0]?.stages.find((stage) => stage.stage === 'recognition')
    expect(recognition?.warnings).toContain('additional recognition skipped')
    expect(document.blocks[0]?.text).toBe(RETRY_MAIN)
  })
})

/** Detector emitting `count` thin, long horizontal bars (small low text lines). */
function multiBarDetector(count: number): PaddleOcrSession {
  const mapWidth = 160
  const rowStep = 12
  const barHeight = 6
  const mapHeight = 2 + (count - 1) * rowStep + barHeight + 2
  const map = new Float32Array(mapWidth * mapHeight)
  for (let bar = 0; bar < count; bar += 1) {
    const top = 2 + bar * rowStep
    for (let y = top; y < top + barHeight; y += 1) {
      for (let x = 20; x < 140; x += 1) {
        map[y * mapWidth + x] = 1
      }
    }
  }
  return fakeSession('sigmoid_0.tmp_0', { data: map, dims: [1, 1, mapHeight, mapWidth] })
}

/** Recognizer returning the same tensor on every call. */
function constantRecognizer(output: PaddleOcrTensor): {
  readonly session: PaddleOcrSession
  readonly calls: () => number
} {
  let calls = 0
  const session: PaddleOcrSession = {
    inputNames: ['x'],
    outputNames: ['softmax_0.tmp_0'],
    run: () => {
      calls += 1
      return Promise.resolve({ 'softmax_0.tmp_0': output })
    },
    release: () => Promise.resolve(),
  }
  return { session, calls: () => calls }
}

/** Raster that counts the crops it is asked to produce. */
function countingRaster(): { readonly raster: PaddleOcrRaster; readonly crops: () => number } {
  let crops = 0
  const raster: PaddleOcrRaster = {
    page: (_image, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
    crop: (_image, _box, width, height) => {
      crops += 1
      return Promise.resolve(new Uint8ClampedArray(width * height * 4))
    },
  }
  return { raster, crops: () => crops }
}

/**
 * Regression coverage for the retired v0.2.7 small-text contrast probe.
 *
 * The production path must spend exactly one recognizer inference per detected
 * box (plus the bounded prefix retry when it applies) and must never run an
 * additional contrast inference or transform a crop, on a weak page and on a
 * good page alike.
 */
describe('PaddleOcrEngine retired small-text contrast probe', () => {
  const image = (): ImageBitmap => ({ width: 160, height: 290 }) as unknown as ImageBitmap

  function buildEngine(probability: number): {
    readonly engine: PaddleOcrEngine
    readonly calls: () => number
    readonly crops: () => number
  } {
    const dictionary = installRecognizerDictionary(['а'])
    const output = oneHotRecognizerOutput('а', dictionary, { character: 'а', probability })
    const { session, calls } = constantRecognizer(output)
    const { raster, crops } = countingRaster()
    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? multiBarDetector(24) : session),
      ),
      raster,
      wasmBinaryLoader,
    })
    return { engine, calls, crops }
  }

  it('spends no extra inference on a weak page of 24 small low-confidence lines', async () => {
    const { engine, calls, crops } = buildEngine(0.7)
    await engine.initialize()
    const baseline = calls()
    const baselineCrops = crops()

    const document = await engine.recognize(image())

    expect(document.blocks).toHaveLength(24)
    expect(calls() - baseline).toBe(24)
    expect(crops() - baselineCrops).toBe(24)
  })

  it('spends no extra inference on a good page', async () => {
    const { engine, calls, crops } = buildEngine(0.95)
    await engine.initialize()
    const baseline = calls()
    const baselineCrops = crops()

    const document = await engine.recognize(image())

    expect(document.blocks).toHaveLength(24)
    expect(calls() - baseline).toBe(24)
    expect(crops() - baselineCrops).toBe(24)
  })
})

describe('PaddleOcrEngine recognizer output observer', () => {
  it('reports the first-pass recognizer tensor with its crop context', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([1, 1, 1, 1]),
      dims: [1, 1, 2, 2],
    })
    const recognizerData = new Float32Array([
      0.05, 0.9, 0.03, 0.02, 0.0, 0.1, 0.05, 0.8, 0.05, 0.0, 0.9, 0.03, 0.04, 0.03, 0.0,
    ])
    const recognizer = fakeSession('softmax_0.tmp_0', { data: recognizerData, dims: [1, 3, 5] })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    const dictionary = installRecognizerDictionary(['а', 'б', 'в'])
    const observer = vi.fn<(observation: PaddleRecognizerOutputObservation) => void>()
    const cropCalls: Array<{ width: number; height: number; rgba: Uint8ClampedArray }> = []
    const raster: PaddleOcrRaster = {
      page: (_image, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
      crop: (_image, _box, width, height) => {
        const rgba = new Uint8ClampedArray(width * height * 4)
        rgba[0] = 7
        rgba[1] = 8
        rgba[2] = 9
        cropCalls.push({ width, height, rgba })
        return Promise.resolve(rgba)
      },
    }

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster,
      wasmBinaryLoader,
      recognizerOutputObserver: observer,
    })
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1])]), 100, 50),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(document.text).toBe('аб')
    expect(observer).toHaveBeenCalledTimes(1)
    const observation = observer.mock.calls[0]?.[0]
    if (!observation) {
      throw new Error('the recognizer output observer was not called')
    }
    expect(observation.detectorIndex).toBe(0)
    expect(observation.box).toMatchObject({ x: 0, y: 0, width: 100, height: 50 })
    expect(observation.originalWidth).toBe(100)
    expect(observation.originalHeight).toBe(50)
    expect(observation.workingWidth).toBe(100)
    expect(observation.workingHeight).toBe(50)
    const crop = cropCalls[0]
    if (!crop) {
      throw new Error('the raster was not asked to crop the region')
    }
    expect(observation.cropRgba).toBe(crop.rgba)
    expect(observation.cropWidth).toBe(crop.width)
    expect(observation.cropHeight).toBe(crop.height)
    expect(observation.cropRgba.byteLength).toBe(crop.width * crop.height * 4)
    expect(Array.from(observation.cropRgba.slice(0, 3))).toEqual([7, 8, 9])
    expect(observation.probabilities).toBe(recognizerData)
    expect(observation.timeSteps).toBe(3)
    expect(observation.classCount).toBe(5)
    expect(observation.dictionary).toEqual(dictionary)
    expect(observation.greedyText).toBe('аб')
  })

  it('keeps the recognized text when the observer throws', async () => {
    const detector = fakeSession('sigmoid_0.tmp_0', {
      data: new Float32Array([1, 1, 1, 1]),
      dims: [1, 1, 2, 2],
    })
    const recognizer = fakeSession('softmax_0.tmp_0', {
      data: new Float32Array([
        0.05, 0.9, 0.03, 0.02, 0.0, 0.1, 0.05, 0.8, 0.05, 0.0, 0.9, 0.03, 0.04, 0.03, 0.0,
      ]),
      dims: [1, 3, 5],
    })
    const sessionFactory = vi.fn((_path: string, role: string) =>
      Promise.resolve(role === 'detector' ? detector : recognizer),
    )
    installRecognizerDictionary(['а', 'б', 'в'])
    const observer = vi.fn<(observation: PaddleRecognizerOutputObservation) => void>(() => {
      throw new Error('diagnostic observer failed')
    })

    const engine = new PaddleOcrEngine({
      sessionFactory,
      raster: zeroRaster,
      wasmBinaryLoader,
      recognizerOutputObserver: observer,
    })
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1])]), 100, 50),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(observer).toHaveBeenCalledTimes(1)
    expect(document.text).toBe('аб')
  })

  it('does not observe the bounded prefix retry crops', async () => {
    const dictionary = installRecognizerDictionary([
      RETRY_MAIN,
      RETRY_CROP_FIRST,
      RETRY_CROP_SECOND,
    ])
    const { session } = queuedRecognizer(
      [RETRY_MAIN, RETRY_MAIN, RETRY_CROP_FIRST, RETRY_CROP_SECOND],
      dictionary,
    )
    const observer = vi.fn<(observation: PaddleRecognizerOutputObservation) => void>()
    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      recognizerOutputObserver: observer,
      additionalRecognition: createDiagnosisPrefixRetryStrategy(),
    })
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(document.blocks[0]?.prefixRetry?.status).toBe('confirmed')
    expect(observer).toHaveBeenCalledTimes(1)
    expect(observer.mock.calls[0]?.[0]?.greedyText).toBe(RETRY_MAIN)
  })
})

/** Raster recording every crop box and size it is asked to draw. */
function recordingCrops(): {
  readonly raster: PaddleOcrRaster
  readonly crops: { box: PaddleOcrBox; width: number; height: number }[]
} {
  const crops: { box: PaddleOcrBox; width: number; height: number }[] = []
  const raster: PaddleOcrRaster = {
    page: (_image, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
    crop: (_image, box, width, height) => {
      crops.push({ box, width, height })
      return Promise.resolve(new Uint8ClampedArray(width * height * 4))
    },
  }
  return { raster, crops }
}

/** Detector emitting `count` tall, wide horizontal bars, separated vertically. */
function tallBarDetector(count: number): PaddleOcrSession {
  const mapWidth = 160
  const rowStep = 20
  const barHeight = 12
  const mapHeight = 4 + count * rowStep
  const map = new Float32Array(mapWidth * mapHeight)
  for (let bar = 0; bar < count; bar += 1) {
    const top = 4 + bar * rowStep
    for (let y = top; y < top + barHeight; y += 1) {
      for (let x = 20; x < 140; x += 1) {
        map[y * mapWidth + x] = 1
      }
    }
  }
  return fakeSession('sigmoid_0.tmp_0', { data: map, dims: [1, 1, mapHeight, mapWidth] })
}

/**
 * Detector emitting a single slanted line with the given baseline slope.

 * A positive slope tilts the baseline downward to the right, a negative one
 * upward; the returned probability map is otherwise identical.
 */
function slantedDetector(slope: number): PaddleOcrSession {
  const mapWidth = 20
  const mapHeight = 20
  const map = new Float32Array(mapWidth * mapHeight)
  for (let x = 2; x <= 17; x += 1) {
    const y = slope >= 0 ? Math.round(0.5 * x + 2) : Math.round(12 - 0.5 * x)
    for (let dy = -1; dy <= 1; dy += 1) {
      map[(y + dy) * mapWidth + x] = 1
    }
  }
  return fakeSession('sigmoid_0.tmp_0', { data: map, dims: [1, 1, mapHeight, mapWidth] })
}

describe('PaddleOcrEngine document inspection', () => {
  it('performs no inspection when no inspector is configured', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session, calls } = queuedRecognizer(['ab', 'ab'], dictionary)
    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
    })
    await engine.initialize()
    const baseline = calls()

    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(calls() - baseline).toBe(1)
    expect(document.blocks[0]?.text).toBe('ab')
  })

  it('offers the finished document with bindings and repeats the first-pass crop for a full-line slice', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session, calls } = queuedRecognizer(['ab', 'ab', 'ab'], dictionary)
    const { raster, crops } = recordingCrops()
    let context: OCRRecognizedDocumentInspectionContext | undefined
    let slice: OCRLineSliceResult | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        context = received
        const blockId = received.blocks[0]?.blockId ?? ''
        const [result] = await received.recognizeLineSlices([
          { id: 'full', blockId, start: 0, end: 1 },
        ])
        slice = result
      },
    })
    await engine.initialize()
    const baseline = calls()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    // The inspector sees the very document the engine returns, with an
    // unambiguous binding of its surviving block to the first-pass line.
    expect(context?.document).toEqual(document)
    expect(context?.blocks).toHaveLength(1)
    expect(context?.blocks[0]?.blockId).toBe(document.blocks[0]?.id)
    expect(context?.blocks[0]?.line.text).toBe(document.blocks[0]?.text)
    expect(context?.blocks[0]?.line.alignment.length).toBeGreaterThan(0)
    expect(context?.blocks[0]?.line.timeSteps).toBeGreaterThan(0)

    // The first-pass crop is recorded before the slice: the full-line slice
    // reproduces the same input size and orientation as the first pass.
    expect(crops).toHaveLength(2)
    expect(slice?.recognized).toBe(true)
    expect(slice?.text).toBe(document.blocks[0]?.text)
    expect(slice?.inputWidth).toBe(crops[0]?.width)
    expect(slice?.inputHeight).toBe(crops[0]?.height)
    expect(slice?.bounds).not.toBeNull()
    expect(crops[1]?.box.x).toBeCloseTo(crops[0]?.box.x ?? 0)
    expect(crops[1]?.box.y).toBeCloseTo(crops[0]?.box.y ?? 0)
    expect(crops[1]?.width).toBe(crops[0]?.width)
    expect(crops[1]?.height).toBe(crops[0]?.height)

    // One detector pass, one first-pass recognizer run and the single slice.
    expect(calls() - baseline).toBe(2)
  })

  it('binds block-0 to the surviving line after an empty first detector box', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', '', 'ab', 'ab'], dictionary)
    const { raster, crops } = recordingCrops()
    let binding: OCRRecognitionLine | undefined
    let sliceBox: PaddleOcrBox | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? tallBarDetector(2) : session),
      ),
      raster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        binding = received.blocks[0]?.line
        const blockId = received.blocks[0]?.blockId ?? ''
        await received.recognizeLineSlices([{ id: 'full', blockId, start: 0, end: 1 }])
        sliceBox = crops[crops.length - 1]?.box
      },
    })
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 160, 290),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(document.blocks).toHaveLength(1)
    expect(document.blocks[0]?.id).toBe('block-0')
    // The first box produced no text, so the surviving block belongs to the
    // second detector box, and its slice repeats that box, not the first one.
    expect(binding?.index).toBe(1)
    expect(sliceBox?.y).toBeCloseTo(crops[1]?.box.y ?? -1)
    expect(sliceBox?.y).not.toBeCloseTo(crops[0]?.box.y ?? -2)
  })

  it('spends at most three slice inferences and refuses the fourth without a detector run', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session, calls } = queuedRecognizer(['ab', 'ab', 'ab', 'ab', 'ab'], dictionary)
    let detectorCalls = 0
    const detector: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['sigmoid_0.tmp_0'],
      run: () => {
        detectorCalls += 1
        return Promise.resolve({
          'sigmoid_0.tmp_0': { data: new Float32Array([1, 1, 1, 1]), dims: [1, 1, 2, 2] },
        })
      },
      release: () => Promise.resolve(),
    }
    let results: readonly OCRLineSliceResult[] = []

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? detector : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        results = await received.recognizeLineSlices([
          { id: 'a', blockId, start: 0.1, end: 0.9 },
          { id: 'b', blockId, start: 0.1, end: 0.9 },
          { id: 'c', blockId, start: 0.1, end: 0.9 },
          { id: 'd', blockId, start: 0.1, end: 0.9 },
        ])
      },
    })
    await engine.initialize()
    const baseline = calls()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(detectorCalls).toBe(1)
    expect(calls() - baseline).toBe(4)
    expect(results.map((result) => result.recognized)).toEqual([true, true, true, false])
    expect(results[3]?.reason).toContain('budget')
    // The three served slices each spent one inference; the refused fourth did
    // not, and it is marked as a refusal rather than a failure.
    expect(results.map((result) => result.inferenceAttempted)).toEqual([true, true, true, false])
    expect(results.map((result) => result.refused)).toEqual([false, false, false, true])
  })

  it('reports a raster preparation failure as no attempted inference, not a refusal', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab', 'ab'], dictionary)
    let cropCalls = 0
    const raster: PaddleOcrRaster = {
      page: (_image, width, height) => Promise.resolve(new Uint8ClampedArray(width * height * 4)),
      crop: (_image, _box, width, height) => {
        cropCalls += 1
        // The first crop is the first pass; the slice crop is the second and
        // fails before the recognizer is reached.
        if (cropCalls > 1) {
          return Promise.reject(new Error('raster unavailable'))
        }
        return Promise.resolve(new Uint8ClampedArray(width * height * 4))
      },
    }
    let slice: OCRLineSliceResult | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        ;[slice] = await received.recognizeLineSlices([
          { id: 'slice', blockId, start: 0.25, end: 0.75 },
        ])
      },
    })
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(slice?.recognized).toBe(false)
    expect(slice?.refused).toBe(false)
    expect(slice?.inferenceAttempted).toBe(false)
    // The local failure is reported with a fixed category, never the raw error.
    expect(slice?.reason).toBe('the slice crop failed')
  })

  it('reports a failed recognizer call as an attempted inference', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    let runs = 0
    const session: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['softmax_0.tmp_0'],
      run: () => {
        runs += 1
        // The warm-up and the first pass succeed; the slice call fails after
        // the recognizer was reached.
        if (runs === 3) {
          return Promise.reject(new Error('model failure'))
        }
        return Promise.resolve({ 'softmax_0.tmp_0': oneHotRecognizerOutput('ab', dictionary) })
      },
      release: () => Promise.resolve(),
    }
    let slice: OCRLineSliceResult | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        ;[slice] = await received.recognizeLineSlices([
          { id: 'slice', blockId, start: 0.25, end: 0.75 },
        ])
      },
    })
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(slice?.recognized).toBe(false)
    expect(slice?.refused).toBe(false)
    expect(slice?.inferenceAttempted).toBe(true)
  })

  it('reports an empty decode after a model call as an attempted inference', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    // The warm-up and the first pass return text; the slice decodes to nothing.
    const { session } = queuedRecognizer(['ab', 'ab', '', 'ab'], dictionary)
    let slice: OCRLineSliceResult | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        ;[slice] = await received.recognizeLineSlices([
          { id: 'slice', blockId, start: 0.25, end: 0.75 },
        ])
      },
    })
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(slice?.recognized).toBe(false)
    expect(slice?.text).toBeNull()
    expect(slice?.refused).toBe(false)
    expect(slice?.inferenceAttempted).toBe(true)
  })

  it('reports a successful slice as an attempted inference', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab', 'ab'], dictionary)
    let slice: OCRLineSliceResult | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        ;[slice] = await received.recognizeLineSlices([
          { id: 'slice', blockId, start: 0.25, end: 0.75 },
        ])
      },
    })
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(slice?.recognized).toBe(true)
    expect(slice?.refused).toBe(false)
    expect(slice?.inferenceAttempted).toBe(true)
  })

  it('refuses malformed, unknown, duplicate and wrong-block requests without spending an inference', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session, calls } = queuedRecognizer(['ab', 'ab', 'ab', 'ab'], dictionary)
    let results: readonly OCRLineSliceResult[] = []

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? tallBarDetector(2) : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        const otherBlockId = received.blocks[1]?.blockId ?? ''
        results = await received.recognizeLineSlices([
          { id: 'degenerate', blockId, start: 0.5, end: 0.5 },
          { id: 'unknown', blockId: 'block-99', start: 0, end: 1 },
          { id: 'ok', blockId, start: 0.1, end: 0.9 },
          { id: 'ok', blockId, start: 0.1, end: 0.9 },
          { id: 'other', blockId: otherBlockId, start: 0, end: 1 },
        ])
      },
    })
    await engine.initialize()
    const baseline = calls()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 160, 290),
      undefined,
      { preprocessingEnabled: false },
    )

    // Two first-pass runs plus the single valid, unique, in-budget request.
    expect(calls() - baseline).toBe(3)
    expect(results.map((result) => result.recognized)).toEqual([false, false, true, false, false])
    expect(results[0]?.reason).toContain('0 <= start < end <= 1')
    expect(results[1]?.reason).toContain('surviving block')
    expect(results[3]?.reason).toContain('already used')
    expect(results[4]?.reason).toContain('selected block')
  })

  it('refuses a slice request made after the inspection returned', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab'], dictionary)
    let reader: OCRLineSliceReader | undefined
    let blockId = ''

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      inspectRecognizedDocument: (received) => {
        reader = received.recognizeLineSlices
        blockId = received.blocks[0]?.blockId ?? ''
      },
    })
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    const late = await reader?.([{ id: 'late', blockId, start: 0, end: 1 }])
    expect(late?.[0]?.recognized).toBe(false)
    expect(late?.[0]?.reason).toContain('no longer valid')
  })

  it('keeps the document when the inspector throws and records a warning', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab'], dictionary)

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      pipelineDiagnostics: (report) => reports.push(report),
      inspectRecognizedDocument: () => {
        throw new Error('boom')
      },
    })
    await engine.initialize()
    const document = await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    expect(document.blocks[0]?.text).toBe('ab')
    const recognition = reports[0]?.stages.find((stage) => stage.stage === 'recognition')
    expect(recognition?.warnings.some((warning) => warning.includes('Document inspection'))).toBe(
      true,
    )
    // The inspector's own exception is never interpolated into the report.
    expect(recognition?.warnings.some((warning) => warning.includes('boom'))).toBe(false)
  })

  it('does not inspect the document when recognition fails', async () => {
    const detector: PaddleOcrSession = {
      inputNames: ['x'],
      outputNames: ['missing'],
      run: () => Promise.resolve({}),
      release: () => Promise.resolve(),
    }
    stubDictionary()
    const inspector = vi.fn()
    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? detector : charRecognizer()),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      inspectRecognizedDocument: inspector,
    })
    await engine.initialize()

    await expect(
      engine.recognize(imageSource(new Blob([new Uint8Array([1])]), 100, 50)),
    ).rejects.toMatchObject({ code: 'recognition_failed' })
    expect(inspector).not.toHaveBeenCalled()
  })

  it('reports slice bounds in the original-image space when preprocessing scales the working image', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab', 'ab'], dictionary)
    const { raster, crops } = recordingCrops()
    const preprocessImage: PaddleOcrPreprocessImage = (blob, options) =>
      options.enabled
        ? Promise.resolve({ blob, scale: 2, preprocessed: true })
        : Promise.resolve({ blob, scale: 1, preprocessed: false })
    let slice: OCRLineSliceResult | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster,
      preprocessImage,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        const [result] = await received.recognizeLineSlices([
          { id: 'slice', blockId, start: 0.25, end: 0.75 },
        ])
        slice = result
      },
    })
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: true },
    )

    const sliceCrop = crops[crops.length - 1]?.box
    expect(slice?.bounds?.x).toBeCloseTo((sliceCrop?.x ?? 0) * 0.5)
    expect(slice?.bounds?.y).toBeCloseTo((sliceCrop?.y ?? 0) * 0.5)
    expect(slice?.bounds?.width).toBeCloseTo((sliceCrop?.width ?? 0) * 0.5)
    expect(slice?.bounds?.height).toBeCloseTo((sliceCrop?.height ?? 0) * 0.5)
    expect(slice?.rotation?.length).toBeCloseTo((sliceCrop?.width ?? 0) * 0.5)
  })

  it('shifts a slice of a positively slanted line down the baseline', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab', 'ab'], dictionary)
    const { raster, crops } = recordingCrops()
    let geometry: OCRRecognitionLine['geometry'] | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? slantedDetector(0.5) : session),
      ),
      raster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        geometry = received.blocks[0]?.line.geometry
        const blockId = received.blocks[0]?.blockId ?? ''
        await received.recognizeLineSlices([{ id: 'tail', blockId, start: 0.5, end: 1 }])
      },
    })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1, 2, 3])]), 40, 40), undefined, {
      preprocessingEnabled: false,
    })

    const rotation = geometry?.rotation
    expect(rotation).toBeDefined()
    expect(rotation?.angle ?? 0).toBeGreaterThan(0)
    const slice = crops[crops.length - 1]?.box
    const lineCenterX = (geometry?.x ?? 0) + (geometry?.width ?? 0) / 2
    const lineCenterY = (geometry?.y ?? 0) + (geometry?.height ?? 0) / 2
    const sliceCenterX = (slice?.x ?? 0) + (slice?.width ?? 0) / 2
    const sliceCenterY = (slice?.y ?? 0) + (slice?.height ?? 0) / 2
    expect(sliceCenterX).toBeGreaterThan(lineCenterX)
    expect(sliceCenterY).toBeGreaterThan(lineCenterY)
  })

  it('shifts a slice of a negatively slanted line up the baseline', async () => {
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab', 'ab'], dictionary)
    const { raster, crops } = recordingCrops()
    let geometry: OCRRecognitionLine['geometry'] | undefined

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? slantedDetector(-0.5) : session),
      ),
      raster,
      wasmBinaryLoader,
      inspectRecognizedDocument: async (received) => {
        geometry = received.blocks[0]?.line.geometry
        const blockId = received.blocks[0]?.blockId ?? ''
        await received.recognizeLineSlices([{ id: 'tail', blockId, start: 0.5, end: 1 }])
      },
    })
    await engine.initialize()
    await engine.recognize(imageSource(new Blob([new Uint8Array([1, 2, 3])]), 40, 40), undefined, {
      preprocessingEnabled: false,
    })

    const rotation = geometry?.rotation
    expect(rotation).toBeDefined()
    expect(rotation?.angle ?? 0).toBeLessThan(0)
    const slice = crops[crops.length - 1]?.box
    const lineCenterX = (geometry?.x ?? 0) + (geometry?.width ?? 0) / 2
    const lineCenterY = (geometry?.y ?? 0) + (geometry?.height ?? 0) / 2
    const sliceCenterX = (slice?.x ?? 0) + (slice?.width ?? 0) / 2
    const sliceCenterY = (slice?.y ?? 0) + (slice?.height ?? 0) / 2
    expect(sliceCenterX).toBeGreaterThan(lineCenterX)
    expect(sliceCenterY).toBeLessThan(lineCenterY)
  })

  it('records a slice as an additional-recognition crop with its request id', async () => {
    const reports: PipelineDiagnosticsReport[] = []
    const dictionary = installRecognizerDictionary(['ab'])
    const { session } = queuedRecognizer(['ab', 'ab', 'ab'], dictionary)

    const engine = new PaddleOcrEngine({
      sessionFactory: vi.fn((_path: string, role: string) =>
        Promise.resolve(role === 'detector' ? singleBoxDetector() : session),
      ),
      raster: zeroRaster,
      wasmBinaryLoader,
      pipelineDiagnostics: (report) => reports.push(report),
      inspectRecognizedDocument: async (received) => {
        const blockId = received.blocks[0]?.blockId ?? ''
        await received.recognizeLineSlices([{ id: 'slice-1', blockId, start: 0.1, end: 0.9 }])
      },
    })
    await engine.initialize()
    await engine.recognize(
      imageSource(new Blob([new Uint8Array([1, 2, 3])]), 1203, 29),
      undefined,
      { preprocessingEnabled: false },
    )

    const detection = reports[0]?.stages.find((stage) => stage.stage === 'detection')
    const recognition = reports[0]?.stages.find((stage) => stage.stage === 'recognition')
    // The detector geometry and its region count are untouched by the slice.
    expect(detection?.regionCount).toBe(1)
    expect(detection?.regions).toHaveLength(1)
    const sliceCrops = recognition?.crops.filter((crop) => crop.role === 'additional-recognition')
    expect(sliceCrops).toHaveLength(1)
    expect(sliceCrops?.[0]?.label).toBe('slice-1')
    expect(recognition?.regionCount).toBe(2)
  })
})
