/**
 * Mapping of the PaddleOCR prototype output to the domain OCR model.
 *
 * The prototype produces a flat list of recognized lines (a box plus its
 * text). This module turns that list into an {@link OCRDocument}, keeping the
 * translation of the engine result separate from the inference code, exactly
 * like `tesseractPageMapping` does for Tesseract.js.
 *
 * PaddleOCR reports an axis-aligned box and an optional confidence per line and
 * has no native block/paragraph hierarchy, so {@link OCRDocument.nativeStructure}
 * is left absent rather than fabricated.
 */

import type { OCRDocument, TextBlock, TextBlockRotation } from './OCRDocument.ts'
import type { PaddleOcrBox, PaddleOcrTextLine } from './paddleOcrPostprocess.ts'

/**
 * Application-supplied enrichment of one recognized text block.
 *
 * The engine attaches an opaque additional-recognition evidence payload to a
 * line and never interprets it. A consumer that gives the evidence a meaning
 * supplies an enricher here: it returns the extra block fields to merge, or
 * `undefined` when the line needs no enrichment. The neutral mapping never
 * reads the evidence itself, so it stays free of any application decision.
 *
 * The enrichment may only add fields: the reserved neutral fields (`id`,
 * `text`, `bounds`, `confidence`, `rotation`) are dropped by the mapping even
 * when the returned object carries them, so a value that crossed an untyped
 * boundary cannot rewrite the raw recognition.
 */
export type PaddleOcrBlockEnricher = (
  line: PaddleOcrTextLine,
) => Record<string, unknown> | undefined

/** Neutral block fields an enrichment must never replace. */
const RESERVED_TEXT_BLOCK_FIELDS: ReadonlySet<string> = new Set([
  'id',
  'text',
  'bounds',
  'confidence',
  'rotation',
])

/**
 * Drop every reserved neutral field from a consumer enrichment payload.
 *
 * A value that is not a plain object yields an empty record, so a malformed
 * payload cannot leak index-keyed fields onto the block.
 *
 * Args:
 *   enrichment: Extra fields returned by a consumer enricher, or `undefined`.
 *
 * Returns:
 *   A new record with only the fields a consumer may add.
 */
function withoutReservedFields(
  enrichment: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (typeof enrichment !== 'object' || enrichment === null) {
    return {}
  }

  const filtered: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(enrichment)) {
    if (!RESERVED_TEXT_BLOCK_FIELDS.has(key)) {
      filtered[key] = value
    }
  }
  return filtered
}

/** Intrinsic size of the source image in pixels. */
export interface PaddleOcrImageDimensions {
  /** Width of the source image in pixels. */
  readonly width: number

  /** Height of the source image in pixels. */
  readonly height: number
}

/** Prefix of the deterministic text block identifiers. */
const BLOCK_ID_PREFIX = 'block'

/**
 * Normalize a confidence to the `0..100` range.
 *
 * A non-finite value yields `undefined` so that a confidence the engine did not
 * provide is left absent instead of being replaced with an artificial `0`.
 *
 * Args:
 *   confidence: Raw confidence in the range from 0 to 1 (or already 0 to 100).
 *   isFraction: When `true` the value is a fraction and is multiplied by 100.
 *
 * Returns:
 *   A finite number inside `0..100`, or `undefined` when the value is not
 *   finite.
 */
function normalizeConfidence(confidence: number, isFraction: boolean): number | undefined {
  if (!Number.isFinite(confidence)) {
    return undefined
  }

  const scaled = isFraction ? confidence * 100 : confidence
  return Math.min(100, Math.max(0, scaled))
}

/**
 * Clamp a value to the closed range `[min, max]`.
 *
 * Args:
 *   value: Value to clamp.
 *   min: Lower bound.
 *   max: Upper bound.
 *
 * Returns:
 *   The value constrained to the range; when `max < min` the lower bound is
 *   returned so a degenerate image size cannot produce a negative result.
 */
function clamp(value: number, min: number, max: number): number {
  if (max < min) {
    return min
  }
  return Math.min(max, Math.max(min, value))
}

/**
 * Oriented geometry of a line, or `undefined` when it is not usable.
 *
 * A line without a rotation stays axis-aligned. A rotation with a non-finite
 * angle or non-positive extents cannot describe a line, so it is dropped
 * instead of being attached as an unusable attribute.
 *
 * Args:
 *   box: Detected box of the line.
 *
 * Returns:
 *   The block rotation to attach, or `undefined` when the box carries none.
 */
function blockRotation(box: PaddleOcrBox): TextBlockRotation | undefined {
  const rotation = box.rotation
  if (!rotation) {
    return undefined
  }
  if (
    !Number.isFinite(rotation.angle) ||
    !Number.isFinite(rotation.length) ||
    rotation.length <= 0 ||
    !Number.isFinite(rotation.thickness) ||
    rotation.thickness <= 0
  ) {
    return undefined
  }
  return { angle: rotation.angle, length: rotation.length, thickness: rotation.thickness }
}

/**
 * Build the structured {@link OCRDocument} from the prototype lines.
 *
 * Args:
 *   lines: Recognized lines in reading order.
 *   dimensions: Intrinsic size of the source image in pixels.
 *   confidenceIsFraction: Whether the line confidences are fractions in `0..1`
 *     (the raw CTC output) rather than percentages. Defaults to `true`.
 *   enrichBlock: Optional consumer-provided enrichment merged into every block.
 *     The neutral default adds nothing, so a standalone engine produces plain
 *     blocks.
 *
 * Returns:
 *   The recognized document: the full text joined by newlines together with
 *   one block per line, in reading order. An image without recognized text
 *   yields an empty text and an empty block list.
 */
export function mapPaddleOcrResultToOCRDocument(
  lines: readonly PaddleOcrTextLine[],
  dimensions: PaddleOcrImageDimensions,
  confidenceIsFraction = true,
  enrichBlock?: PaddleOcrBlockEnricher,
): OCRDocument {
  const blocks: TextBlock[] = []

  for (const line of lines) {
    const confidence =
      line.confidence === undefined
        ? undefined
        : normalizeConfidence(line.confidence, confidenceIsFraction)

    // Clamp the box to the page: a box may not start before the origin and may
    // not extend past the right or bottom edge of the image, so no block ever
    // reports an area outside the recognized page.
    const x = clamp(line.box.x, 0, dimensions.width)
    const y = clamp(line.box.y, 0, dimensions.height)
    const width = Math.min(Math.max(0, line.box.width), Math.max(0, dimensions.width - x))
    const height = Math.min(Math.max(0, line.box.height), Math.max(0, dimensions.height - y))

    const enrichment = enrichBlock?.(line)

    const block: TextBlock = {
      id: `${BLOCK_ID_PREFIX}-${blocks.length}`,
      text: line.text,
      bounds: { x, y, width, height },
    }

    const withConfidence = confidence === undefined ? block : { ...block, confidence }
    const rotation = blockRotation(line.box)
    const withRotation = rotation === undefined ? withConfidence : { ...withConfidence, rotation }
    blocks.push({
      ...withRotation,
      ...withoutReservedFields(enrichment),
    })
  }

  return {
    imageWidth: dimensions.width,
    imageHeight: dimensions.height,
    text: blocks.map((block) => block.text).join('\n'),
    blocks,
  }
}
