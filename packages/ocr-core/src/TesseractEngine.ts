/**
 * `OCREngine` implementation backed by Tesseract.js.
 *
 * The engine keeps a single long-lived Tesseract.js worker: initializing it
 * loads the Russian and English models once, and subsequent recognitions reuse
 * it. All runtime assets (worker script, WASM core and language models) are
 * served from the application origin, never from a CDN.
 *
 * The engine is single-flight: overlapping {@link TesseractEngine.initialize}
 * calls share one worker, and overlapping {@link TesseractEngine.recognize}
 * calls are queued and executed one after another. Serializing recognition
 * keeps the progress channel and the worker state consistent, and matches the
 * batch-processing design, where documents are recognized sequentially by a
 * single worker.
 */

import { createWorker, OEM, PSM } from 'tesseract.js'
import type { LoggerMessage, Worker, WorkerParams } from 'tesseract.js'

import {
  preprocessImageForOCR,
  type ImagePreprocessOptions,
  type PreprocessingProfile,
} from '@confidentscan/image-processing'

import type { OCRImageSource } from './OCRImage.ts'
import type { OCREngine, RecognizeOptions } from './OCREngine.ts'
import type { OCRError, OCRErrorCode } from './OCRError.ts'
import type { OCRDocument } from './OCRDocument.ts'
import {
  defaultOCRPreprocessingDiagnosticsBuilder,
  type OCRPreprocessingDiagnosticsBuilder,
} from './OCRPreprocessingDiagnosticsBuilder.ts'
import type { OCRProgressCallback, OCRProgressStatus } from './OCRProgress.ts'
import { createOCRProgress } from './OCRProgress.ts'
import { mapTesseractPageToOCRDocument, type ImageDimensions } from './tesseractPageMapping.ts'
import { OCR_LANGUAGES, createTesseractAssetPaths } from './tesseractAssets.ts'

/** Options that tune how {@link TesseractEngine} is constructed. */
export interface TesseractEngineOptions {
  /**
   * Overrides for the image preprocessing that runs before recognition.
   *
   * The production preprocessing is applied by default (see
   * {@link PRODUCTION_OCR_PREPROCESS_OPTIONS}); pass `{ enabled: false }` to
   * recognize the original image bytes untouched. When provided, the options
   * replace the production defaults.
   */
  readonly preprocess?: ImagePreprocessOptions

  /**
   * Optional consumer-provided raster profile.
   *
   * The neutral pipeline runs without any observation when this is omitted.
   * The Medical Parser worker composition injects its profile here, so the
   * subject-specific raster observation is attached only where the application
   * explicitly configures it. The profile carries behavior and is therefore
   * never serialized or sent over `postMessage`.
   */
  readonly preprocessingProfile?: PreprocessingProfile<unknown>

  /**
   * Optional consumer-provided description of the applied preprocessing.
   *
   * Defaults to the neutral
   * {@link defaultOCRPreprocessingDiagnosticsBuilder}. A consumer that observes
   * something subject-specific on the raster supplies its own builder here, so
   * the extra observation is attached only where the consumer explicitly
   * configures it and the engine never interprets it.
   */
  readonly describePreprocessing?: OCRPreprocessingDiagnosticsBuilder
}

/**
 * Recognition parameters applied to the Tesseract.js worker once, right after
 * it is created and before the first recognition.
 *
 * The target documents are single-block scans, so the page segmentation mode
 * is pinned to {@link PSM.SINGLE_BLOCK}: Tesseract then treats the whole page
 * as one uniform block of text instead of guessing a layout, which keeps the
 * line and paragraph structure stable on noisy scans. Interword spacing is
 * preserved so that label/value pairs separated by gaps stay apart in the
 * recognized text, and a fixed DPI is declared to suppress the "Invalid
 * resolution" warning on images that carry no resolution header.
 *
 * The values are deterministic and reference only the local Tesseract.js
 * runtime; applying them performs no network access.
 */
export const TESSERACT_RECOGNITION_PARAMETERS = {
  tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
  preserve_interword_spaces: '1',
  user_defined_dpi: '300',
} as const satisfies Partial<WorkerParams>

/**
 * Preprocessing options applied by default before every recognition.
 *
 * These are the production values: the image is enlarged by a fixed factor of
 * two, converted to grayscale without any binarization and left untouched by
 * the median filter. The language models, the OCR engine mode and the
 * recognition parameters are configured separately by
 * {@link TESSERACT_RECOGNITION_PARAMETERS} and {@link OCR_LANGUAGES}, so a
 * caller that constructs an engine without preprocessing overrides recognizes
 * documents with exactly this configuration.
 */
export const PRODUCTION_OCR_PREPROCESS_OPTIONS = {
  enabled: true,
  scale: 2,
  binarization: 'none',
  medianFilter: false,
} as const satisfies ImagePreprocessOptions

/**
 * Error thrown by {@link TesseractEngine} when initialization or recognition
 * fails.
 *
 * The instance satisfies the engine-agnostic {@link OCRError} contract so that
 * upper layers can inspect the machine-readable {@link OCRErrorCode}.
 */
export class TesseractEngineError extends Error implements OCRError {
  /** Stable reason for the failure. */
  readonly code: OCRErrorCode

  constructor(code: OCRErrorCode, message: string) {
    super(message)
    this.name = 'TesseractEngineError'
    this.code = code
  }
}

/** Turn an unknown thrown value into a human-readable message. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Check whether the given recognition input carries an {@link OCRImageSource}.
 *
 * Args:
 *   image: Recognition input passed to {@link TesseractEngine.recognize}.
 *
 * Returns:
 *   `true` when the input is an `OCRImageSource` rather than an `ImageBitmap`.
 */
function isImageSource(image: OCRImageSource | ImageBitmap): image is OCRImageSource {
  return 'blob' in image
}

/**
 * Read the intrinsic size of the source image in pixels.
 *
 * Args:
 *   image: Recognition input passed to {@link TesseractEngine.recognize}.
 *
 * Returns:
 *   The intrinsic width and height of the image, without any scaling or crop.
 */
function readImageDimensions(image: OCRImageSource | ImageBitmap): ImageDimensions {
  return { width: image.width, height: image.height }
}

/**
 * Convert a decoded bitmap into a PNG blob.
 *
 * Tesseract.js only reads strings, `Blob`/`File` objects, canvases and
 * `OffscreenCanvas`, so a raw `ImageBitmap` has to be rasterized first. An
 * `OffscreenCanvas` is preferred because it works without touching the DOM;
 * when it is unavailable the conversion falls back to a regular canvas.
 *
 * Args:
 *   bitmap: Decoded bitmap to convert.
 *
 * Returns:
 *   A PNG blob with the pixels of the bitmap.
 *
 * Raises:
 *   TesseractEngineError: When no 2D canvas context is available or the bitmap
 *     cannot be encoded. The code is `unsupported_image`.
 */
async function imageBitmapToBlob(bitmap: ImageBitmap): Promise<Blob> {
  const OffscreenCanvasCtor = globalThis.OffscreenCanvas
  if (typeof OffscreenCanvasCtor === 'function') {
    const canvas = new OffscreenCanvasCtor(bitmap.width, bitmap.height)
    const context = canvas.getContext('2d')
    if (!context) {
      throw new TesseractEngineError(
        'unsupported_image',
        'Cannot convert the image bitmap: the offscreen canvas has no 2D context',
      )
    }
    context.drawImage(bitmap, 0, 0)
    return canvas.convertToBlob()
  }

  if (typeof document === 'undefined') {
    throw new TesseractEngineError(
      'unsupported_image',
      'Cannot convert the image bitmap: no canvas implementation is available',
    )
  }

  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const context = canvas.getContext('2d')
  if (!context) {
    throw new TesseractEngineError(
      'unsupported_image',
      'Cannot convert the image bitmap: the canvas has no 2D context',
    )
  }
  context.drawImage(bitmap, 0, 0)

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) {
        resolve(blob)
      } else {
        reject(
          new TesseractEngineError(
            'unsupported_image',
            'Cannot convert the image bitmap to a blob',
          ),
        )
      }
    }, 'image/png')
  })
}

/**
 * Convert the recognition input into a value Tesseract.js can read.
 *
 * `OCRImageSource` exposes the original file bytes, which are passed through
 * without copying. `ImageBitmap` is rasterized to a PNG blob, because the
 * Tesseract.js browser loader cannot read a raw bitmap.
 *
 * Args:
 *   image: Recognition input passed to {@link TesseractEngine.recognize}.
 *
 * Returns:
 *   The original blob or the rasterized bitmap, ready for Tesseract.js.
 */
function toTesseractImage(image: OCRImageSource | ImageBitmap): Promise<Blob> {
  if (isImageSource(image)) {
    return Promise.resolve(image.blob)
  }

  return imageBitmapToBlob(image)
}

/** {@link OCREngine} implementation backed by Tesseract.js. */
export class TesseractEngine implements OCREngine {
  /** Long-lived Tesseract.js worker, or `null` when the engine is released. */
  private worker: Worker | null = null

  /** Options of the preprocessing stage that runs before recognition. */
  private readonly preprocessOptions: ImagePreprocessOptions

  /** Optional consumer-provided raster profile of the preprocessing stage. */
  private readonly preprocessingProfile?: PreprocessingProfile<unknown>

  /** Builder that describes the applied preprocessing of each run. */
  private readonly describePreprocessing: OCRPreprocessingDiagnosticsBuilder

  /**
   * Create an engine.
   *
   * Args:
   *   options: Optional overrides for the preprocessing stage and the raster
   *     profile.
   */
  constructor(options: TesseractEngineOptions = {}) {
    this.preprocessOptions = options.preprocess ?? PRODUCTION_OCR_PREPROCESS_OPTIONS
    this.preprocessingProfile = options.preprocessingProfile
    this.describePreprocessing =
      options.describePreprocessing ?? defaultOCRPreprocessingDiagnosticsBuilder
  }

  /** In-flight initialization, shared by concurrent `initialize` calls. */
  private initializePromise: Promise<void> | null = null

  /** Tail of the recognition queue used to serialize `recognize` calls. */
  private recognizeQueue: Promise<void> = Promise.resolve()

  /** Progress callback of the run that is currently in flight, if any. */
  private activeProgress: OCRProgressCallback | undefined

  /** Phase reported together with the progress of the current run. */
  private progressStatus: OCRProgressStatus = 'initializing'

  /**
   * Load the Tesseract.js worker and the Russian and English models.
   *
   * Calling `initialize` on an already initialized engine is a no-op. Overlapping
   * calls share a single in-flight initialization, so the worker is created at
   * most once until {@link terminate} is called. When calls overlap, only the
   * progress callback of the first one is used.
   *
   * Args:
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   *
   * Raises:
   *   TesseractEngineError: When the worker or its language data cannot be
   *     loaded, or when the recognition parameters cannot be applied. The code
   *     is `initialization_failed`.
   */
  async initialize(onProgress?: OCRProgressCallback): Promise<void> {
    if (this.worker) {
      return
    }

    if (!this.initializePromise) {
      this.initializePromise = this.createWorker(onProgress)
    }

    return this.initializePromise
  }

  /** Create the Tesseract.js worker, load its language data and apply the recognition parameters. */
  private async createWorker(onProgress?: OCRProgressCallback): Promise<void> {
    this.progressStatus = 'initializing'
    this.activeProgress = onProgress

    const paths = createTesseractAssetPaths()

    let worker: Worker | null = null

    try {
      worker = await createWorker(OCR_LANGUAGES.join('+'), OEM.LSTM_ONLY, {
        workerPath: paths.workerPath,
        langPath: paths.langPath,
        corePath: paths.corePath,
        // Tesseract.js defaults `workerBlobURL` to `true`, which spawns the
        // worker from a `blob:` URL whose script only does
        // `importScripts(<workerPath>)`. A `blob:` URL cannot act as the base
        // for resolving a path-only URL, so the browser rejects
        // `importScripts('/tesseract/worker.min.js')` as an invalid URL and the
        // worker never starts. Loading the script directly from `workerPath`
        // keeps the worker on a real HTTP(S) base, so both the worker itself
        // and its own `importScripts` of the WASM core resolve correctly.
        workerBlobURL: false,
        logger: (message) => this.handleProgress(message),
      })
      // Recognition parameters are applied before the worker is exposed, so the
      // first `recognize` call always runs with the configured page
      // segmentation mode and spacing behaviour.
      await worker.setParameters(TESSERACT_RECOGNITION_PARAMETERS)
      this.worker = worker
    } catch (error) {
      if (worker) {
        await worker.terminate().catch(() => undefined)
      }
      this.worker = null
      throw new TesseractEngineError(
        'initialization_failed',
        `Failed to initialize the OCR engine: ${describeError(error)}`,
      )
    } finally {
      this.activeProgress = undefined
      this.initializePromise = null
    }
  }

  /**
   * Recognize text in an image and return the structured result.
   *
   * Recognition requests are queued and executed one after another, so the
   * worker state and the progress callback always belong to the run that is
   * currently in flight. The image is preprocessed first (upscale, grayscale,
   * binarization); the recognized coordinates are mapped back to the coordinate
   * system of the original image with the reported upscale factor. When
   * preprocessing is disabled or unavailable, the original bytes are recognized
   * unchanged. An `ImageBitmap` is rasterized to a PNG blob before preprocessing,
   * because the Tesseract.js browser loader cannot read a raw bitmap.
   *
   * Args:
   *   image: Original image to recognize.
   *   onProgress: Optional callback receiving recognition progress.
   *   options: Optional per-run overrides. A `preprocessingEnabled` value
   *     overrides the preprocessing mode of the constructor for this run only.
   *
   * Returns:
   *   A promise resolving to the recognized {@link OCRDocument}.
   *
   * Raises:
   *   TesseractEngineError: When the engine is not initialized or recognition
   *     fails. The code is `recognition_failed`.
   */
  async recognize(
    image: OCRImageSource | ImageBitmap,
    onProgress?: OCRProgressCallback,
    options?: RecognizeOptions,
  ): Promise<OCRDocument> {
    const result = this.recognizeQueue.then(() => this.runRecognition(image, onProgress, options))
    this.recognizeQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /**
   * Resolve the preprocessing options for a single run.
   *
   * Run options take precedence over the constructor options: when the run
   * explicitly sets the preprocessing mode it overrides the engine-wide
   * setting, otherwise the engine-wide setting is used unchanged. This lets a
   * caller switch the mode between runs without re-creating the worker.
   *
   * Args:
   *   options: Optional per-run overrides.
   *
   * Returns:
   *   The preprocessing options to apply to this run.
   */
  private resolvePreprocessOptions(options?: RecognizeOptions): ImagePreprocessOptions {
    if (options?.preprocessingEnabled === undefined) {
      return this.preprocessOptions
    }

    return { ...this.preprocessOptions, enabled: options.preprocessingEnabled }
  }

  /** Run a single recognition against the current worker. */
  private async runRecognition(
    image: OCRImageSource | ImageBitmap,
    onProgress?: OCRProgressCallback,
    options?: RecognizeOptions,
  ): Promise<OCRDocument> {
    const worker = this.worker
    if (!worker) {
      throw new TesseractEngineError(
        'recognition_failed',
        'OCR engine is not initialized; call initialize() first',
      )
    }

    this.progressStatus = 'recognizing'
    this.activeProgress = onProgress

    try {
      // Tesseract.js only includes the structured `blocks` when they are
      // explicitly requested; the default output format carries `text` alone.
      const input = await toTesseractImage(image)
      // Resolve the preprocessing options once, so the image is transformed
      // with exactly the options the diagnostics describe.
      const preprocessOptions = this.resolvePreprocessOptions(options)
      const preprocessed = await preprocessImageForOCR(
        input,
        preprocessOptions,
        this.preprocessingProfile,
      )
      const result = await worker.recognize(preprocessed.blob, {}, { blocks: true })
      const document = mapTesseractPageToOCRDocument(
        result.data,
        readImageDimensions(image),
        preprocessed.scale,
      )
      // Attach the preprocessing description. The engine only stores what the
      // configured builder returns, so a consumer with a subject-specific
      // observation can enrich the neutral description without the engine
      // knowing about it.
      return {
        ...document,
        preprocessing: this.describePreprocessing(
          preprocessed,
          preprocessOptions,
          this.preprocessingProfile,
        ),
      }
    } catch (error) {
      if (error instanceof TesseractEngineError) {
        throw error
      }
      throw new TesseractEngineError(
        'recognition_failed',
        `Failed to recognize the image: ${describeError(error)}`,
      )
    } finally {
      this.activeProgress = undefined
    }
  }

  /**
   * Release the Tesseract.js worker and its language data.
   *
   * The engine can be initialized again afterwards. Calling `terminate` on an
   * engine that is not initialized is a no-op.
   *
   * Returns:
   *   A promise that resolves once the worker has been released.
   */
  async terminate(): Promise<void> {
    const worker = this.worker
    this.worker = null
    this.initializePromise = null
    this.activeProgress = undefined

    if (worker) {
      await worker.terminate()
    }
  }

  /** Forward a Tesseract.js log message to the callback of the current run. */
  private handleProgress(message: LoggerMessage): void {
    const callback = this.activeProgress
    if (!callback || !Number.isFinite(message.progress)) {
      return
    }

    callback(createOCRProgress(this.progressStatus, message.progress))
  }
}
