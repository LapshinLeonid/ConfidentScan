import { isTextBounds, type TextBounds } from './TextBounds.ts'
import type { OCRPreprocessingDiagnostics } from '@confidentscan/image-processing'
import type { OCRNativeStructure } from './OCRStructure.ts'

/**
 * Oriented geometry of a text block whose line is tilted.
 *
 * The {@link TextBlock.bounds} of a tilted line is its axis-aligned bounding
 * rectangle, which grows with the tilt and overstates the real text height.
 * When an engine reports the direction of the baseline, the block additionally
 * carries the angle of that baseline and its extents along and across it, so a
 * consumer can recover the upright height of the line instead of the inflated
 * bounding box.
 */
export interface TextBlockRotation {
  /**
   * Rotation of the text baseline in radians, normalized so the cosine is
   * non-negative, i.e. the baseline points to the right. A horizontal line has
   * an angle of zero; a positive angle tilts the baseline downward to the
   * right.
   */
  readonly angle: number

  /** Length of the block along its baseline, in original-image pixels. */
  readonly length: number

  /** Thickness of the block across its baseline, in original-image pixels. */
  readonly thickness: number
}

/**
 * A single text block recognized by an OCR engine.
 *
 * The block is the smallest unit of the unified OCR result. Only the identifier
 * and the recognized text are guaranteed to be present, because every engine
 * can report at least the recognized characters. The remaining metadata is
 * optional on purpose: engines differ in the level of detail they expose, and a
 * field that an engine does not provide stays absent instead of being filled
 * with an artificial value such as `0`.
 *
 * `confidence` is therefore `undefined` when the engine reports no confidence,
 * and `bounds` is `undefined` when the engine reports no coordinates (for
 * example an engine that returns plain text only). Consumers that need a
 * geometric layout must treat {@link TextBlock.bounds} as possibly missing and
 * skip blocks without it; use {@link hasTextBlockBounds} to narrow the type.
 */
export interface TextBlock {
  /** Stable identifier of the text block. */
  readonly id: string

  /** Recognized text of the block. */
  readonly text: string

  /**
   * Recognition confidence in the range from 0 to 100, or absent when the
   * engine does not report a confidence.
   *
   * The value is never fabricated: a missing confidence stays `undefined`
   * rather than being replaced with `0`, so a consumer can tell "no data" apart
   * from "very low confidence".
   */
  readonly confidence?: number

  /**
   * Bounding box of the block in the coordinate system of the original image,
   * or absent when the engine does not report coordinates.
   *
   * Coordinates are expressed in pixels of the original image, independent of
   * any preprocessing (for example an upscale) that a concrete engine may apply
   * internally.
   */
  readonly bounds?: TextBounds

  /**
   * Oriented geometry of a tilted line, or absent for an axis-aligned block.
   *
   * Present only when the engine detected a slanted line and reported its
   * direction. {@link TextBlock.bounds} stays the axis-aligned bounding
   * rectangle; this field carries the baseline angle and the extents along and
   * across it, so the layout can use the true line height instead of the
   * bounding box that the tilt inflated.
   */
  readonly rotation?: TextBlockRotation
}

/**
 * Structured OCR output for a single image.
 *
 * The document keeps the full recognized text together with the individual
 * text blocks so that later stages can analyze the document layout. The
 * {@link OCRDocument.blocks} are stored in the reading order reported by the
 * engine, so the array index is the reading-order position of a block.
 *
 * The format is engine-agnostic: a field that a concrete engine does not
 * provide is left absent instead of being filled with a fabricated value. See
 * {@link TextBlock} for the optional metadata of a single block.
 */
export interface OCRDocument {
  /** Width of the source image in pixels. */
  readonly imageWidth: number

  /** Height of the source image in pixels. */
  readonly imageHeight: number

  /** Full recognized text of the image. */
  readonly text: string

  /** Recognized text blocks in reading order. */
  readonly blocks: readonly TextBlock[]

  /**
   * Native Tesseract hierarchy preserved from the engine output.
   *
   * The flat {@link OCRDocument.blocks} list stays the source of truth for the
   * geometric layout reconstruction, while this optional structure keeps the
   * original blocks, paragraphs and lines so that a native layout mode can
   * reuse the segmentation reported by Tesseract. `mapTesseractPageToOCRDocument`
   * always populates it; it is optional so that documents built without the
   * engine output, or produced by engines that report no such hierarchy, keep
   * their previous shape.
   */
  readonly nativeStructure?: OCRNativeStructure

  /**
   * Preprocessing the engine applied to the image before recognition.
   *
   * Records the steps that changed the raster and the deskew outcome, so a
   * diagnostic report can tell whether a step such as deskew actually ran and
   * with what angle. Absent when the engine reports no preprocessing detail
   * (for example a document produced by an engine that performs none).
   */
  readonly preprocessing?: OCRPreprocessingDiagnostics
}

/**
 * Check whether a text block carries a bounding box.
 *
 * Narrows {@link TextBlock} to a block whose {@link TextBlock.bounds} is
 * present, so the geometric layout stages can use the coordinates without
 * additional non-null assertions.
 *
 * Args:
 *   block: Text block to inspect.
 *
 * Returns:
 *   `true` when `block.bounds` is present.
 */
export function hasTextBlockBounds(
  block: TextBlock,
): block is TextBlock & { readonly bounds: TextBounds } {
  return block.bounds !== undefined
}

/**
 * Check whether a value is a well-formed {@link TextBlock}.
 *
 * Only the required fields are checked: `id` and `text` must be strings, while
 * `confidence` and `bounds` may be absent. A present `confidence` must be a
 * finite number and a present `bounds` must be a valid bounding box, so a
 * malformed optional field is rejected instead of silently accepted.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is a valid text block.
 */
export function isTextBlock(value: unknown): value is TextBlock {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly id?: unknown
    readonly text?: unknown
    readonly confidence?: unknown
    readonly bounds?: unknown
    readonly rotation?: unknown
  }

  if (typeof candidate.id !== 'string' || typeof candidate.text !== 'string') {
    return false
  }

  if (
    candidate.confidence !== undefined &&
    !(typeof candidate.confidence === 'number' && Number.isFinite(candidate.confidence))
  ) {
    return false
  }

  if (candidate.rotation !== undefined && !isTextBlockRotation(candidate.rotation)) {
    return false
  }

  return candidate.bounds === undefined || isTextBounds(candidate.bounds)
}

/**
 * Check whether a value is a well-formed {@link TextBlockRotation}.
 *
 * The angle must be a finite number and both extents must be finite and
 * non-negative, so a malformed oriented geometry is rejected instead of being
 * accepted and used to shrink a line to a nonsensical height.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is a valid block rotation.
 */
function isTextBlockRotation(value: unknown): value is TextBlockRotation {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const rotation = value as {
    readonly angle?: unknown
    readonly length?: unknown
    readonly thickness?: unknown
  }

  return (
    isFiniteNumber(rotation.angle) &&
    isNonNegativeNumber(rotation.length) &&
    isNonNegativeNumber(rotation.thickness)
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
