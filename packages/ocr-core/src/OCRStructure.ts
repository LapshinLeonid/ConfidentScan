/**
 * Native Tesseract layout hierarchy preserved next to the flat OCR blocks.
 *
 * Tesseract.js already returns the recognized page as a hierarchy of blocks,
 * paragraphs and lines. {@link OCRDocument} keeps the recognized words as a
 * flat {@link TextBlock} list for the geometric layout reconstruction, and the
 * types in this module keep the original hierarchy untouched so that a native
 * layout mode can reuse the segmentation produced by the engine.
 *
 * Only the elements the native mode consumes are mirrored here: the words stay
 * in the flat block list, while blocks, paragraphs and lines are described by
 * their recognized text, bounding box, confidence and reading-order index.
 * Coordinates are expressed in pixels of the original image, exactly like the
 * flat blocks.
 */

/** Axis-aligned rectangle of a native element in original image pixels. */
export interface OCRNativeBounds {
  /** Horizontal offset of the element in pixels. */
  readonly x: number

  /** Vertical offset of the element in pixels. */
  readonly y: number

  /** Width of the element in pixels. */
  readonly width: number

  /** Height of the element in pixels. */
  readonly height: number
}

/** A single line recognized by Tesseract in the native hierarchy. */
export interface OCRNativeLine {
  /** Stable identifier of the line. */
  readonly id: string

  /** Recognized text of the line. */
  readonly text: string

  /** Zero-based position of the line in the document reading order. */
  readonly order: number

  /** Recognition confidence in the range from 0 to 100. */
  readonly confidence: number

  /** Bounding box of the line in the original image. */
  readonly bounds: OCRNativeBounds
}

/** A paragraph recognized by Tesseract in the native hierarchy. */
export interface OCRNativeParagraph {
  /** Stable identifier of the paragraph. */
  readonly id: string

  /** Recognized text of the paragraph. */
  readonly text: string

  /** Zero-based position of the paragraph in the document reading order. */
  readonly order: number

  /** Recognition confidence in the range from 0 to 100. */
  readonly confidence: number

  /** Bounding box of the paragraph in the original image. */
  readonly bounds: OCRNativeBounds

  /** Lines of the paragraph in reading order. */
  readonly lines: readonly OCRNativeLine[]
}

/** A block recognized by Tesseract in the native hierarchy. */
export interface OCRNativeBlock {
  /** Stable identifier of the block. */
  readonly id: string

  /** Recognized text of the block. */
  readonly text: string

  /** Zero-based position of the block in the document reading order. */
  readonly order: number

  /** Recognition confidence in the range from 0 to 100. */
  readonly confidence: number

  /** Bounding box of the block in the original image. */
  readonly bounds: OCRNativeBounds

  /** Paragraphs of the block in reading order. */
  readonly paragraphs: readonly OCRNativeParagraph[]
}

/** Native Tesseract layout hierarchy of a single image. */
export interface OCRNativeStructure {
  /** Blocks of the page in the reading order reported by Tesseract. */
  readonly blocks: readonly OCRNativeBlock[]
}

/** Check whether a value is a finite number. */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Check whether a value is a well-formed {@link OCRNativeBounds}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when all four fields are finite numbers.
 */
export function isOCRNativeBounds(value: unknown): value is OCRNativeBounds {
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
    isFiniteNumber(candidate.width) &&
    isFiniteNumber(candidate.height)
  )
}

/**
 * Check whether a value is a well-formed {@link OCRNativeLine}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when the value carries a text, a finite order and confidence and
 *   valid bounds.
 */
export function isOCRNativeLine(value: unknown): value is OCRNativeLine {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly id?: unknown
    readonly text?: unknown
    readonly order?: unknown
    readonly confidence?: unknown
    readonly bounds?: unknown
  }

  return (
    typeof candidate.id === 'string' &&
    typeof candidate.text === 'string' &&
    isFiniteNumber(candidate.order) &&
    isFiniteNumber(candidate.confidence) &&
    isOCRNativeBounds(candidate.bounds)
  )
}

/**
 * Check whether a value is a well-formed {@link OCRNativeParagraph}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when the value is a valid paragraph with valid lines.
 */
export function isOCRNativeParagraph(value: unknown): value is OCRNativeParagraph {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly id?: unknown
    readonly text?: unknown
    readonly order?: unknown
    readonly confidence?: unknown
    readonly bounds?: unknown
    readonly lines?: unknown
  }

  return (
    typeof candidate.id === 'string' &&
    typeof candidate.text === 'string' &&
    isFiniteNumber(candidate.order) &&
    isFiniteNumber(candidate.confidence) &&
    isOCRNativeBounds(candidate.bounds) &&
    Array.isArray(candidate.lines) &&
    candidate.lines.every(isOCRNativeLine)
  )
}

/**
 * Check whether a value is a well-formed {@link OCRNativeBlock}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when the value is a valid block with valid paragraphs.
 */
export function isOCRNativeBlock(value: unknown): value is OCRNativeBlock {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly id?: unknown
    readonly text?: unknown
    readonly order?: unknown
    readonly confidence?: unknown
    readonly bounds?: unknown
    readonly paragraphs?: unknown
  }

  return (
    typeof candidate.id === 'string' &&
    typeof candidate.text === 'string' &&
    isFiniteNumber(candidate.order) &&
    isFiniteNumber(candidate.confidence) &&
    isOCRNativeBounds(candidate.bounds) &&
    Array.isArray(candidate.paragraphs) &&
    candidate.paragraphs.every(isOCRNativeParagraph)
  )
}

/**
 * Check whether a value is a well-formed {@link OCRNativeStructure}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when the value is a valid structure with valid blocks.
 */
export function isOCRNativeStructure(value: unknown): value is OCRNativeStructure {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as { readonly blocks?: unknown }

  return Array.isArray(candidate.blocks) && candidate.blocks.every(isOCRNativeBlock)
}
