/**
 * Medical Parser PaddleOCR engine.
 *
 * The neutral PaddleOCR implementation lives in `@confidentscan/ocr-core`. The Medical
 * Parser only supplies the subject-specific defaults: the preprocessing
 * description (the dark bottom interface panel) and the block enrichment that
 * turns the opaque additional-recognition evidence into the medical
 * prefix-retry fields. The neutral engine and its mapping stay free of any
 * medical decision, and the composition root still injects the medical
 * additional-recognition strategy, detector profile and provenance per engine.
 */

import {
  type OCRImageSource,
  type OCRProgressCallback,
  type RecognizeOptions,
} from '@confidentscan/ocr-core'
import {
  PaddleOcrEngine as NeutralPaddleOcrEngine,
  type PaddleOcrEngineOptions,
} from '@confidentscan/ocr-core/paddleocr'

import type { MedicalOCRDocument } from '@/domain/ocr/OCRDocument.ts'
import { buildPreprocessingDiagnostics } from '@/infrastructure/ocr/ocrPreprocessingDiagnostics.ts'
import { enrichMedicalPaddleOcrBlock } from '@/infrastructure/ocr/medicalPaddleOcrEnrichment.ts'

export {
  DEFAULT_PADDLE_OCR_WASM_INIT_TIMEOUT_MS,
  PRODUCTION_PADDLE_OCR_DETECTOR_INPUT_SIZE_OPTIONS,
  PRODUCTION_PADDLE_OCR_PREPROCESS_OPTIONS,
  PaddleOcrEngineError,
  type PaddleOcrEngineOptions,
  type PaddleOcrModelAssetLoader,
  type PaddleOcrPreprocessImage,
  type PaddleOcrRaster,
  type PaddleOcrSession,
  type PaddleOcrSessionFactory,
  type PaddleOcrSessionRole,
  type PaddleOcrTensor,
  type PaddleOcrWasmBinaryLoader,
  type PaddleRecognizerOutputObservation,
  type PaddleRecognizerOutputObserver,
} from '@confidentscan/ocr-core/paddleocr'

/** {@link NeutralPaddleOcrEngine} with the Medical Parser defaults. */
export class PaddleOcrEngine extends NeutralPaddleOcrEngine {
  constructor(options: PaddleOcrEngineOptions = {}) {
    super({
      describePreprocessing: buildPreprocessingDiagnostics,
      enrichBlock: enrichMedicalPaddleOcrBlock,
      ...options,
    })
  }

  /**
   * Recognize an image and return the Medical Parser document.
   *
   * The neutral engine already attaches the medical preprocessing description
   * (the configured builder) and the medical prefix-retry evidence (the
   * injected block enricher), so the result is the wider
   * {@link MedicalOCRDocument} the application consumes. The view is widened
   * here at the adapter boundary instead of asserting the neutral fields at
   * every call site.
   */
  override recognize(
    image: OCRImageSource | ImageBitmap,
    onProgress?: OCRProgressCallback,
    options?: RecognizeOptions,
  ): Promise<MedicalOCRDocument> {
    return super.recognize(image, onProgress, options)
  }
}
