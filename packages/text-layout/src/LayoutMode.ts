/**
 * Source of the document structure used by the layout analysis.
 *
 * `geometric` reconstructs lines and paragraphs from the flat OCR blocks by
 * their coordinates, while `tesseract` reuses the native segmentation reported
 * by the engine. Both modes produce the same layout contract, so downstream
 * analyzers stay independent of the chosen source.
 */
export type LayoutMode = 'geometric' | 'tesseract'

/** All supported layout modes, in declaration order. */
export const LAYOUT_MODES = ['geometric', 'tesseract'] as const satisfies readonly LayoutMode[]

/**
 * Layout mode used when the caller does not request another one.
 *
 * The native Tesseract segmentation is preferred by default: when the engine
 * reports its own lines and paragraphs they are authoritative and must not be
 * regrouped geometrically, which would break the segmentation Tesseract already
 * produced (its blocks are mostly single words). The analysis transparently
 * falls back to the geometric reconstruction when the OCR result carries no
 * usable native hierarchy, so engines that do not expose one (for example
 * PaddleOCR) keep their previous geometric grouping.
 */
export const DEFAULT_LAYOUT_MODE: LayoutMode = 'tesseract'

/**
 * Check whether a value is a well-formed {@link LayoutMode}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of the supported layout modes.
 */
export function isLayoutMode(value: unknown): value is LayoutMode {
  return value === 'geometric' || value === 'tesseract'
}
