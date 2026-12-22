import type { OCRDocument } from './OCRDocument.ts'
import type { OCRImageSource } from './OCRImage.ts'
import type { OCRProgressCallback } from './OCRProgress.ts'

/**
 * Options that tune a single {@link OCREngine.recognize} run.
 *
 * The options are scoped to one recognition and never outlive it, so a caller
 * can vary the behavior between runs of the same, already initialized engine
 * without re-creating or re-initializing it.
 */
export interface RecognizeOptions {
  /**
   * Whether image preprocessing runs before this recognition.
   *
   * When set, the value overrides the preprocessing mode the engine was
   * configured with; when omitted, the engine keeps its configured behavior.
   */
  readonly preprocessingEnabled?: boolean
}

/**
 * Implementation-independent contract of an OCR engine.
 *
 * The interface is deliberately narrow so that the upper layers do not depend
 * on a concrete engine such as Tesseract.js. A run has an explicit lifecycle:
 * the engine must be initialized before {@link OCREngine.recognize} is called
 * and should be released with {@link OCREngine.terminate} when it is no longer
 * needed.
 *
 * A concrete engine lives in the infrastructure layer of its host application
 * and maps its native response into {@link OCRDocument} in a dedicated mapping
 * module, so the upper layers never import the library directly. Data that an engine does not
 * provide (for example a confidence or coordinates) is left absent instead of
 * being filled with an artificial value. See `docs/ocr-engines.md` for the
 * rules on adding a new engine.
 */
export interface OCREngine {
  /**
   * Load the engine and its language data, making the instance ready to
   * recognize images.
   *
   * Args:
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   */
  initialize(onProgress?: OCRProgressCallback): Promise<void>

  /**
   * Recognize text in an image and return the structured result.
   *
   * Args:
   *   image: Original image to recognize.
   *   onProgress: Optional callback receiving recognition progress.
   *   options: Optional per-run overrides, such as the preprocessing mode.
   *
   * Returns:
   *   A promise resolving to the recognized {@link OCRDocument}.
   */
  recognize(
    image: OCRImageSource | ImageBitmap,
    onProgress?: OCRProgressCallback,
    options?: RecognizeOptions,
  ): Promise<OCRDocument>

  /**
   * Release the resources held by the engine.
   *
   * Returns:
   *   A promise that resolves once the engine has been released.
   */
  terminate(): Promise<void>
}
