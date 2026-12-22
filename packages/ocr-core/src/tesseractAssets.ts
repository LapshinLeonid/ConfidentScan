/**
 * Locations and versions of the Tesseract.js runtime assets.
 *
 * The application must not depend on external CDNs (see the privacy
 * requirements), so the worker script, the WASM core and the language models
 * are served from the application origin. This module is the single source of
 * truth for the pinned versions and for the local paths handed to the OCR
 * engine (`workerPath`, `langPath`, `corePath`).
 *
 * The files referenced here are copied into the consuming application's static
 * root by `scripts/sync-ocr-assets.mjs`, which runs automatically before `dev`
 * and `build`, and is therefore part of the production bundle.
 */

import { resolveOCRAssetUrl } from './ocrAssetUrl.ts'

export { resolveOCRAssetUrl }

/** Pinned version of the `tesseract.js` package. Keep in sync with `package.json`. */
export const TESSERACT_JS_VERSION = '7.0.0'

/** Pinned version of the `tesseract.js-core` package that matches {@link TESSERACT_JS_VERSION}. */
export const TESSERACT_CORE_VERSION = '7.0.0'

/**
 * Languages loaded by default, in recognition order.
 *
 * Russian is listed first because the target documents are Russian medical
 * discharge summaries that occasionally contain English words.
 */
export const OCR_LANGUAGES = ['rus', 'eng'] as const

/** Language code supported by the local OCR models. */
export type OCRLanguage = (typeof OCR_LANGUAGES)[number]

/** File name of the OCR Web Worker script inside the worker directory. */
export const TESSERACT_WORKER_FILE = 'worker.min.js'

/** Extension of the gzip-compressed language models. */
export const TESSERACT_TRAINEDDATA_EXTENSION = '.traineddata.gz'

/**
 * WASM core files expected in the core directory.
 *
 * Tesseract.js picks one file at runtime based on the device capabilities, so
 * every variant must be present locally. The list is used to pre-populate the
 * Cache Storage; the sync script copies whatever variants the installed
 * `tesseract.js-core` package provides.
 */
export const TESSERACT_CORE_FILES = [
  'tesseract-core.wasm.js',
  'tesseract-core-simd.wasm.js',
  'tesseract-core-relaxedsimd.wasm.js',
  'tesseract-core-lstm.wasm.js',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-relaxedsimd-lstm.wasm.js',
] as const

/** Relative directories of the OCR assets inside the static root. */
export const TESSERACT_ASSET_DIRECTORIES = {
  worker: 'tesseract',
  core: 'tesseract/core',
  lang: 'tessdata',
} as const

/** Local paths handed to the OCR engine when it is initialized. */
export interface TesseractAssetPaths {
  /** Absolute URL of the OCR Web Worker script (`workerPath`). */
  readonly workerPath: string

  /** Absolute URL of the directory with the language models (`langPath`). */
  readonly langPath: string

  /** Absolute URL of the directory with the WASM core files (`corePath`). */
  readonly corePath: string
}

/**
 * Build the `workerPath`, `langPath` and `corePath` values for Tesseract.js.
 *
 * Args:
 *   baseUrl: Optional base URL override; defaults to `import.meta.env.BASE_URL`.
 *
 * Returns:
 *   Local, same-origin paths for the pinned Tesseract.js assets.
 */
export function createTesseractAssetPaths(baseUrl?: string): TesseractAssetPaths {
  return {
    workerPath: resolveOCRAssetUrl(
      `${TESSERACT_ASSET_DIRECTORIES.worker}/${TESSERACT_WORKER_FILE}`,
      baseUrl,
    ),
    langPath: resolveOCRAssetUrl(TESSERACT_ASSET_DIRECTORIES.lang, baseUrl),
    corePath: resolveOCRAssetUrl(TESSERACT_ASSET_DIRECTORIES.core, baseUrl),
  }
}

/**
 * List every local OCR asset URL that must be available for recognition.
 *
 * Args:
 *   baseUrl: Optional base URL override; defaults to `import.meta.env.BASE_URL`.
 *
 * Returns:
 *   The worker script, all WASM core variants and every language model.
 */
export function listOCRAssetUrls(baseUrl?: string): string[] {
  const workerUrl = resolveOCRAssetUrl(
    `${TESSERACT_ASSET_DIRECTORIES.worker}/${TESSERACT_WORKER_FILE}`,
    baseUrl,
  )
  const coreUrls = TESSERACT_CORE_FILES.map((file) =>
    resolveOCRAssetUrl(`${TESSERACT_ASSET_DIRECTORIES.core}/${file}`, baseUrl),
  )
  const langUrls = OCR_LANGUAGES.map((language) =>
    resolveOCRAssetUrl(
      `${TESSERACT_ASSET_DIRECTORIES.lang}/${language}${TESSERACT_TRAINEDDATA_EXTENSION}`,
      baseUrl,
    ),
  )

  return [workerUrl, ...coreUrls, ...langUrls]
}
