/**
 * Medical Parser Tesseract.js engine.
 *
 * The neutral Tesseract.js implementation lives in `@confidentscan/ocr-core`. The
 * Medical Parser only supplies the subject-specific preprocessing description
 * (the dark bottom interface panel) as the engine's default diagnostics
 * builder, so the neutral engine stays free of any medical decision while the
 * application keeps attaching its observation. The composition root can still
 * override the builder or the raster profile per engine.
 */

import {
  type OCRImageSource,
  type OCRProgressCallback,
  type RecognizeOptions,
} from '@confidentscan/ocr-core'
import {
  TesseractEngine as NeutralTesseractEngine,
  type TesseractEngineOptions,
} from '@confidentscan/ocr-core/tesseract'

import type { MedicalOCRDocument } from '@/domain/ocr/OCRDocument.ts'
import { buildPreprocessingDiagnostics } from '@/infrastructure/ocr/ocrPreprocessingDiagnostics.ts'

export {
  PRODUCTION_OCR_PREPROCESS_OPTIONS,
  TESSERACT_RECOGNITION_PARAMETERS,
  TesseractEngineError,
  type TesseractEngineOptions,
} from '@confidentscan/ocr-core/tesseract'

/** {@link NeutralTesseractEngine} with the Medical Parser diagnostics default. */
export class TesseractEngine extends NeutralTesseractEngine {
  constructor(options: TesseractEngineOptions = {}) {
    super({ describePreprocessing: buildPreprocessingDiagnostics, ...options })
  }

  /**
   * Recognize an image and return the Medical Parser document.
   *
   * The neutral engine already attaches the medical preprocessing description
   * (the configured builder) and the medical block enrichment (the injected
   * enricher), so the result is the wider {@link MedicalOCRDocument} the
   * application consumes. The view is widened here at the adapter boundary
   * instead of asserting the neutral fields at every call site.
   */
  override recognize(
    image: OCRImageSource | ImageBitmap,
    onProgress?: OCRProgressCallback,
    options?: RecognizeOptions,
  ): Promise<MedicalOCRDocument> {
    return super.recognize(image, onProgress, options)
  }
}
