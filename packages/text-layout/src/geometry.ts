import type { TextBlockRotation, TextBounds } from '@confidentscan/ocr-core'
import type { TextLine } from './TextLine.ts'

/**
 * Fraction of the source image width above which a line is considered long
 * enough to carry a reliable left edge.
 *
 * The left-edge reference of a single-column flow is estimated from the long
 * lines only: a short fragment (a stamp, a stray glyph) does not describe the
 * margin of the column, while a line spanning a third of the page does.
 */
const LONG_LINE_RATIO = 0.35

/**
 * Axis-aligned box the layout uses for a block.
 *
 * For an axis-aligned block this is exactly the block bounds. A tilted block
 * carries its oriented geometry, so the layout replaces the inflated bounding
 * height with the thickness across the baseline and keeps the box centred on
 * the line. The horizontal span is left untouched, because the bounding width
 * already covers the full horizontal run of the line and the horizontal
 * tolerances are measured against the nominal line height.
 *
 * Args:
 *   block: Block to measure.
 *
 * Returns:
 *   The box the layout should use; the raw bounds when the block is not tilted
 *   or its thickness is not positive.
 */
export function layoutBounds(block: {
  readonly bounds: TextBounds
  readonly rotation?: TextBlockRotation
}): TextBounds {
  const rotation = block.rotation
  if (!rotation || !(rotation.thickness > 0)) {
    return block.bounds
  }

  const bounds = block.bounds
  const center = bounds.y + bounds.height / 2
  return {
    x: bounds.x,
    y: center - rotation.thickness / 2,
    width: bounds.width,
    height: rotation.thickness,
  }
}

/**
 * Compute the horizontal gap between two rectangles.
 *
 * The result is `0` when the rectangles overlap horizontally and the positive
 * distance between their nearest vertical edges otherwise.
 *
 * Args:
 *   a: First rectangle.
 *   b: Second rectangle.
 *
 * Returns:
 *   The horizontal distance in pixels.
 */
export function horizontalGap(a: TextBounds, b: TextBounds): number {
  const aRight = a.x + a.width
  const bRight = b.x + b.width

  if (aRight < b.x) {
    return b.x - aRight
  }
  if (bRight < a.x) {
    return a.x - bRight
  }
  return 0
}

/**
 * Compute the vertical gap between two rectangles.
 *
 * The result is `0` when the rectangles overlap vertically and the positive
 * distance between their nearest horizontal edges otherwise.
 *
 * Args:
 *   a: First rectangle.
 *   b: Second rectangle.
 *
 * Returns:
 *   The vertical distance in pixels.
 */
export function verticalGap(a: TextBounds, b: TextBounds): number {
  const aBottom = a.y + a.height
  const bBottom = b.y + b.height

  if (aBottom < b.y) {
    return b.y - aBottom
  }
  if (bBottom < a.y) {
    return a.y - bBottom
  }
  return 0
}

/**
 * Compute the vertical overlap of two rectangles relative to the shorter one.
 *
 * Args:
 *   a: First rectangle.
 *   b: Second rectangle.
 *
 * Returns:
 *   A value in the range from `0` (no overlap) to `1` (full overlap of the
 *   shorter rectangle). Returns `0` when the shorter rectangle has no height.
 */
export function verticalOverlapRatio(a: TextBounds, b: TextBounds): number {
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
  const minHeight = Math.min(a.height, b.height)

  if (overlap <= 0 || minHeight <= 0) {
    return 0
  }
  return overlap / minHeight
}

/**
 * Compute the horizontal overlap of two rectangles relative to the narrower
 * one.
 *
 * Args:
 *   a: First rectangle.
 *   b: Second rectangle.
 *
 * Returns:
 *   A value in the range from `0` (no overlap) to `1` (full overlap of the
 *   narrower rectangle). Returns `0` when the narrower rectangle has no width.
 */
export function horizontalOverlapRatio(a: TextBounds, b: TextBounds): number {
  const overlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const minWidth = Math.min(a.width, b.width)

  if (overlap <= 0 || minWidth <= 0) {
    return 0
  }
  return overlap / minWidth
}

/**
 * Compute the area of the intersection of two rectangles.
 *
 * Args:
 *   a: First rectangle.
 *   b: Second rectangle.
 *
 * Returns:
 *   The overlap area in square pixels, or `0` when the rectangles do not
 *   overlap or either one is degenerate.
 */
export function intersectionArea(a: TextBounds, b: TextBounds): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)

  if (width <= 0 || height <= 0) {
    return 0
  }

  return width * height
}

/**
 * Build the smallest rectangle that covers all given rectangles.
 *
 * Args:
 *   bounds: Rectangles to cover. May be empty.
 *
 * Returns:
 *   The covering rectangle, or a zero rectangle when `bounds` is empty.
 */
export function unionBounds(bounds: readonly TextBounds[]): TextBounds {
  if (bounds.length === 0) {
    return { x: 0, y: 0, width: 0, height: 0 }
  }

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  for (const rect of bounds) {
    minX = Math.min(minX, rect.x)
    minY = Math.min(minY, rect.y)
    maxX = Math.max(maxX, rect.x + rect.width)
    maxY = Math.max(maxY, rect.y + rect.height)
  }

  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/**
 * Project the center of a block onto a vertical reference line.
 *
 * For a block without a finite baseline angle the own center is returned. For a
 * tilted block the center is shifted along the baseline by the tangent of the
 * angle over the horizontal distance from the block center to the reference, so
 * two lines of different lengths are compared at the same horizontal position.
 *
 * Args:
 *   block: Block whose center is projected.
 *   xRef: Horizontal coordinate of the reference line.
 *
 * Returns:
 *   The vertical coordinate of the block center at the reference.
 */
export function projectedCenterY(
  block: { readonly bounds: TextBounds; readonly rotation?: TextBlockRotation },
  xRef: number,
): number {
  const { x, y, width, height } = block.bounds
  const cy = y + height / 2
  const angle = block.rotation?.angle
  if (angle === undefined || !Number.isFinite(angle)) {
    return cy
  }
  const dy = Math.tan(angle) * (xRef - x - width / 2)
  return Number.isFinite(dy) ? cy + dy : cy
}

/**
 * Estimate the shared left edge of the long lines of a column.
 *
 * The reference is the lower median of the left edges of the long lines, i.e.
 * of the lines wide enough to carry a reliable slope. The main column starts at
 * the margin and an indented continuation line sits further to the right, so
 * the lower median stays on the margin even when only two long lines are
 * present and one of them is indented; the upper median would jump to the
 * indented edge and lose the support.
 *
 * Args:
 *   bounds: Bounding boxes to measure.
 *   imageWidth: Width of the source raster in pixels.
 *
 * Returns:
 *   The estimated left edge in pixels, or `null` when no long line is present.
 */
export function estimateColumnLeft(
  bounds: readonly TextBounds[],
  imageWidth: number,
): number | null {
  const lefts = bounds
    .filter((box) => box.width >= LONG_LINE_RATIO * imageWidth)
    .map((box) => box.x)
    .sort((a, b) => a - b)
  return lefts[Math.floor((lefts.length - 1) / 2)] ?? null
}

/** Vertical center of a rectangle. */
export function centerY(bounds: TextBounds): number {
  return bounds.y + bounds.height / 2
}

/** Compare two rectangles in reading order. */
export function compareReadingOrder(a: TextBounds, b: TextBounds): number {
  return a.y - b.y || a.x - b.x
}

/** Reference height used by the proximity thresholds. */
export function referenceHeight(a: TextBounds, b: TextBounds): number {
  const heights = [a.height, b.height].filter((height) => height > 0)
  if (heights.length === 0) {
    return 1
  }
  return Math.max(1, Math.min(...heights))
}

/**
 * Lower median of a list of numbers.
 *
 * With an even count the lower of the two middle values is returned, so a
 * couple of larger outliers do not raise the result. An empty list yields `1`,
 * which keeps the height-relative thresholds usable for degenerate input.
 */
export function lowerMedian(values: readonly number[]): number {
  if (values.length === 0) {
    return 1
  }

  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 1
}

/**
 * Median line height, used as the document body height.
 *
 * With an even number of lines the lower median is returned: the body text is
 * usually the smaller, dominant group, so a couple of taller heading lines do
 * not raise the baseline and hide themselves from the heading heuristic.
 */
export function medianHeight(lines: readonly TextLine[]): number {
  return lowerMedian(lines.map((line) => line.bounds.height).filter((height) => height > 0))
}
