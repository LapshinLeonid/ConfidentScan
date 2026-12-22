/**
 * Factories that build the neutral OCR engine selected by its identifier.
 *
 * The map is the bridge between the engine-agnostic worker protocol and the
 * neutral engine implementations of `@confidentscan/ocr-core`. It lives in its own
 * module (rather than in `ocr.worker.ts`) so it can be imported by tests
 * without booting a worker and so a consistency check can assert that every
 * registered engine has a factory.
 *
 * Every factory loads its concrete engine module with a dynamic `import()`
 * instead of a static one, so the heavy engine code (Tesseract.js, and
 * especially PaddleOCR together with `onnxruntime-web`) is emitted into a
 * separate chunk and downloaded only when that engine is actually selected.
 * The worker bootstrap therefore stays small and a Tesseract run never pulls
 * the PaddleOCR adapter or ONNX Runtime Web into the worker chunk.
 *
 * The factories build the neutral engines with their own defaults. No medical
 * wrapper, preprocessing profile, additional-recognition strategy, block
 * enrichment or detector sizing is supplied here: the Reader consumes the
 * shared neutral defaults unchanged.
 */

import type { OCREngine, OCREngineId } from '@confidentscan/ocr-core'

/**
 * Factories that build a neutral engine for a given identifier.
 *
 * Each factory resolves once its engine module has been loaded, so the
 * (potentially large) module is fetched on demand rather than eagerly.
 */
export const ENGINE_FACTORIES: Record<OCREngineId, () => Promise<OCREngine>> = {
  tesseract: async () => {
    const { TesseractEngine } = await import('@confidentscan/ocr-core/tesseract')
    return new TesseractEngine()
  },
  paddleocr: async () => {
    const { PaddleOcrEngine } = await import('@confidentscan/ocr-core/paddleocr')
    return new PaddleOcrEngine()
  },
}

/**
 * Build the neutral engine selected by its identifier.
 *
 * The concrete engine module is loaded lazily through the matching factory, so
 * calling this for one engine never loads the code of the other engines.
 *
 * Args:
 *   engineId: Identifier of the engine to create.
 *
 * Returns:
 *   A promise resolving to a new, uninitialized {@link OCREngine}.
 *
 * Raises:
 *   Error: When no factory is registered for the identifier.
 */
export function createOCREngine(engineId: OCREngineId): Promise<OCREngine> {
  const factory = ENGINE_FACTORIES[engineId]
  if (!factory) {
    return Promise.reject(new Error(`Unknown OCR engine: ${engineId}`))
  }
  return factory()
}
