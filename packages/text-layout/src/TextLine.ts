import { isTextBounds, type TextBlock, type TextBounds } from '@confidentscan/ocr-core'

/**
 * A single line of text assembled from one or more OCR text blocks.
 *
 * Lines are the intermediate layout unit between raw text blocks and
 * paragraphs: the grouping algorithm decides which blocks belong to the same
 * line, while this model only describes the result. `order` preserves the
 * reading order of the line inside its document.
 *
 * The block type is a parameter so a consumer can carry an application-specific
 * extension of the neutral {@link TextBlock} (for example a block that keeps
 * bounded re-recognition evidence) without losing it when a line is built: the
 * neutral algorithms stay generic and the concrete block type is preserved
 * statically, without casts and without an untyped payload.
 */
export interface TextLine<TBlock extends TextBlock = TextBlock> {
  /** Recognized text of the line, with blocks joined in reading order. */
  readonly text: string

  /** Bounding box that covers all blocks of the line. */
  readonly bounds: TextBounds

  /** Zero-based position of the line in the document reading order. */
  readonly order: number

  /** Source blocks that were grouped into this line, in reading order. */
  readonly blocks: readonly TBlock[]

  /**
   * Identifier of the native Tesseract line this line was taken from.
   *
   * Present only when the line was built from the native Tesseract
   * segmentation; a line reconstructed geometrically leaves it absent. Carrying
   * the identifier on the line keeps the mapping between a native line and its
   * resulting line explicit, so a consumer does not have to re-walk the native
   * hierarchy.
   */
  readonly nativeLineId?: string
}

/**
 * Check whether a value is a well-formed {@link TextLine}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` carries a text, valid bounds, a finite order and a
 *   list of source blocks.
 */
export function isTextLine(value: unknown): value is TextLine {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly text?: unknown
    readonly bounds?: unknown
    readonly order?: unknown
    readonly blocks?: unknown
  }

  return (
    typeof candidate.text === 'string' &&
    isTextBounds(candidate.bounds) &&
    isFiniteNumber(candidate.order) &&
    Array.isArray(candidate.blocks)
  )
}

/** Check whether a value is a finite number. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
