/**
 * Neutral text geometry re-exported from the OCR core package.
 *
 * The bounding rectangle is defined once in `@confidentscan/ocr-core` so the OCR core
 * and the application share a single, medical-free definition. The
 * application keeps importing it from this stable path.
 */
export { isTextBounds, type TextBounds } from '@confidentscan/ocr-core'
