/**
 * Public entry point of the shared image-processing package.
 *
 * The package owns the neutral raster contracts and the raster operations that
 * the OCR pipeline reuses: the canvas raster accessor, the image preprocessing
 * pipeline with its options, result and profile extension point. It also owns
 * the shared technical upload contract — the supported formats and limits, the
 * pre-decode header parser, the neutral file validation and the in-memory
 * snapshot — so every application consumes one safe upload mechanism. It does
 * not depend on any OCR engine, document model or application code, so it can
 * be reused by several consumers without duplicating an implementation.
 */

export {
  RasterUnavailableError,
  createCanvasRaster,
  type RasterAccessor,
  type RasterCropBox,
  type RasterCropRotation,
  type RasterSource,
} from './raster.ts'

export {
  MAX_FILE_SIZE_BYTES,
  MAX_IMAGE_PIXELS,
  SUPPORTED_IMAGE_EXTENSIONS,
  SUPPORTED_IMAGE_MIME_TYPES,
  isSupportedImageExtension,
  isSupportedImageMimeType,
  normalizeMimeType,
  type SupportedImageExtension,
  type SupportedImageMimeType,
} from './imageUpload.ts'

export { readImageHeader, type ImageHeader } from './imageHeader.ts'

export {
  validateImageFile,
  type DecodedImageDimensions,
  type ImageDecoder,
  type ImageValidationErrorCode,
  type ImageValidationFailure,
  type ImageValidationOptions,
  type ImageValidationResult,
  type ImageValidationSuccess,
} from './imageValidation.ts'

export { snapshotFile } from './imageSnapshot.ts'

export type {
  DeskewCandidateDiagnostics,
  DeskewDiagnostics,
  DeskewRowRange,
  DeskewScoreRange,
  OCRPreprocessingDiagnostics,
  RasterDimensions,
  SkewKnotDiagnostics,
  SkewModelDiagnostics,
  SkewModelKind,
} from './preprocessingDiagnostics.ts'

export {
  DEFAULT_IMAGE_PREPROCESS_OPTIONS,
  preprocessImageForOCR,
  type BinarizationMode,
  type ImagePreprocessOptions,
  type PreprocessedImage,
  type PreprocessingProfile,
  type PreprocessingRasterView,
} from './preprocessImage.ts'

export {
  DEFAULT_GEOMETRY_NORMALIZATION_OPTIONS,
  DESKEW_METRIC_VERSION,
  normalizeImageGeometry,
  type GeometryNormalizationDiagnostics,
  type GeometryNormalizationOptions,
  type GeometryNormalizationResult,
} from './normalizeImageGeometry.ts'

export {
  buildOCRPreprocessingDiagnostics,
  toDeskewDiagnostics,
} from './preprocessingDiagnosticsBuilder.ts'

export { rejectSlopeOutliers, type SkewSample } from './skewModel.ts'
