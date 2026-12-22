/**
 * Factories that build the OCR engine selected by its identifier.
 *
 * The map is the bridge between the engine-agnostic worker protocol and the
 * concrete engine implementations. It lives in its own module (rather than in
 * `ocr.worker.ts`) so it can be imported by tests without booting a worker and
 * so a consistency check can assert that every registered engine has a factory.
 *
 * Every factory loads its concrete engine module with a dynamic `import()`
 * instead of a static one, so the heavy engine code (Tesseract.js, and
 * especially PaddleOCR together with `onnxruntime-web`) is emitted into a
 * separate chunk and downloaded only when that engine is actually selected.
 * The worker bootstrap therefore stays small and a Tesseract run never pulls
 * the PaddleOCR adapter or ONNX Runtime Web into the worker chunk.
 */

import type { OCREngine, OCREngineId } from '@confidentscan/ocr-core'
import { APP_COMMIT, APP_VERSION } from '@/shared/config/app.ts'
import type { DetectorInputSizeOptions } from '@confidentscan/ocr-core'
import { MEDICAL_PREPROCESSING_PROFILE } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'

/**
 * Detector input sizing of the Medical Parser production profile.
 *
 * The ordinary Medical Parser Paddle engine runs the DB detector on a raster
 * upscaled by ×1.5 and capped at a 1920 px longest side, a profile validated by
 * the detector probe (`detector-probe.worker.ts`) before it became the shipped
 * configuration. The value is a fixed, immutable application profile: it is
 * never read from an environment variable, a user setting or a per-photo
 * heuristic, and it applies only to the Paddle engine the Medical Parser
 * composition builds. The engine base default
 * (`PRODUCTION_PADDLE_OCR_DETECTOR_INPUT_SIZE_OPTIONS`, the 1600 px cap) and the
 * Tesseract engine stay unchanged, so the neutral OCR runtime never receives the
 * medical configuration implicitly.
 */
export const MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS = {
  upscaleFactor: 1.5,
  limitSideLength: 1920,
  sizeMultiple: 32,
} as const satisfies DetectorInputSizeOptions

/**
 * Factories that build an engine for a given identifier.
 *
 * Each factory resolves once its engine module has been loaded, so the
 * (potentially large) module is fetched on demand rather than eagerly.
 */
export const ENGINE_FACTORIES: Record<OCREngineId, () => Promise<OCREngine>> = {
  tesseract: async () => {
    const { TesseractEngine } = await import('@/infrastructure/ocr/TesseractEngine.ts')
    return new TesseractEngine({ preprocessingProfile: MEDICAL_PREPROCESSING_PROFILE })
  },
  paddleocr: async () => {
    const [{ PaddleOcrEngine }, { createDiagnosisPrefixRetryStrategy }] = await Promise.all([
      import('@/infrastructure/ocr/PaddleOcrEngine.ts'),
      import('@/domain/ocr/DiagnosisPrefixRetryStrategy.ts'),
    ])
    return new PaddleOcrEngine({
      detectorInputSizeOptions: MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
      preprocessingProfile: MEDICAL_PREPROCESSING_PROFILE,
      additionalRecognition: createDiagnosisPrefixRetryStrategy(),
      applicationVersion: APP_VERSION,
      applicationCommit: APP_COMMIT,
    })
  },
}

/**
 * Build the engine selected by its identifier.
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
