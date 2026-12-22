/**
 * Medical OCR infrastructure barrel.
 *
 * Only the application-owned OCR infrastructure is exposed here: the medical
 * Tesseract.js and PaddleOCR engine adapters, the medical preprocessing profile
 * and diagnostics and the bottom-interface-band detection. The neutral OCR
 * contracts and operations live in `@confidentscan/ocr-core` and the raster operations
 * in `@confidentscan/image-processing`; they are imported from those packages directly
 * instead of being re-exported through this application barrel.
 */

export {
  PRODUCTION_OCR_PREPROCESS_OPTIONS,
  TesseractEngine,
  TesseractEngineError,
  type TesseractEngineOptions,
} from '@/infrastructure/ocr/TesseractEngine.ts'
export {
  PRODUCTION_PADDLE_OCR_DETECTOR_INPUT_SIZE_OPTIONS,
  PRODUCTION_PADDLE_OCR_PREPROCESS_OPTIONS,
  PaddleOcrEngine,
  PaddleOcrEngineError,
  type PaddleOcrEngineOptions,
  type PaddleOcrModelAssetLoader,
  type PaddleRecognizerOutputObservation,
  type PaddleRecognizerOutputObserver,
  type PaddleOcrWasmBinaryLoader,
  type PaddleOcrPreprocessImage,
} from '@/infrastructure/ocr/PaddleOcrEngine.ts'
export { buildPreprocessingDiagnostics } from '@/infrastructure/ocr/ocrPreprocessingDiagnostics.ts'
export {
  MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID,
  MEDICAL_PREPROCESSING_PROFILE,
  createMedicalPreprocessingProfile,
  isBottomInterfaceBandDetection,
} from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'
export {
  detectBottomInterfaceBand,
  type BottomInterfaceBand,
  type BottomInterfaceBandDetection,
  type BottomInterfaceBandStatus,
} from '@/infrastructure/ocr/bottomInterfaceBand.ts'
