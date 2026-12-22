/**
 * Neutral OCR Reader worker composition barrel.
 *
 * The neutral worker protocol, runtime and session live in `@confidentscan/ocr-core`;
 * this barrel only exposes the Reader-owned worker factory and the engine
 * factories the neutral worker composition uses.
 */

export { createOCRWorker, type CreateOCRWorkerOptions } from './createOCRWorker.ts'
export { createOCREngine, ENGINE_FACTORIES } from './ocrEngineFactories.ts'
