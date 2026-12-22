import type { OCREngineId } from '@confidentscan/ocr-core'

/**
 * Default OCR configuration of the ConfidentScan reader.
 *
 * The reader opens with the engine and the preprocessing mode that previous
 * experiments found most suitable, so a first-time user can start recognizing
 * without touching the advanced settings. Both values are reader policy: they
 * only seed the initial reader state and never change the shared engine catalog
 * or the default of any other application.
 */

/**
 * OCR engine selected before the user has made a choice.
 *
 * The identifier must match a descriptor of the shared OCR engine registry.
 */
export const DEFAULT_READER_ENGINE_ID: OCREngineId = 'paddleocr'

/** Whether image preprocessing runs before OCR before the user has made a choice. */
export const DEFAULT_READER_PREPROCESSING_ENABLED = true
