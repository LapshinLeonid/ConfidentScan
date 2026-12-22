/**
 * Fixed OCR recognition settings of the Medical Parser.
 *
 * The medical application deliberately exposes no recognition settings: it
 * always recognizes with PaddleOCR and image preprocessing enabled, so the
 * result of a batch never depends on a user choice. These values are the single
 * source of truth for that contract and are forwarded to the OCR pipeline on
 * every run, instead of being only the default of a configurable setting.
 *
 * The values are application policy and stay local to the Medical Parser: the
 * neutral defaults of the shared OCR package are intentionally left untouched,
 * so other applications keep offering their own engine and preprocessing
 * selection.
 */

import type { OCREngineId } from '@confidentscan/ocr-core'

/** OCR engine the Medical Parser always recognizes with. */
export const MEDICAL_OCR_ENGINE_ID: OCREngineId = 'paddleocr'

/**
 * Whether the Medical Parser always preprocesses images before OCR.
 *
 * Fixed to `true`: the medical pipeline always runs its preprocessing stage, so
 * a run never recognizes the original raster directly.
 */
export const MEDICAL_PREPROCESSING_ENABLED = true
