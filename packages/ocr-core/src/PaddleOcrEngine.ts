/**
 * `OCREngine` implementation backed by PaddleOCR models and ONNX Runtime Web.
 *
 * This is the standalone, fully offline prototype investigated for the
 * alternative OCR engine: the DB text detector and the East-Slavic CTC
 * recognizer are executed with ONNX Runtime Web (WASM backend) inside the
 * browser, and every model, dictionary and WASM binary is loaded from the
 * application origin (see {@link createPaddleOcrAssetPaths}). The engine
 * performs no network access to any external host; when an asset is missing the
 * local fetch fails and the engine reports a typed error instead of falling
 * back to a CDN.
 *
 * The heavy, testable parts live in dedicated modules: probability-map
 * post-processing, CTC decoding, box ordering and tensor normalization
 * (`paddleOcrPostprocess`, `paddleOcrPreprocess`), the session and model
 * lifecycle (`paddleOcrSessionLifecycle`), the raster access and working-image
 * preparation (`paddleOcrWorkingImage`), the detector and recognizer inference
 * (`paddleOcrInference`), the bounded additional recognition
 * (`paddleOcrAdditionalRecognition`) and the read-only document inspection
 * (`paddleOcrDocumentInspection`). This class keeps only the orchestration of a
 * recognition — progress, timing, preprocessing, detection, first-pass
 * recognition, mapping and diagnostics — mirroring the structure of
 * {@link TesseractEngine}.
 *
 * The ONNX session factory and the raster accessor are injectable so the full
 * recognition path can be exercised with fakes, without a real model or a
 * browser canvas.
 */

import type {
  PipelineDictionaryInfo,
  PipelineModelIdentity,
  PipelineStageDiagnostics,
  RecognitionCrop,
  RegionGeometry,
} from './PipelineDiagnostics.ts'
import type { OCRImageSource } from './OCRImage.ts'
import type { OCREngine, RecognizeOptions } from './OCREngine.ts'
import type { OCRDocument } from './OCRDocument.ts'
import {
  defaultOCRPreprocessingDiagnosticsBuilder,
  type OCRPreprocessingDiagnosticsBuilder,
} from './OCRPreprocessingDiagnosticsBuilder.ts'
import type { OCRProgressCallback } from './OCRProgress.ts'
import { createOCRProgress } from './OCRProgress.ts'
import type { OCRAdditionalRecognitionStrategy } from './OCRAdditionalRecognition.ts'
import type { OCRRecognizedDocumentInspector } from './OCRDocumentInspection.ts'
import {
  preprocessImageForOCR,
  type ImagePreprocessOptions,
  type PreprocessingProfile,
} from '@confidentscan/image-processing'
import { applyAdditionalRecognition, toRegionGeometry } from './paddleOcrAdditionalRecognition.ts'
import { createPaddleOcrAssetPaths, type PaddleOcrAssetPaths } from './paddleOcrAssets.ts'
import { inspectDocument } from './paddleOcrDocumentInspection.ts'
import {
  buildPipelineDiagnosticsReport,
  type PaddleOcrDiagnosticsSink,
  type PaddleOcrPipelineDiagnosticsSink,
} from './paddleOcrImageDiagnostics.ts'
import {
  detectPaddleOcrTextBoxes,
  recognizePaddleOcrBox,
  type BoxRecognitionResult,
  type PaddleOcrInferenceDeps,
  type PaddleRecognizerOutputObserver,
} from './paddleOcrInference.ts'
import {
  mapPaddleOcrResultToOCRDocument,
  type PaddleOcrBlockEnricher,
} from './paddleOcrPageMapping.ts'
import {
  buildPaddleOcrTextLines,
  filterPaddleOcrTextLines,
  type PaddleOcrTextLine,
} from './paddleOcrPostprocess.ts'
import { type DetectorInputSizeOptions } from './paddleOcrPreprocess.ts'
import {
  DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS,
  PaddleOcrEngineError,
  PaddleOcrSessionLifecycle,
  defaultModelAssetLoader,
  defaultSessionFactory,
  defaultWasmBinaryLoader,
  describeError,
  type PaddleOcrModelAssetLoader,
  type PaddleOcrSessionFactory,
  type PaddleOcrWasmBinaryLoader,
} from './paddleOcrSessionLifecycle.ts'
import { collectPaddleOcrStaticDiagnostics } from './paddleOcrStaticDiagnostics.ts'
import {
  createDefaultRaster,
  prepareWorkingImage,
  preprocessingWarnings,
  readImageDimensions,
  releaseRaster,
  resolvePreprocessOptions,
  type PaddleOcrPreprocessImage,
  type PaddleOcrRaster,
} from './paddleOcrWorkingImage.ts'

export {
  DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS,
  PaddleOcrEngineError,
  type PaddleOcrModelAssetLoader,
  type PaddleOcrSession,
  type PaddleOcrSessionFactory,
  type PaddleOcrSessionRole,
  type PaddleOcrTensor,
  type PaddleOcrWasmBinaryLoader,
} from './paddleOcrSessionLifecycle.ts'

export { MAX_DOCUMENT_INSPECTION_INFERENCES } from './paddleOcrDocumentInspection.ts'

/**
 * Neutral application version reported when the composition root supplies none.
 *
 * The engine never reads the application build metadata itself; the composition
 * root passes the real value, and this placeholder keeps a diagnostic report
 * well-formed in a test or a standalone engine.
 */
const DEFAULT_APPLICATION_VERSION = '0.0.0-dev'

/** Neutral application commit reported when the composition root supplies none. */
const DEFAULT_APPLICATION_COMMIT = 'unknown'

/**
 * Preprocessing options applied by default before every recognition.
 *
 * Like the production preprocessing of {@link TesseractEngine} the image is
 * converted to grayscale without binarization and left untouched by the median
 * filter, so the `preprocessingEnabled` switch controls the same stages for
 * both engines. Unlike Tesseract, the image is kept at its original resolution
 * (no fixed upscale): the detector scales the page itself (see
 * {@link PRODUCTION_PADDLE_OCR_DETECTOR_INPUT_SIZE_OPTIONS}), so upscaling the
 * raster here only wastes memory without adding detail. A caller that
 * constructs an engine with explicit `preprocess` overrides replaces these
 * defaults.
 */
export const PRODUCTION_PADDLE_OCR_PREPROCESS_OPTIONS = {
  enabled: true,
  scale: 1,
  binarization: 'none',
  medianFilter: false,
} as const satisfies ImagePreprocessOptions

/**
 * Detector input sizing applied by default before every detection.
 *
 * The DB detector resizes its input itself: the PaddleOCR 3.x detector uses a
 * `min` limit type with a maximum side of 4000, so a page is only downscaled
 * when it is genuinely huge. Capping the longest side at a small value here
 * would shrink the page below its native resolution and hide small glyphs from
 * the detector, so the production path allows a longer side than the
 * conservative library default.
 */
export const PRODUCTION_PADDLE_OCR_DETECTOR_INPUT_SIZE_OPTIONS = {
  limitSideLength: 1600,
} as const satisfies DetectorInputSizeOptions

export type { PaddleOcrPreprocessImage, PaddleOcrRaster } from './paddleOcrWorkingImage.ts'
export type {
  PaddleRecognizerOutputObservation,
  PaddleRecognizerOutputObserver,
} from './paddleOcrInference.ts'

/** Options that tune how {@link PaddleOcrEngine} is constructed. */
export interface PaddleOcrEngineOptions {
  /**
   * Overrides for the local asset paths.
   *
   * Primarily useful in tests; production code relies on the paths derived
   * from the deployment base URL.
   */
  readonly paths?: PaddleOcrAssetPaths

  /**
   * Creates the ONNX Runtime sessions.
   *
   * Defaults to sessions backed by ONNX Runtime Web; tests inject fakes to
   * exercise the full recognition path without a real model.
   */
  readonly sessionFactory?: PaddleOcrSessionFactory

  /**
   * Provides the page and crop pixels.
   *
   * Defaults to a canvas-backed rasterizer; tests inject a fake.
   */
  readonly raster?: PaddleOcrRaster

  /**
   * Timeout for the ONNX Runtime Web WASM backend initialization, in
   * milliseconds.
   *
   * Defaults to {@link DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS}. The value is
   * applied to `ort.env.wasm.initTimeout` before the sessions are created, so a
   * stalled WASM runtime fails instead of hanging.
   */
  readonly wasmInitTimeoutMs?: number

  /**
   * Downloads the ONNX Runtime Web WASM binary.
   *
   * Defaults to a same-origin `fetch` of the pinned runtime binary. The binary
   * is fetched by the engine (rather than by ONNX Runtime during WASM
   * initialization) so the multi-megabyte cold download is not bound by
   * {@link PaddleOcrEngineOptions.wasmInitTimeoutMs}. Tests inject a fake so no
   * real runtime is downloaded.
   */
  readonly wasmBinaryLoader?: PaddleOcrWasmBinaryLoader

  /**
   * Overrides for the image preprocessing that runs before recognition.
   *
   * The production preprocessing is applied by default (see
   * {@link PRODUCTION_PADDLE_OCR_PREPROCESS_OPTIONS}); pass `{ enabled: false }`
   * to recognize the original image bytes untouched. When provided, the options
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

  /**
   * Optional consumer-provided enrichment of a recognized text block.
   *
   * The engine maps each recognized line to a neutral block and merges the
   * extra fields the enricher returns. The default enricher returns nothing, so
   * a standalone engine produces plain neutral blocks; an application that
   * interprets the opaque additional-recognition evidence supplies its own
   * enricher here and never makes the engine interpret it.
   */
  readonly enrichBlock?: PaddleOcrBlockEnricher

  /**
   * Runs the preprocessing stage of a recognition.
   *
   * Defaults to {@link preprocessImageForOCR}. Tests inject a fake to assert the
   * exact image handed to the detector without a canvas implementation.
   */
  readonly preprocessImage?: PaddleOcrPreprocessImage

  /**
   * Overrides for the detector input sizing applied before every detection.
   *
   * The production sizing is applied by default (see
   * {@link PRODUCTION_PADDLE_OCR_DETECTOR_INPUT_SIZE_OPTIONS}); when provided,
   * the options are merged over the production defaults, so a diagnostic engine
   * can, for example, request a larger detector input without changing the
   * shared production constants.
   */
  readonly detectorInputSizeOptions?: DetectorInputSizeOptions

  /**
   * Optional sink receiving image snapshots for every recognition.
   *
   * When omitted the engine collects no diagnostics and the production path is
   * unchanged. When provided, the sink receives the original image, the image
   * produced by preprocessing, the raster drawn for the detector and every crop
   * drawn for the recognizer, so two runs can be compared image by image.
   */
  readonly diagnostics?: PaddleOcrDiagnosticsSink

  /**
   * Optional sink receiving a per-stage pipeline report for every recognition.
   *
   * When omitted the engine collects no pipeline diagnostics and the production
   * path is unchanged. When provided, the engine hashes the model assets (using
   * {@link PaddleOcrEngineOptions.modelAssetLoader}) and the dictionary and
   * emits one report per recognition with the identity of the models, the
   * numeric characteristics of the tensors, the detected regions, the
   * recognition crops, the duration of every stage and the warnings and errors.
   * The report never carries recognized text, so it is safe to log on an
   * anonymized or synthetic image.
   */
  readonly pipelineDiagnostics?: PaddleOcrPipelineDiagnosticsSink

  /**
   * Optional observer receiving the first-pass recognizer output for every
   * detected box.
   *
   * When omitted the engine collects no recognizer output and the production
   * path is unchanged. When provided, the observer is called synchronously
   * after the ordinary greedy decode with the already computed class
   * probabilities of the first-pass crop. It is a best-effort, read-only hook:
   * its exception is swallowed so it never changes the recognized text or fails
   * the recognition, and the tensor is not retained afterwards. Warm-up and the
   * bounded additional recognition are not observed.
   */
  readonly recognizerOutputObserver?: PaddleRecognizerOutputObserver

  /**
   * Reads the bytes of a model asset so its identity can be hashed.
   *
   * Defaults to a same-origin `fetch` of the model path. The loader is only
   * consulted when {@link PaddleOcrEngineOptions.pipelineDiagnostics} is set;
   * tests inject a fake so no real model is downloaded.
   */
  readonly modelAssetLoader?: PaddleOcrModelAssetLoader

  /**
   * Version reported in the header of a pipeline diagnostic report.
   *
   * Supplied by the composition root, so the engine never reads the application
   * build metadata itself. Defaults to a neutral development placeholder.
   */
  readonly applicationVersion?: string

  /**
   * Commit (or build identifier) reported in the header of a pipeline
   * diagnostic report.
   *
   * Supplied by the composition root next to {@link applicationVersion}, so a
   * report can identify the exact revision the engine ran in. Defaults to a
   * neutral placeholder.
   */
  readonly applicationCommit?: string

  /**
   * Optional application-supplied additional-recognition strategy.
   *
   * When omitted the engine performs no additional recognition: it recognizes
   * every detected region exactly once. When provided, the engine offers the
   * neutral first-pass lines to the strategy after the first pass and attaches
   * the returned, opaque, serializable evidence to the matching lines. The
   * engine never interprets the evidence and never makes an application
   * decision, so a consumer strategy is injected here by its composition root
   * rather than known to the engine.
   */
  readonly additionalRecognition?: OCRAdditionalRecognitionStrategy

  /**
   * Optional read-only inspector of the finished recognized document.
   *
   * When omitted the engine performs no inspection and the production path is
   * unchanged. When provided, the engine calls the inspector once per
   * recognition, after the ordinary {@link OCRDocument} has been formed
   * (including any applied prefix retry and the preprocessing metadata) and
   * before the working raster is released and the pipeline report is emitted.
   * The inspector receives the document, the bindings of its surviving blocks
   * to the first-pass lines and a bounded technical operation that re-reads
   * slices of one existing line along its baseline. It is a diagnostic
   * observer: it cannot replace the recognized text, its exception never
   * changes the document, and the slice reader is only valid for the duration
   * of the call.
   */
  readonly inspectRecognizedDocument?: OCRRecognizedDocumentInspector

  /**
   * Monotonic clock used to time the pipeline stages.
   *
   * Defaults to `performance.now()` when available and `Date.now()` otherwise.
   * The override exists so tests can pin deterministic stage durations.
   */
  readonly now?: () => number
}

/** Monotonic clock used to time the pipeline stages, in milliseconds. */
function monotonicNow(): number {
  const performance = globalThis.performance
  if (performance && typeof performance.now === 'function') {
    return performance.now()
  }
  return Date.now()
}

/**
 * Scale a recognized line from the working image back to the original upload.
 *
 * Args:
 *   line: Recognized line in the coordinate system of the working image.
 *   ratioX: Horizontal working-to-original ratio.
 *   ratioY: Vertical working-to-original ratio.
 *
 * Returns:
 *   The line with its box expressed in the coordinate system of the original
 *   image; the text and confidence are preserved.
 */
function scaleLineToOriginal(
  line: PaddleOcrTextLine,
  ratioX: number,
  ratioY: number,
): PaddleOcrTextLine {
  const rotation = line.box.rotation
  const rotationScale = Math.sqrt(ratioX * ratioY)
  return {
    ...line,
    box: {
      ...line.box,
      x: line.box.x * ratioX,
      y: line.box.y * ratioY,
      width: line.box.width * ratioX,
      height: line.box.height * ratioY,
      ...(rotation
        ? {
            rotation: {
              angle: rotation.angle,
              length: rotation.length * rotationScale,
              thickness: rotation.thickness * rotationScale,
            },
          }
        : {}),
    },
  }
}

/** {@link OCREngine} implementation backed by PaddleOCR and ONNX Runtime Web. */
export class PaddleOcrEngine implements OCREngine {
  /** Local asset paths handed to the engine. */
  private readonly paths: PaddleOcrAssetPaths

  /** Creates the ONNX Runtime sessions. */
  private readonly sessionFactory: PaddleOcrSessionFactory

  /** Provides the page and crop pixels. */
  private readonly raster: PaddleOcrRaster

  /** Collaborators shared by the detector and the recognizer inference. */
  private readonly inference: PaddleOcrInferenceDeps

  /** Timeout applied to the ONNX Runtime Web WASM backend initialization. */
  private readonly wasmInitTimeoutMs: number

  /** Downloads the ONNX Runtime Web WASM binary before the sessions are created. */
  private readonly wasmBinaryLoader: PaddleOcrWasmBinaryLoader

  /** Options of the preprocessing stage that runs before recognition. */
  private readonly preprocessOptions: ImagePreprocessOptions

  /** Optional consumer-provided raster profile of the preprocessing stage. */
  private readonly preprocessingProfile?: PreprocessingProfile<unknown>

  /** Builder that describes the applied preprocessing of each run. */
  private readonly describePreprocessing: OCRPreprocessingDiagnosticsBuilder

  /** Optional consumer-provided enrichment of a recognized text block. */
  private readonly enrichBlock?: PaddleOcrBlockEnricher

  /** Runs the preprocessing stage of a recognition. */
  private readonly preprocessImage: PaddleOcrPreprocessImage

  /** Detector input sizing applied before every detection. */
  private readonly detectorInputSizeOptions: DetectorInputSizeOptions

  /** Optional sink receiving image snapshots for every recognition. */
  private readonly diagnostics?: PaddleOcrDiagnosticsSink

  /** Optional sink receiving a per-stage pipeline report for every recognition. */
  private readonly pipelineDiagnostics?: PaddleOcrPipelineDiagnosticsSink

  /** Optional observer receiving the first-pass recognizer output. */
  private readonly recognizerOutputObserver?: PaddleRecognizerOutputObserver

  /** Reads the bytes of a model asset so its identity can be hashed. */
  private readonly modelAssetLoader: PaddleOcrModelAssetLoader

  /** Version reported in the header of a pipeline diagnostic report. */
  private readonly applicationVersion: string

  /** Commit reported in the header of a pipeline diagnostic report. */
  private readonly applicationCommit: string

  /** Application-supplied additional-recognition strategy, or `undefined`. */
  private readonly additionalRecognition?: OCRAdditionalRecognitionStrategy

  /** Consumer-supplied document inspector, or `undefined`. */
  private readonly inspectRecognizedDocument?: OCRRecognizedDocumentInspector

  /** Monotonic clock used to time the pipeline stages. */
  private readonly now: () => number

  /** Identity of the models, resolved when pipeline diagnostics are enabled. */
  private modelIdentities: PipelineModelIdentity[] = []

  /** Description of the dictionary, resolved when pipeline diagnostics are enabled. */
  private dictionaryInfo: PipelineDictionaryInfo | null = null

  /** Run-level warnings collected while resolving the static identities. */
  private readonly pipelineWarnings: string[] = []

  /** Lifecycle of the ONNX sessions and the model resources. */
  private readonly lifecycle: PaddleOcrSessionLifecycle

  /** Tail of the recognition queue used to serialize `recognize` calls. */
  private recognizeQueue: Promise<void> = Promise.resolve()

  /**
   * Create an engine.
   *
   * Args:
   *   options: Optional asset-path, session-factory and raster overrides.
   */
  constructor(options: PaddleOcrEngineOptions = {}) {
    this.paths = options.paths ?? createPaddleOcrAssetPaths()
    this.sessionFactory = options.sessionFactory ?? defaultSessionFactory
    this.raster = options.raster ?? createDefaultRaster()
    this.wasmInitTimeoutMs = options.wasmInitTimeoutMs ?? DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS
    this.wasmBinaryLoader = options.wasmBinaryLoader ?? defaultWasmBinaryLoader
    this.preprocessOptions = options.preprocess ?? PRODUCTION_PADDLE_OCR_PREPROCESS_OPTIONS
    this.preprocessingProfile = options.preprocessingProfile
    this.describePreprocessing =
      options.describePreprocessing ?? defaultOCRPreprocessingDiagnosticsBuilder
    this.enrichBlock = options.enrichBlock
    this.preprocessImage = options.preprocessImage ?? preprocessImageForOCR
    this.detectorInputSizeOptions = {
      ...PRODUCTION_PADDLE_OCR_DETECTOR_INPUT_SIZE_OPTIONS,
      ...options.detectorInputSizeOptions,
    }
    this.diagnostics = options.diagnostics
    this.pipelineDiagnostics = options.pipelineDiagnostics
    this.recognizerOutputObserver = options.recognizerOutputObserver
    this.modelAssetLoader = options.modelAssetLoader ?? defaultModelAssetLoader
    this.applicationVersion = options.applicationVersion ?? DEFAULT_APPLICATION_VERSION
    this.applicationCommit = options.applicationCommit ?? DEFAULT_APPLICATION_COMMIT
    this.additionalRecognition = options.additionalRecognition
    this.inspectRecognizedDocument = options.inspectRecognizedDocument
    this.now = options.now ?? monotonicNow
    this.inference = {
      raster: this.raster,
      detectorInputSizeOptions: this.detectorInputSizeOptions,
      diagnostics: this.diagnostics,
      pipelineDiagnostics: this.pipelineDiagnostics,
      recognizerOutputObserver: this.recognizerOutputObserver,
      dictionary: () => this.dictionary,
    }
    this.lifecycle = new PaddleOcrSessionLifecycle({
      paths: this.paths,
      sessionFactory: this.sessionFactory,
      wasmInitTimeoutMs: this.wasmInitTimeoutMs,
      wasmBinaryLoader: this.wasmBinaryLoader,
      ...(this.pipelineDiagnostics
        ? { onDictionaryLoaded: (text) => this.collectStaticDiagnostics(text) }
        : {}),
    })
  }

  /**
   * Load the detector, the recognizer and the character dictionary.
   *
   * ONNX Runtime Web is configured to load its WASM binaries from the local
   * runtime directory, so the whole initialization stays on the application
   * origin. Calling `initialize` on an already initialized engine is a no-op;
   * overlapping calls share a single in-flight initialization.
   *
   * Args:
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   *
   * Raises:
   *   PaddleOcrEngineError: When a model or the dictionary cannot be loaded
   *     from the local origin. The code is `initialization_failed`.
   */
  async initialize(onProgress?: OCRProgressCallback): Promise<void> {
    return this.lifecycle.initialize(onProgress)
  }

  /** Ordered characters of the recognition model, or an empty list before load. */
  private get dictionary(): readonly string[] {
    return this.lifecycle.sessions?.dictionary ?? []
  }

  /**
   * Resolve the identity of the models and the dictionary for diagnostics.
   *
   * Called once, after a successful initialization, when a pipeline diagnostic
   * sink is configured. The heavy lifting lives in
   * {@link collectPaddleOcrStaticDiagnostics}, which is separate from the ONNX
   * session lifecycle so a production run never reads or hashes a model a
   * second time.
   *
   * Args:
   *   dictionaryText: Raw text of the recognition dictionary.
   */
  private async collectStaticDiagnostics(dictionaryText: string): Promise<void> {
    const collected = await collectPaddleOcrStaticDiagnostics({
      dictionaryText,
      paths: this.paths,
      modelAssetLoader: this.modelAssetLoader,
    })
    this.dictionaryInfo = collected.dictionaryInfo
    this.modelIdentities = [...collected.modelIdentities]
    this.pipelineWarnings.push(...collected.warnings)
  }

  /**
   * Recognize text in an image and return the structured result.
   *
   * Recognition requests are queued and executed one after another. The image
   * is rasterized for the detector, the probability map is turned into boxes,
   * every box is cropped and decoded with the recognizer, and the result is
   * mapped to an {@link OCRDocument}.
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
   *   PaddleOcrEngineError: When the engine is not initialized or recognition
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

  /** Run a single recognition against the current sessions. */
  private async runRecognition(
    image: OCRImageSource | ImageBitmap,
    onProgress?: OCRProgressCallback,
    options?: RecognizeOptions,
  ): Promise<OCRDocument> {
    const preprocessOptions = resolvePreprocessOptions(this.preprocessOptions, options)
    const sessions = this.lifecycle.sessions
    if (!sessions) {
      const error = new PaddleOcrEngineError(
        'recognition_failed',
        'OCR engine is not initialized; call initialize() first',
      )
      this.emitPipelineReport([], [error.message], preprocessOptions.enabled === true)
      throw error
    }
    const detector = sessions.detector
    const recognizer = sessions.recognizer

    const dimensions = readImageDimensions(image)
    const preprocessingEnabled = preprocessOptions.enabled === true
    const stages: PipelineStageDiagnostics[] = []
    const runErrors: string[] = []

    try {
      onProgress?.(createOCRProgress('recognizing', 0.05))

      const preprocessStart = this.now()
      const working = await prepareWorkingImage({
        image,
        dimensions,
        preprocessOptions,
        preprocessImage: this.preprocessImage,
        describePreprocessing: this.describePreprocessing,
        preprocessingProfile: this.preprocessingProfile,
        diagnostics: this.diagnostics,
      })
      stages.push({
        stage: 'preprocessing',
        durationMs: this.now() - preprocessStart,
        inputs: [],
        outputs: [],
        regionCount: 0,
        regions: [],
        crops: [],
        warnings: preprocessingWarnings(preprocessingEnabled, working, image),
        errors: [],
      })

      const detectionStart = this.now()
      const detection = await detectPaddleOcrTextBoxes(this.inference, detector, working)
      const boxes = detection.boxes
      stages.push({
        stage: 'detection',
        durationMs: this.now() - detectionStart,
        inputs: detection.input === null ? [] : [detection.input],
        outputs: detection.output === null ? [] : [detection.output],
        regionCount: boxes.length,
        regions: boxes.map(toRegionGeometry),
        crops: [],
        warnings: [],
        errors: [],
      })

      const lines: BoxRecognitionResult[] = []
      const crops: RecognitionCrop[] = []
      const recognitionStart = this.now()

      for (let index = 0; index < boxes.length; index += 1) {
        const box = boxes[index]
        if (!box) {
          continue
        }
        const recognition = await recognizePaddleOcrBox(this.inference, recognizer, working, box, {
          detectorIndex: index,
          originalWidth: dimensions.width,
          originalHeight: dimensions.height,
        })
        lines.push(recognition)
        if (recognition.input !== null && recognition.output !== null) {
          crops.push({
            index: crops.length,
            box: toRegionGeometry(box),
            input: recognition.input,
            output: recognition.output,
            role: 'first-pass',
          })
        }
        onProgress?.(createOCRProgress('recognizing', 0.1 + (0.9 * (index + 1)) / boxes.length))
      }

      // The additional recognition is best-effort: an unexpected failure of the
      // application strategy must never fail the whole document, so it is
      // recorded as a stage warning and the first-pass result is kept. An engine
      // without a strategy performs no additional recognition at all.
      const additionalRecognitionWarnings: string[] = []
      let recognizedLines: readonly BoxRecognitionResult[] = lines
      if (this.additionalRecognition) {
        try {
          recognizedLines = await applyAdditionalRecognition(
            this.inference,
            this.additionalRecognition,
            recognizer,
            working,
            dimensions,
            boxes,
            lines,
            crops,
            (message) => additionalRecognitionWarnings.push(message),
          )
        } catch (error) {
          additionalRecognitionWarnings.push(
            `Additional recognition failed: ${describeError(error)}`,
          )
        }
      }

      // The recognition stage is pushed before the document is mapped so a
      // failure while mapping (a throwing consumer enricher) still leaves the
      // stage in the report. The crop-derived fields are refreshed after the
      // document inspection, which may append bounded diagnostic crops of its
      // own, so those crops are reflected without being mixed into the detector
      // geometry or the first-pass region count.
      const recognitionStage = {
        stage: 'recognition' as const,
        durationMs: this.now() - recognitionStart,
        inputs: crops.map((crop) => crop.input),
        outputs: crops.map((crop) => crop.output),
        regionCount: crops.length,
        regions: [] as RegionGeometry[],
        crops,
        warnings: additionalRecognitionWarnings,
        errors: [] as string[],
      }
      stages.push(recognitionStage)

      onProgress?.(createOCRProgress('recognizing', 1))
      // Drop recognized garbage before it becomes a text block: a line below
      // the confidence or height threshold is far more likely to be noise than
      // real text.
      const workingLines = filterPaddleOcrTextLines(buildPaddleOcrTextLines(boxes, recognizedLines))
      // Boxes are expressed in the coordinate system of the working image; map
      // them back to the original upload so a preprocessing upscale never leaks
      // into the reported bounds.
      const originalLines =
        working.scale === 1
          ? workingLines
          : workingLines.map((line) =>
              scaleLineToOriginal(
                line,
                dimensions.width / working.width,
                dimensions.height / working.height,
              ),
            )
      const document = {
        ...mapPaddleOcrResultToOCRDocument(originalLines, dimensions, true, this.enrichBlock),
        preprocessing: working.preprocessing,
      }

      // The document inspection is a best-effort, read-only observation of the
      // finished document: it may re-read a bounded number of line slices, but
      // its exception is swallowed so the document is returned unchanged. It
      // runs while the working raster is still open, so the crop reader stays
      // valid only inside the call.
      if (this.inspectRecognizedDocument) {
        await inspectDocument(
          this.inference,
          this.inspectRecognizedDocument,
          document,
          boxes,
          lines,
          workingLines,
          working,
          dimensions,
          recognizer,
          crops,
          additionalRecognitionWarnings,
        )
        recognitionStage.inputs = crops.map((crop) => crop.input)
        recognitionStage.outputs = crops.map((crop) => crop.output)
        recognitionStage.regionCount = crops.length
      }

      this.emitPipelineReport(stages, runErrors, preprocessingEnabled)
      return document
    } catch (error) {
      const message =
        error instanceof PaddleOcrEngineError
          ? error.message
          : `Failed to recognize the image: ${describeError(error)}`
      runErrors.push(message)
      this.emitPipelineReport(stages, runErrors, preprocessingEnabled)

      if (error instanceof PaddleOcrEngineError) {
        throw error
      }
      throw new PaddleOcrEngineError(
        'recognition_failed',
        `Failed to recognize the image: ${describeError(error)}`,
      )
    } finally {
      releaseRaster(this.raster)
    }
  }

  /**
   * Emit a pipeline diagnostic report for a finished recognition.
   *
   * The report is assembled from the collected stage records and guarded
   * against personal or medical fields by
   * {@link buildPipelineDiagnosticsReport}. The method is a no-op when no
   * pipeline diagnostic sink is configured, so the production path is
   * unchanged.
   *
   * Args:
   *   stages: Stage records collected during the run.
   *   errors: Run-level errors collected during the run.
   *   preprocessingEnabled: Preprocessing mode the run used.
   */
  private emitPipelineReport(
    stages: readonly PipelineStageDiagnostics[],
    errors: readonly string[],
    preprocessingEnabled: boolean,
  ): void {
    const sink = this.pipelineDiagnostics
    if (!sink) {
      return
    }

    sink(
      buildPipelineDiagnosticsReport({
        applicationVersion: this.applicationVersion,
        applicationCommit: this.applicationCommit,
        processingDate: new Date().toISOString(),
        preprocessingEnabled,
        models: this.modelIdentities,
        dictionary: this.dictionaryInfo,
        stages,
        warnings: this.pipelineWarnings,
        errors,
      }),
    )
  }

  /**
   * Release the ONNX Runtime sessions and the dictionary.
   *
   * The engine can be initialized again afterwards. Calling `terminate` on an
   * engine that is not initialized is a no-op.
   *
   * Returns:
   *   A promise that resolves once the sessions have been released.
   */
  async terminate(): Promise<void> {
    await this.lifecycle.release()
  }
}
