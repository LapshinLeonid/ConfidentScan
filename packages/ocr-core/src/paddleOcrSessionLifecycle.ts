/**
 * Lifecycle of the PaddleOCR ONNX Runtime sessions and model resources.
 *
 * The engine is built around two ONNX Runtime Web sessions — the DB text
 * detector and the East-Slavic CTC recognizer — plus the recognition
 * dictionary and the WASM runtime binary. Loading them is a self-contained,
 * stateful concern: it downloads the pinned WASM runtime from the application
 * origin, creates both sessions, reads and validates the dictionary, and owns
 * the sessions until they are released. Keeping that lifecycle in this module
 * lets {@link PaddleOcrEngine} keep only the recognition pipeline while the
 * injectable session factory, raster and loaders stay the same public
 * contracts.
 *
 * No network access to any external host happens here: the runtime, the models
 * and the dictionary are all fetched from the application origin, and a missing
 * asset is reported as a typed error instead of falling back to a CDN.
 */

import * as ort from 'onnxruntime-web'

import type { OCRError, OCRErrorCode } from './OCRError.ts'
import type { OCRProgressCallback } from './OCRProgress.ts'
import { createOCRProgress } from './OCRProgress.ts'
import {
  ONNXRUNTIME_WEB_WASM_BINARY_FILE,
  buildPaddleOcrCharacterList,
  type PaddleOcrAssetPaths,
} from './paddleOcrAssets.ts'
import {
  PADDLE_OCR_RECOGNIZER_NORMALIZE,
  computeRecognizerInputSize,
  normalizeRgbaToNCHW,
} from './paddleOcrPreprocess.ts'
import { assertRecognizerDictionaryMatchesModel } from './paddleOcrPostprocess.ts'

/** Minimal tensor surface returned by an ONNX Runtime session. */
export interface PaddleOcrTensor {
  /** Values of the tensor in row-major order. */
  readonly data: Float32Array

  /** Dimensions of the tensor. */
  readonly dims: readonly number[]
}

/** Minimal ONNX Runtime session surface used by the PaddleOCR engine. */
export interface PaddleOcrSession {
  /** Names of the session inputs. */
  readonly inputNames: readonly string[]

  /** Names of the session outputs. */
  readonly outputNames: readonly string[]

  /** Run the session with the given feeds. */
  run(feeds: Record<string, unknown>): Promise<Record<string, PaddleOcrTensor | undefined>>

  /** Release the session resources. */
  release(): Promise<void>
}

/** Role of an ONNX Runtime session, used to create the default sessions. */
export type PaddleOcrSessionRole = 'detector' | 'recognizer'

/** Creates an ONNX Runtime session for a local model path. */
export type PaddleOcrSessionFactory = (
  path: string,
  role: PaddleOcrSessionRole,
) => Promise<PaddleOcrSession>

/**
 * Downloads the ONNX Runtime Web WASM binary.
 *
 * The engine loads the binary itself instead of letting ONNX Runtime fetch it
 * during WASM initialization: the binary is tens of megabytes and the cold
 * download must not be counted against the WASM initialization timeout. The
 * loader receives the resolved, same-origin URL of the binary and returns its
 * bytes; tests inject a fake so the engine can be exercised without the real
 * runtime.
 */
export type PaddleOcrWasmBinaryLoader = (url: string) => Promise<ArrayBuffer>

/**
 * Reads the bytes of a local model asset so its identity can be hashed.
 *
 * The loader is only consulted when a pipeline diagnostic sink is configured:
 * a normal run never reads the model bytes itself (ONNX Runtime does), so the
 * identity of the models is observed only when a diagnostic report is being
 * assembled. Tests inject a fake so no real multi-megabyte model is downloaded.
 */
export type PaddleOcrModelAssetLoader = (url: string) => Promise<Uint8Array>

/**
 * Maximum time ONNX Runtime Web may spend initializing its WASM backend, in
 * milliseconds.
 *
 * The ONNX Runtime default is `0`, which disables the timeout entirely, so a
 * WASM runtime that cannot start would leave session creation pending forever.
 * The bound turns such a hang into a typed `initialization_failed` error so the
 * engine (and the interface that waits for it) never waits indefinitely.
 *
 * The engine fetches the WASM binary itself before creating the sessions (see
 * {@link PaddleOcrWasmBinaryLoader}), so this timeout bounds only the
 * compilation and startup of the already-downloaded runtime, not the
 * multi-megabyte cold download. That keeps a slow first load from aborting the
 * initialization while still bounding a stalled runtime.
 */
export const DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS = 120_000

/**
 * Error thrown by the PaddleOCR engine when initialization or recognition
 * fails.
 *
 * The instance satisfies the engine-agnostic {@link OCRError} contract so that
 * upper layers can inspect the machine-readable {@link OCRErrorCode}.
 */
export class PaddleOcrEngineError extends Error implements OCRError {
  /** Stable reason for the failure. */
  readonly code: OCRErrorCode

  constructor(code: OCRErrorCode, message: string) {
    super(message)
    this.name = 'PaddleOcrEngineError'
    this.code = code
  }
}

/** Turn an unknown thrown value into a human-readable message. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Create the default ONNX Runtime Web session. */
export const defaultSessionFactory: PaddleOcrSessionFactory = async (path) => {
  const session = await ort.InferenceSession.create(path, { executionProviders: ['wasm'] })

  return {
    inputNames: session.inputNames,
    outputNames: session.outputNames,
    run: (feeds) =>
      session.run(feeds as Parameters<typeof session.run>[0]) as Promise<
        Record<string, PaddleOcrTensor | undefined>
      >,
    release: () => session.release(),
  }
}

/**
 * Create the default ONNX Runtime Web WASM binary loader.
 *
 * The binary is served from the application origin, so the loader never falls
 * back to a CDN: a missing asset fails the local fetch and is reported as a
 * typed error by the caller. No timeout is applied here on purpose: the cold
 * download of the runtime is exactly the phase that must not be aborted, and
 * ONNX Runtime's own initialization timeout bounds the compilation afterwards.
 */
export const defaultWasmBinaryLoader: PaddleOcrWasmBinaryLoader = async (url) => {
  if (typeof fetch !== 'function') {
    throw new PaddleOcrEngineError(
      'initialization_failed',
      'Cannot load the OCR runtime: fetch is not available',
    )
  }

  const response = await fetch(url)
  if (!response.ok) {
    throw new PaddleOcrEngineError(
      'initialization_failed',
      `OCR runtime is missing: ${url} (HTTP ${response.status})`,
    )
  }

  return response.arrayBuffer()
}

/**
 * Create the default model asset loader.
 *
 * The model is served from the application origin, so the loader never falls
 * back to a CDN. It is only consulted when a pipeline diagnostic sink is
 * configured; the failure to read a model is reported as a warning in the
 * diagnostic report instead of failing the recognition, so a run can still be
 * described when an asset is unavailable.
 */
export const defaultModelAssetLoader: PaddleOcrModelAssetLoader = async (url) => {
  if (typeof fetch !== 'function') {
    throw new Error('Cannot read the OCR model: fetch is not available')
  }

  const response = await fetch(url)
  if (!response.ok) {
    throw new Error(`OCR model is missing: ${url} (HTTP ${response.status})`)
  }

  return new Uint8Array(await response.arrayBuffer())
}

/**
 * The sessions and the dictionary handed to the recognition pipeline once the
 * lifecycle has completed.
 */
export interface PaddleOcrLoadedSessions {
  /** DB text-detection session. */
  readonly detector: PaddleOcrSession

  /** CTC text-recognition session. */
  readonly recognizer: PaddleOcrSession

  /** Ordered characters of the recognition model. */
  readonly dictionary: readonly string[]
}

/** Options that configure the session lifecycle. */
export interface PaddleOcrSessionLifecycleOptions {
  /** Local asset paths of the runtime, the models and the dictionary. */
  readonly paths: PaddleOcrAssetPaths

  /** Creates the ONNX Runtime sessions. */
  readonly sessionFactory: PaddleOcrSessionFactory

  /** Timeout applied to the ONNX Runtime Web WASM backend initialization. */
  readonly wasmInitTimeoutMs: number

  /** Downloads the ONNX Runtime Web WASM binary before the sessions are created. */
  readonly wasmBinaryLoader: PaddleOcrWasmBinaryLoader

  /**
   * Observes the raw dictionary text once the sessions and the dictionary are
   * loaded.
   *
   * The hook runs after the dictionary has been validated against the
   * recognizer and before the sessions are exposed, so a consumer that
   * collects the static pipeline diagnostics observes the same initialization
   * order as before the lifecycle was extracted. It is absent on a normal run,
   * so a production engine never reads or hashes the model bytes a second time.
   */
  readonly onDictionaryLoaded?: (dictionaryText: string) => Promise<void>
}

/**
 * Owns the ONNX Runtime sessions and the model resources of a PaddleOCR engine.
 *
 * The lifecycle loads the pinned WASM runtime, creates the detector and the
 * recognizer, reads and validates the dictionary, and releases everything on
 * demand. Concurrent `initialize` calls share a single in-flight promise, and
 * an engine that has been released can be initialized again.
 */
export class PaddleOcrSessionLifecycle {
  /** Local asset paths of the runtime, the models and the dictionary. */
  private readonly paths: PaddleOcrAssetPaths

  /** Creates the ONNX Runtime sessions. */
  private readonly sessionFactory: PaddleOcrSessionFactory

  /** Timeout applied to the ONNX Runtime Web WASM backend initialization. */
  private readonly wasmInitTimeoutMs: number

  /** Downloads the ONNX Runtime Web WASM binary before the sessions are created. */
  private readonly wasmBinaryLoader: PaddleOcrWasmBinaryLoader

  /** Optional observer of the raw dictionary text, run once per load. */
  private readonly onDictionaryLoaded?: (dictionaryText: string) => Promise<void>

  /** DB text-detection session, or `null` when the engine is released. */
  private detector: PaddleOcrSession | null = null

  /** CTC text-recognition session, or `null` when the engine is released. */
  private recognizer: PaddleOcrSession | null = null

  /** Ordered characters of the recognition model. */
  private dictionary: string[] = []

  /** In-flight initialization, shared by concurrent `initialize` calls. */
  private initializePromise: Promise<void> | null = null

  /**
   * Create a session lifecycle.
   *
   * Args:
   *   options: Asset paths, session factory, loaders and the optional
   *     dictionary observer.
   */
  constructor(options: PaddleOcrSessionLifecycleOptions) {
    this.paths = options.paths
    this.sessionFactory = options.sessionFactory
    this.wasmInitTimeoutMs = options.wasmInitTimeoutMs
    this.wasmBinaryLoader = options.wasmBinaryLoader
    this.onDictionaryLoaded = options.onDictionaryLoaded
  }

  /** Whether the detector and the recognizer are loaded. */
  get isInitialized(): boolean {
    return this.detector !== null && this.recognizer !== null
  }

  /**
   * The loaded sessions and dictionary, or `null` when the engine is not
   * initialized.
   */
  get sessions(): PaddleOcrLoadedSessions | null {
    const detector = this.detector
    const recognizer = this.recognizer
    if (!detector || !recognizer) {
      return null
    }
    return { detector, recognizer, dictionary: this.dictionary }
  }

  /**
   * Load the detector, the recognizer and the character dictionary.
   *
   * ONNX Runtime Web is configured to load its WASM binaries from the local
   * runtime directory, so the whole initialization stays on the application
   * origin. Calling `initialize` on an already initialized lifecycle is a
   * no-op; overlapping calls share a single in-flight initialization.
   *
   * Args:
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the sessions are ready.
   *
   * Raises:
   *   PaddleOcrEngineError: When a model or the dictionary cannot be loaded
   *     from the local origin. The code is `initialization_failed`.
   */
  async initialize(onProgress?: OCRProgressCallback): Promise<void> {
    if (this.isInitialized) {
      return
    }

    if (!this.initializePromise) {
      this.initializePromise = this.load(onProgress)
    }

    return this.initializePromise
  }

  /** Load the ONNX sessions and the dictionary, reporting progress. */
  private async load(onProgress?: OCRProgressCallback): Promise<void> {
    let detector: PaddleOcrSession | null = null
    let recognizer: PaddleOcrSession | null = null

    try {
      ort.env.wasm.wasmPaths = `${this.paths.runtimePath}/`
      // The ONNX Runtime default disables the WASM init timeout, so a stalled
      // runtime would hang initialization forever; the bound turns that into a
      // typed failure.
      ort.env.wasm.initTimeout = this.wasmInitTimeoutMs

      // ONNX Runtime downloads its WASM binary while initializing the WASM
      // backend, and that whole phase is bounded by `initTimeout`. The binary
      // is tens of megabytes and the first load is a cold download, so letting
      // ONNX Runtime fetch it would time out on a slow connection. Fetching it
      // here and handing the bytes to the runtime keeps the download out of the
      // bounded initialization, so only the compilation counts against the
      // timeout.
      onProgress?.(createOCRProgress('initializing', 0.05))
      ort.env.wasm.wasmBinary = await this.loadWasmBinary()

      onProgress?.(createOCRProgress('initializing', 0.4))
      detector = await this.sessionFactory(this.paths.detectorModelPath, 'detector')

      onProgress?.(createOCRProgress('initializing', 0.7))
      recognizer = await this.sessionFactory(this.paths.recognizerModelPath, 'recognizer')

      const { characters: dictionary, text: dictionaryText } = await this.loadDictionary()

      // The recognizer's class count is only observable from its output shape,
      // so it is read once here, before the engine starts accepting work. This
      // keeps the model/dictionary guard independent of the image content (an
      // empty page never reaches `recognizeBox`) and avoids re-checking it for
      // every detected box.
      await this.validateRecognizerDictionary(recognizer, dictionary)

      // The identity of the models and the dictionary is only observed when a
      // diagnostic report is being assembled, so a production run never reads
      // the model bytes a second time.
      await this.onDictionaryLoaded?.(dictionaryText)

      this.detector = detector
      this.recognizer = recognizer
      this.dictionary = dictionary
      // Ownership moved to the lifecycle, so the locals must not be released by
      // the failure path below.
      detector = null
      recognizer = null
      onProgress?.(createOCRProgress('initializing', 1))
    } catch (error) {
      // A session created before the failure is released here: assigning the
      // locals to the lifecycle only happens once the whole load succeeded, so a
      // failure in a later step would otherwise leak the earlier session and
      // its WASM heap.
      await detector?.release().catch(() => undefined)
      await recognizer?.release().catch(() => undefined)
      await this.releaseSessions()
      throw new PaddleOcrEngineError(
        'initialization_failed',
        `Failed to initialize the PaddleOCR engine: ${describeError(error)}`,
      )
    } finally {
      this.initializePromise = null
    }
  }

  /**
   * Confirm that the recognizer's class count matches the dictionary.
   *
   * The recognizer emits one class per dictionary character plus the CTC blank,
   * but that count is only observable from its output shape. A single warm-up
   * inference on a minimal crop therefore runs right after the model and the
   * dictionary are loaded, so a model/dictionary mismatch fails the
   * initialization instead of going unnoticed on an empty page.
   *
   * Args:
   *   recognizer: The recognizer session to probe.
   *   dictionary: The recognizer's character list.
   *
   * Raises:
   *   PaddleOcrEngineError: When the recognizer returns no output or its class
   *     count does not match the dictionary.
   */
  private async validateRecognizerDictionary(
    recognizer: PaddleOcrSession,
    dictionary: readonly string[],
  ): Promise<void> {
    const inputSize = computeRecognizerInputSize(1, 1)
    const rgba = new Uint8ClampedArray(inputSize.width * inputSize.height * 4)
    const data = normalizeRgbaToNCHW(
      rgba,
      inputSize.width,
      inputSize.height,
      PADDLE_OCR_RECOGNIZER_NORMALIZE,
    )
    const tensor = new ort.Tensor('float32', data, [1, 3, inputSize.height, inputSize.width])

    const inputName = recognizer.inputNames[0] ?? 'x'
    const outputs = await recognizer.run({ [inputName]: tensor })
    const outputName = recognizer.outputNames[0] ?? 'softmax_0.tmp_0'
    const output = outputs[outputName]
    if (!output) {
      throw new PaddleOcrEngineError(
        'initialization_failed',
        `The recognizer returned no output named '${outputName}'`,
      )
    }

    const dims = output.dims
    const classCount = dims[dims.length - 1] ?? 0
    assertRecognizerDictionaryMatchesModel(classCount, dictionary.length)
  }

  /**
   * Download the ONNX Runtime Web WASM binary from the local origin.
   *
   * Returns:
   *   The bytes of the pinned runtime binary.
   *
   * Raises:
   *   PaddleOcrEngineError: When the binary cannot be downloaded from the
   *     local origin. The code is `initialization_failed`; the engine never
   *     falls back to a remote source.
   */
  private loadWasmBinary(): Promise<ArrayBuffer> {
    return this.wasmBinaryLoader(`${this.paths.runtimePath}/${ONNXRUNTIME_WEB_WASM_BINARY_FILE}`)
  }

  /**
   * Load the recognition dictionary from the local origin.
   *
   * The characters of the file are turned into the recognizer's class list,
   * including the trailing `use_space_char` space of the pinned model, so the
   * class index of a decoded character matches the dictionary position.
   *
   * Returns:
   *   The recognizer's character list together with the raw dictionary text, so
   *   the caller can describe the dictionary without reading it again.
   *
   * Raises:
   *   PaddleOcrEngineError: When the dictionary is not available locally. The
   *     code is `initialization_failed`; the engine never falls back to a
   *     remote source.
   */
  private async loadDictionary(): Promise<{ characters: string[]; text: string }> {
    if (typeof fetch !== 'function') {
      throw new PaddleOcrEngineError(
        'initialization_failed',
        'Cannot load the OCR dictionary: fetch is not available',
      )
    }

    const response = await fetch(this.paths.dictionaryPath)
    if (!response.ok) {
      throw new PaddleOcrEngineError(
        'initialization_failed',
        `OCR dictionary is missing: ${this.paths.dictionaryPath} (HTTP ${response.status})`,
      )
    }

    const text = await response.text()
    const dictionary = buildPaddleOcrCharacterList(text)
    if (dictionary.length === 0) {
      throw new PaddleOcrEngineError('initialization_failed', 'OCR dictionary is empty')
    }
    return { characters: dictionary, text }
  }

  /**
   * Release the ONNX Runtime sessions and the dictionary.
   *
   * The lifecycle can be initialized again afterwards. Calling `release` on a
   * lifecycle that is not initialized is a no-op.
   *
   * Returns:
   *   A promise that resolves once the sessions have been released.
   */
  async release(): Promise<void> {
    this.initializePromise = null
    await this.releaseSessions()
  }

  /** Release the sessions, ignoring individual release failures. */
  private async releaseSessions(): Promise<void> {
    const detector = this.detector
    const recognizer = this.recognizer
    this.detector = null
    this.recognizer = null
    this.dictionary = []

    await detector?.release().catch(() => undefined)
    await recognizer?.release().catch(() => undefined)
  }
}
