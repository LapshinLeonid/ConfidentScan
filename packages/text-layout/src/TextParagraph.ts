import { isTextBounds, type TextBounds } from '@confidentscan/ocr-core'
import { isTextLine, type TextLine } from './TextLine.ts'

/**
 * A paragraph assembled from one or more {@link TextLine}s.
 *
 * Paragraphs are the coarse layout unit used to locate document sections: the
 * grouping algorithm decides which lines belong to the same paragraph, while
 * this model only describes the result. `order` preserves the reading order of
 * the paragraph inside its document.
 *
 * The line type is a parameter so a consumer keeps the concrete block type it
 * carries on its lines: the paragraph stays generic over the line it groups and
 * never widens the block type to the neutral one.
 */
export interface TextParagraph<TLine extends TextLine = TextLine> {
  /** Recognized text of the paragraph, with lines joined in reading order. */
  readonly text: string

  /** Bounding box that covers all lines of the paragraph. */
  readonly bounds: TextBounds

  /** Zero-based position of the paragraph in the document reading order. */
  readonly order: number

  /** Lines that were grouped into this paragraph, in reading order. */
  readonly lines: readonly TLine[]
}

/**
 * Check whether a value is a well-formed {@link TextParagraph}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` carries a text, valid bounds, a finite order and a
 *   list of lines.
 */
export function isTextParagraph(value: unknown): value is TextParagraph {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly text?: unknown
    readonly bounds?: unknown
    readonly order?: unknown
    readonly lines?: unknown
  }

  return (
    typeof candidate.text === 'string' &&
    isTextBounds(candidate.bounds) &&
    isFiniteNumber(candidate.order) &&
    Array.isArray(candidate.lines) &&
    (candidate.lines as readonly unknown[]).every(isTextLine)
  )
}

/** Check whether a value is a finite number. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}
