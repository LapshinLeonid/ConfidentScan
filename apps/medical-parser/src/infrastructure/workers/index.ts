/**
 * Medical OCR worker composition barrel.
 *
 * The neutral worker protocol, runtime and session live in `@confidentscan/ocr-core`;
 * this barrel only exposes the application-owned worker factory and the engine
 * factories the worker composition uses.
 */

export {
  createOCRWorker,
  type CreateOCRWorkerOptions,
} from '@/infrastructure/workers/createOCRWorker.ts'
export {
  createOCREngine,
  ENGINE_FACTORIES,
  MEDICAL_PARSER_PADDLE_DETECTOR_INPUT_SIZE_OPTIONS,
} from '@/infrastructure/workers/ocrEngineFactories.ts'
