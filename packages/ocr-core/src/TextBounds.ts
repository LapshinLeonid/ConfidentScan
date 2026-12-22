/**
 * Axis-aligned rectangle of a text element in image pixel coordinates.
 *
 * The origin is the top-left corner of the source image: `x` grows to the
 * right and `y` grows downwards. Coordinates are always expressed in pixels of
 * the original image, so bounds produced by different layout stages (blocks,
 * lines, paragraphs, sections) can be compared directly.
 */
export interface TextBounds {
  /** Horizontal offset of the element in pixels. */
  readonly x: number

  /** Vertical offset of the element in pixels. */
  readonly y: number

  /** Width of the element in pixels. */
  readonly width: number

  /** Height of the element in pixels. */
  readonly height: number
}

/**
 * Check whether a value is a well-formed {@link TextBounds}.
 *
 * A value is accepted only when all four fields are finite numbers and the
 * size is non-negative, so that downstream layout code can rely on the
 * rectangle being usable without additional validation.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is a valid bounding rectangle.
 */
export function isTextBounds(value: unknown): value is TextBounds {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly x?: unknown
    readonly y?: unknown
    readonly width?: unknown
    readonly height?: unknown
  }

  return (
    isFiniteNumber(candidate.x) &&
    isFiniteNumber(candidate.y) &&
    isNonNegativeNumber(candidate.width) &&
    isNonNegativeNumber(candidate.height)
  )
}

/** Check whether a value is a finite number. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** Check whether a value is a finite number greater than or equal to zero. */
function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0
}
