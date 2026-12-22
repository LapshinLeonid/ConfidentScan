import type { TextLine } from '@/domain/document/TextLine.ts'
import type { SourceTextGeometrySummary } from '@/domain/diagnostics/DiagnosticReport.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

/**
 * Upper bound of a "small" line thickness, in source-scale pixels.
 *
 * It is one third of the existing target line height of 48 px and is used for
 * the diagnostics statistic only. It is not a calibrated suitability
 * threshold: nothing in the pipeline filters, recognizes or extracts on it.
 */
export const SMALL_THICKNESS_MAX_PX = 16

/** Minimum aspect ratio (length divided by thickness) of a long line block. */
export const LONG_BLOCK_MIN_ASPECT_RATIO = 8

/** Minimum number of Unicode code points of a long line block, spaces included. */
export const LONG_BLOCK_MIN_CHARACTERS = 20

/**
 * Reduce a set of text blocks to line-geometry statistics.
 *
 * The function walks the blocks once and only keeps numbers: no text is
 * retained, so it can run on the diagnostic path without copying recognized
 * content. Confidence is collected from every block that reports a valid value
 * in `0..100`, independent of whether the block is long enough to contribute a
 * thickness observation, because the confidence describes the recognition of
 * the whole block set.
 *
 * A block contributes a thickness only when its bounding box is finite and
 * positive and it is long enough (aspect ratio at least
 * {@link LONG_BLOCK_MIN_ASPECT_RATIO} and at least
 * {@link LONG_BLOCK_MIN_CHARACTERS} Unicode code points after trimming). The
 * oriented geometry is preferred when its angle, length and thickness are
 * usable; otherwise the axis-aligned box is used. Coordinates are already in
 * the source-scale canonical pixel system, so they are never rescaled here.
 *
 * Args:
 *   blocks: Text blocks to summarize.
 *
 * Returns:
 *   The {@link SourceTextGeometrySummary} of the blocks.
 */
export function summarizeLineGeometry(blocks: readonly TextBlock[]): SourceTextGeometrySummary {
  const thicknesses: number[] = []
  const pixelsPerCharacter: number[] = []
  const confidences: number[] = []

  for (const block of blocks) {
    if (
      block.confidence !== undefined &&
      Number.isFinite(block.confidence) &&
      block.confidence >= 0 &&
      block.confidence <= 100
    ) {
      confidences.push(block.confidence)
    }

    const box = block.bounds
    if (
      !box ||
      !Number.isFinite(box.x) ||
      !Number.isFinite(box.y) ||
      !Number.isFinite(box.width) ||
      !Number.isFinite(box.height) ||
      box.width <= 0 ||
      box.height <= 0
    ) {
      continue
    }

    const rotation = block.rotation
    const validRotation =
      rotation !== undefined &&
      Number.isFinite(rotation.angle) &&
      Number.isFinite(rotation.length) &&
      rotation.length > 0 &&
      Number.isFinite(rotation.thickness) &&
      rotation.thickness > 0
    const length = validRotation ? rotation.length : box.width
    const thickness = validRotation ? rotation.thickness : box.height

    const characters = Array.from(block.text.trim()).length
    if (
      length / thickness < LONG_BLOCK_MIN_ASPECT_RATIO ||
      characters < LONG_BLOCK_MIN_CHARACTERS
    ) {
      continue
    }

    thicknesses.push(thickness)
    pixelsPerCharacter.push(length / characters)
  }

  const sortedThicknesses = [...thicknesses].sort((a, b) => a - b)

  return {
    totalBlocks: blocks.length,
    eligibleCount: thicknesses.length,
    medianThicknessPx: median(thicknesses),
    p10ThicknessPx:
      sortedThicknesses.length > 0
        ? sortedThicknesses[Math.max(0, Math.ceil(0.1 * sortedThicknesses.length) - 1)]!
        : null,
    medianLengthPerRecognizedCharacterPx: median(pixelsPerCharacter),
    smallThicknessCount: thicknesses.filter((px) => px <= SMALL_THICKNESS_MAX_PX).length,
    validConfidenceCount: confidences.length,
    medianConfidence: median(confidences),
  }
}

/**
 * Collect the unique source blocks of a layout's resulting lines.
 *
 * The effective view of a layout is the union of the source blocks of its
 * lines, in first-seen order. A block that several lines reference is counted
 * once, so the effective statistics are never inflated by duplicate identifiers
 * and the raw and effective views stay comparable.
 *
 * Args:
 *   lines: Resulting lines of a layout, in reading order.
 *
 * Returns:
 *   The unique source blocks referenced by the lines.
 */
export function effectiveLayoutBlocks(lines: readonly TextLine[]): TextBlock[] {
  const byId = new Map<string, TextBlock>()

  for (const line of lines) {
    for (const block of line.blocks) {
      if (!byId.has(block.id)) {
        byId.set(block.id, block)
      }
    }
  }

  return [...byId.values()]
}

/** Median of a list, averaging the two central values for an even size. */
function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null
  }

  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!
}
