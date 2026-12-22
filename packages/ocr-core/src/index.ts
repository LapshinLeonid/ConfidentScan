/**
 * Public entry point of the neutral OCR core.
 *
 * The package holds the engine- and application-agnostic contracts of the OCR
 * stage: the neutral task and result types, the recognized document model and
 * its geometry, the native layout hierarchy, the technical OCR pipeline
 * diagnostics and the engine port and registry. It also owns the neutral OCR
 * implementations and their technical components (asset paths and caching,
 * PaddleOCR preprocessing/postprocessing, result mapping and image
 * diagnostics). Raster contracts such as the preprocessing diagnostics stay in
 * `@confidentscan/image-processing`; this package only consumes them. The heavy engines
 * are exposed on the `@confidentscan/ocr-core/tesseract` and
 * `@confidentscan/ocr-core/paddleocr` subpaths so importing this entry point never pulls
 * Tesseract.js or ONNX Runtime Web into a chunk that does not use them.
 *
 * The package never imports application or medical types, so a caller can
 * depend on it without pulling in a document model that is specific to one
 * application.
 *
 * Import everything from this single entry point:
 *
 * ```ts
 * import { type OCRTask, type OCRDocument, hasTextBlockBounds } from '@confidentscan/ocr-core'
 * ```
 */

export { isTextBounds, type TextBounds } from './TextBounds.ts'

export type { OCRImageSource } from './OCRImage.ts'

export {
  hasTextBlockBounds,
  isTextBlock,
  type OCRDocument,
  type TextBlock,
  type TextBlockRotation,
} from './OCRDocument.ts'

export {
  isOCRNativeBlock,
  isOCRNativeBounds,
  isOCRNativeLine,
  isOCRNativeParagraph,
  isOCRNativeStructure,
  type OCRNativeBlock,
  type OCRNativeBounds,
  type OCRNativeLine,
  type OCRNativeParagraph,
  type OCRNativeStructure,
} from './OCRStructure.ts'

export {
  OCR_ERROR_CODES,
  isOCRError,
  isOCRErrorCode,
  type OCRError,
  type OCRErrorCode,
} from './OCRError.ts'

export {
  OCR_PROGRESS_STATUSES,
  createOCRProgress,
  isOCRProgress,
  isOCRProgressStatus,
  type OCRProgress,
  type OCRProgressCallback,
  type OCRProgressStatus,
} from './OCRProgress.ts'

export {
  DEFAULT_OCR_ENGINE_ID,
  findOCREngine,
  isOCREngineId,
  isOCREngineStatus,
  listOCREngines,
  OCR_ENGINE_REGISTRY,
  OCR_ENGINE_STATUSES,
  type OCREngineDescriptor,
  type OCREngineId,
  type OCREngineStatus,
} from './OCREngineRegistry.ts'

export type { OCREngine, RecognizeOptions } from './OCREngine.ts'

export type { OCRTask, OCRTaskResult } from './OCRTask.ts'

export {
  OCR_WORKER_REQUEST_TYPES,
  OCR_WORKER_RESPONSE_TYPES,
  getOCRWorkerImageTransferables,
  getOCRWorkerRequestTransferables,
  isOCRWorkerImage,
  isOCRWorkerRequest,
  isOCRWorkerResponse,
  type OCRWorkerBitmapImage,
  type OCRWorkerBufferImage,
  type OCRWorkerErrorResponse,
  type OCRWorkerImage,
  type OCRWorkerInitRequest,
  type OCRWorkerProgressResponse,
  type OCRWorkerReadyResponse,
  type OCRWorkerRecognizeRequest,
  type OCRWorkerRequest,
  type OCRWorkerRequestType,
  type OCRWorkerResponse,
  type OCRWorkerResponseType,
  type OCRWorkerResultResponse,
  type OCRWorkerTerminateRequest,
} from './OCRWorkerProtocol.ts'

export { OCRWorkerRuntime, type OCREngineFactory, type OCRWorkerScope } from './OCRWorkerRuntime.ts'

export {
  OCROrchestratorError,
  OCRWorkerSession,
  isOCROrchestratorAbortError,
  type OCRWorkerSessionOptions,
} from './OCRWorkerSession.ts'

export {
  OCR_BATCH_STATUSES,
  OCROrchestrator,
  type OCRBatchProgress,
  type OCRBatchProgressCallback,
  type OCRBatchStatus,
  type OCROrchestratorOptions,
  type OCRTaskOutcome,
  type ProcessTasksOptions,
} from './OCROrchestrator.ts'

export type {
  OCRAdditionalCropReader,
  OCRAdditionalCropRequest,
  OCRAdditionalCropResult,
  OCRAdditionalRecognitionContext,
  OCRAdditionalRecognitionResult,
  OCRAdditionalRecognitionStrategy,
  OCRRecognitionAlignmentStep,
  OCRRecognitionGeometry,
  OCRRecognitionGeometryRotation,
  OCRRecognitionLine,
} from './OCRAdditionalRecognition.ts'

export type {
  OCRDocumentBlockBinding,
  OCRLineSliceReader,
  OCRLineSliceRequest,
  OCRLineSliceResult,
  OCRLineSliceRotation,
  OCRRecognizedDocumentInspectionContext,
  OCRRecognizedDocumentInspector,
} from './OCRDocumentInspection.ts'

export {
  PHI_FIELD_NAMES,
  PhiLeakError,
  assertNoPhiFields,
  findPhiFields,
  stripPhiFields,
  type PipelineDictionaryInfo,
  type PipelineDiagnosticsReport,
  type PipelineModelIdentity,
  type PipelineModelRole,
  type PipelineStageDiagnostics,
  type PipelineStageName,
  type RecognitionCrop,
  type RegionGeometry,
  type TensorStatistics,
} from './PipelineDiagnostics.ts'

export {
  defaultOCRPreprocessingDiagnosticsBuilder,
  type OCRPreprocessingDiagnosticsBuilder,
} from './OCRPreprocessingDiagnosticsBuilder.ts'

export { resolveOCRAssetUrl } from './ocrAssetUrl.ts'

export {
  OCR_ASSET_CACHE_NAME,
  OCR_ASSET_CACHE_ERROR_CODES,
  OCRAssetCacheError,
  clearOCRAssetCache,
  isOCRAssetCacheReady,
  precacheOCRAssets,
  type OCRAssetCache,
  type OCRAssetCacheErrorCode,
  type OCRAssetCacheOptions,
  type OCRAssetCacheStorage,
  type OCRAssetPrecacheResult,
} from './ocrAssetCache.ts'

export {
  OCR_LANGUAGES,
  TESSERACT_ASSET_DIRECTORIES,
  TESSERACT_CORE_FILES,
  TESSERACT_CORE_VERSION,
  TESSERACT_JS_VERSION,
  TESSERACT_TRAINEDDATA_EXTENSION,
  TESSERACT_WORKER_FILE,
  createTesseractAssetPaths,
  listOCRAssetUrls,
  type OCRLanguage,
  type TesseractAssetPaths,
} from './tesseractAssets.ts'

export {
  ONNXRUNTIME_WEB_VERSION,
  ONNXRUNTIME_WEB_WASM_BINARY_FILE,
  ONNXRUNTIME_WEB_WASM_FILES,
  PADDLE_OCR_ASSET_DIRECTORIES,
  PADDLE_OCR_DETECTOR_MODEL_BYTES,
  PADDLE_OCR_DETECTOR_MODEL_FILE,
  PADDLE_OCR_DETECTOR_MODEL_SHA256,
  PADDLE_OCR_DICTIONARY_BYTES,
  PADDLE_OCR_DICTIONARY_CHARACTER_COUNT,
  PADDLE_OCR_DICTIONARY_FILE,
  PADDLE_OCR_DICTIONARY_SHA256,
  PADDLE_OCR_MODEL_REVISION,
  PADDLE_OCR_RECOGNIZER_CLASS_COUNT,
  PADDLE_OCR_RECOGNIZER_MODEL_BYTES,
  PADDLE_OCR_RECOGNIZER_MODEL_FILE,
  PADDLE_OCR_RECOGNIZER_MODEL_SHA256,
  PADDLE_OCR_RECOGNIZER_USE_SPACE_CHAR,
  buildPaddleOcrCharacterList,
  createPaddleOcrAssetPaths,
  listPaddleOcrAssetUrls,
  parsePaddleOcrDictionary,
  type PaddleOcrAssetPaths,
} from './paddleOcrAssets.ts'

export {
  DEFAULT_CTC_DECODE_OPTIONS,
  DEFAULT_EXTRACT_TEXT_BOXES_OPTIONS,
  DEFAULT_MIN_LINE_CONFIDENCE,
  DEFAULT_MIN_LINE_HEIGHT_PX,
  argmaxWithConfidence,
  assertRecognizerDictionaryMatchesModel,
  buildPaddleOcrTextLines,
  decodeCTCGreedy,
  decodeCTCGreedyWithAlignment,
  expectedRecognizerClassCount,
  extractTextBoxesFromProbabilityMap,
  filterPaddleOcrTextLines,
  scalePaddleOcrBoxes,
  sortBoxesForReadingOrder,
  type CTCDecodeWithAlignmentResult,
  type CTCDecodeOptions,
  type CTCDecodeResult,
  type CTCTokenAlignment,
  type ExtractTextBoxesOptions,
  type FilterPaddleOcrTextLinesOptions,
  type PaddleOcrBox,
  type PaddleOcrBoxRotation,
  type PaddleOcrTextLine,
} from './paddleOcrPostprocess.ts'

export {
  DEFAULT_DETECTOR_INPUT_SIZE_OPTIONS,
  DEFAULT_RECOGNIZER_TARGET_HEIGHT,
  PADDLE_OCR_DETECTOR_NORMALIZE,
  PADDLE_OCR_RECOGNIZER_NORMALIZE,
  computeDetectorInputSize,
  computeRecognizerBatchWidth,
  computeRecognizerInputSize,
  normalizeRgbaToNCHW,
  padNormalizedNCHWToWidth,
  type DetectorInputSize,
  type DetectorInputSizeOptions,
  type PaddleOcrNormalizeOptions,
  type RecognizerInputSize,
  type RecognizerInputSizeOptions,
} from './paddleOcrPreprocess.ts'

export {
  mapPaddleOcrResultToOCRDocument,
  type PaddleOcrBlockEnricher,
  type PaddleOcrImageDimensions,
} from './paddleOcrPageMapping.ts'

export {
  buildPipelineDiagnosticsReport,
  computeTensorStatistics,
  encodeImageHashInput,
  renderPipelineDiagnostics,
  sha256Hex,
  snapshotEncodedImage,
  snapshotRgbaImage,
  type EncodedImageSnapshotOptions,
  type PaddleOcrDiagnosticsSink,
  type PaddleOcrImageSnapshot,
  type PaddleOcrImageStage,
  type PaddleOcrPipelineDiagnosticsSink,
  type PipelineDiagnosticsReportInput,
  type RgbaImageSnapshotOptions,
} from './paddleOcrImageDiagnostics.ts'
