/** Languages shipped with the application, in recognition order. */
export declare const TESSERACT_LANGUAGES: readonly string[]

/** LSTM-only integer language model variant copied from `@tesseract.js-data/*`. */
export declare const TESSERACT_TRAINEDDATA_VARIANT: string

/** Relative path of the Tesseract.js worker script inside the static root. */
export declare const TESSERACT_WORKER_RELATIVE: string

/** Relative directory of the Tesseract.js WASM core inside the static root. */
export declare const TESSERACT_CORE_RELATIVE_DIR: string

/** Suffix of a Tesseract.js WASM core variant. */
export declare const TESSERACT_CORE_SUFFIX: string

/** Suffix of a gzip-compressed Tesseract.js language model. */
export declare const TESSERACT_TRAINEDDATA_SUFFIX: string

/** Relative path of a language model inside the static root. */
export declare function tesseractTraineddataRelative(language: string): string

/** Relative directory of the PaddleOCR models inside the static root. */
export declare const PADDLE_OCR_MODELS_RELATIVE_DIR: string

/** Relative directory of the ONNX Runtime Web WASM runtime inside the static root. */
export declare const PADDLE_OCR_RUNTIME_RELATIVE_DIR: string

/** PaddleOCR model files the alternative engine needs at runtime. */
export declare const PADDLE_OCR_MODEL_FILES: readonly string[]

/** ONNX Runtime Web WASM files the browser build loads. */
export declare const PADDLE_OCR_RUNTIME_FILES: readonly string[]
