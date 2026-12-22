// Shared, minimal manifest of the OCR runtime files.
//
// Both `scripts/sync-ocr-assets.mjs` and `scripts/verify-ocr-assets.mjs` need
// the same list of Tesseract.js and PaddleOCR files: the sync copies them and
// the verifier proves the built bundle contains them. Keeping the list here
// removes the previous duplication so a file can never be copied by one script
// and silently forgotten by the other.
//
// This module is intentionally plain JavaScript without any Node.js imports so
// it can be consumed by both Node scripts. The browser `@confidentscan/ocr-core` asset
// modules stay the source of truth for the served URLs and the engine
// parameters; the test suite asserts that this manifest matches their file
// names, and this module is never imported from browser code.

/** Languages shipped with the application, in recognition order. */
export const TESSERACT_LANGUAGES = ['rus', 'eng']

/** LSTM-only integer language model variant copied from `@tesseract.js-data/*`. */
export const TESSERACT_TRAINEDDATA_VARIANT = '4.0.0_best_int'

/** Relative path of the Tesseract.js worker script inside the static root. */
export const TESSERACT_WORKER_RELATIVE = 'tesseract/worker.min.js'

/** Relative directory of the Tesseract.js WASM core inside the static root. */
export const TESSERACT_CORE_RELATIVE_DIR = 'tesseract/core'

/** Suffix of a Tesseract.js WASM core variant; at least one must be present. */
export const TESSERACT_CORE_SUFFIX = '.wasm.js'

/** Suffix of a gzip-compressed Tesseract.js language model. */
export const TESSERACT_TRAINEDDATA_SUFFIX = '.traineddata.gz'

/**
 * Relative path of a language model inside the static root.
 *
 * Args:
 *   language: Language code, for example `rus`.
 *
 * Returns:
 *   The relative path, for example `tessdata/rus.traineddata.gz`.
 */
export const tesseractTraineddataRelative = (language) =>
  `tessdata/${language}${TESSERACT_TRAINEDDATA_SUFFIX}`

/** Relative directory of the PaddleOCR models inside the static root. */
export const PADDLE_OCR_MODELS_RELATIVE_DIR = 'paddleocr'

/** Relative directory of the ONNX Runtime Web WASM runtime inside the static root. */
export const PADDLE_OCR_RUNTIME_RELATIVE_DIR = 'paddleocr/runtime'

/**
 * PaddleOCR model files the alternative engine needs at runtime.
 *
 * The names must stay in sync with `packages/ocr-core/src/paddleOcrAssets.ts`.
 */
export const PADDLE_OCR_MODEL_FILES = [
  'ch_PP-OCRv5_det_mobile.onnx',
  'eslav_PP-OCRv5_rec_mobile.onnx',
  'ppocrv5_eslav_dict.txt',
]

/**
 * ONNX Runtime Web WASM files the browser build loads.
 *
 * The default `onnxruntime-web` browser bundle is the JSEP (WebGPU/WebNN) build,
 * so it loads the `*.jsep.mjs`/`*.jsep.wasm` pair. The names must stay in sync
 * with `ONNXRUNTIME_WEB_WASM_FILES` in `packages/ocr-core/src/paddleOcrAssets.ts`.
 */
export const PADDLE_OCR_RUNTIME_FILES = [
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm',
]
