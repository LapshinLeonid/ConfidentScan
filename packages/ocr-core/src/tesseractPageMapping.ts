/**
 * Mapping of the Tesseract.js recognition output to the domain OCR model.
 *
 * Tesseract.js returns a deeply nested page structure
 * (`blocks` → `paragraphs` → `lines` → `words`). The shape of that structure
 * has changed between Tesseract.js releases, so the whole translation into
 * {@link OCRDocument} lives in this single module. `TesseractEngine` only runs
 * the engine and delegates the interpretation of the result here.
 *
 * The finest text unit with a reliable bounding box and confidence is a word,
 * therefore every recognized word becomes one {@link TextBlock}. Later stages
 * group those blocks into lines and paragraphs (see the layout analysis stage).
 *
 * The original `blocks` → `paragraphs` → `lines` hierarchy is preserved as
 * well, without any spatial regrouping, in {@link OCRDocument.nativeStructure}
 * so that a native layout mode can reuse the segmentation reported by the
 * engine.
 */

import type { Bbox, Page, Word } from 'tesseract.js'

import type { OCRDocument, TextBlock } from './OCRDocument.ts'
import type {
  OCRNativeBlock,
  OCRNativeBounds,
  OCRNativeLine,
  OCRNativeParagraph,
  OCRNativeStructure,
} from './OCRStructure.ts'

/** Intrinsic size of the source image in pixels. */
export interface ImageDimensions {
  /** Width of the source image in pixels. */
  readonly width: number

  /** Height of the source image in pixels. */
  readonly height: number
}

/** Prefix of the deterministic text block identifiers. */
const BLOCK_ID_PREFIX = 'block'

/** Prefix of the deterministic native block identifiers. */
const NATIVE_BLOCK_ID_PREFIX = 'native-block'

/** Prefix of the deterministic native paragraph identifiers. */
const NATIVE_PARAGRAPH_ID_PREFIX = 'native-paragraph'

/** Prefix of the deterministic native line identifiers. */
const NATIVE_LINE_ID_PREFIX = 'native-line'

/**
 * Collect the recognized words in reading order.
 *
 * Tesseract.js already emits the blocks, paragraphs, lines and words in
 * reading order, so a depth-first walk preserves it without any additional
 * spatial sorting.
 *
 * Args:
 *   page: Page returned by Tesseract.js.
 *
 * Returns:
 *   Every word of the page in reading order; an empty array when nothing was
 *   recognized.
 */
function collectWords(page: Page): Word[] {
  const words: Word[] = []

  for (const block of page.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) {
          words.push(word)
        }
      }
    }
  }

  return words
}

/**
 * Check whether a line contains at least one non-blank word.
 *
 * Lines whose words are all empty or whitespace are dropped from the native
 * structure, matching the way the flat block list skips blank words.
 *
 * Args:
 *   words: Words of the line.
 *
 * Returns:
 *   `true` when at least one word has non-whitespace text.
 */
function hasRecognizedText(words: readonly Word[]): boolean {
  return words.some((word) => word.text.trim() !== '')
}

/**
 * Clamp a confidence value of the native Tesseract hierarchy to `0..100`.
 *
 * The native elements always carry a confidence, so a non-finite value is
 * treated as `0` here to keep the native structure free of `NaN`. The flat
 * blocks use {@link normalizeConfidence} instead, which preserves the absence
 * of a confidence reported by the engine.
 *
 * Args:
 *   confidence: Raw confidence reported by Tesseract.js.
 *
 * Returns:
 *   A finite number inside `0..100`.
 */
function clampConfidence(confidence: number): number {
  if (!Number.isFinite(confidence)) {
    return 0
  }

  return Math.min(100, Math.max(0, confidence))
}

/**
 * Normalize the confidence reported for a flat text block.
 *
 * A finite value is clamped to `0..100`; a non-finite value yields `undefined`
 * so that a confidence the engine did not actually provide is left absent
 * instead of being replaced with an artificial `0` (see
 * {@link TextBlock.confidence}).
 *
 * Args:
 *   confidence: Raw confidence reported by Tesseract.js.
 *
 * Returns:
 *   A finite number inside `0..100`, or `undefined` when the value is not
 *   finite.
 */
function normalizeConfidence(confidence: number): number | undefined {
  return Number.isFinite(confidence) ? Math.min(100, Math.max(0, confidence)) : undefined
}

/**
 * Convert a Tesseract.js bounding box into the domain bounds.
 *
 * Tesseract.js reports the two opposite corners (`x0`, `y0`) and (`x1`, `y1`),
 * while the domain model uses an origin plus a size. When the image was
 * upscaled before recognition, the coordinates are divided by the scale factor
 * so that the result stays in the coordinate system of the original image.
 *
 * Args:
 *   bbox: Bounding box reported by Tesseract.js.
 *   scale: Upscale factor applied before recognition, always `>= 1`.
 *
 * Returns:
 *   The block bounds in the coordinate system of the source image.
 */
function toBounds(bbox: Bbox, scale: number): OCRNativeBounds {
  const divisor = Number.isFinite(scale) && scale > 0 ? scale : 1

  return {
    x: bbox.x0 / divisor,
    y: bbox.y0 / divisor,
    width: (bbox.x1 - bbox.x0) / divisor,
    height: (bbox.y1 - bbox.y0) / divisor,
  }
}

/**
 * Build the native Tesseract hierarchy from a Tesseract.js page.
 *
 * The traversal mirrors the order reported by Tesseract.js
 * (`blocks` → `paragraphs` → `lines`) without any spatial regrouping, so the
 * native reading order is preserved. Lines without recognized text are
 * skipped, and empty paragraphs and blocks are dropped so that a page with no
 * text yields an empty structure. Coordinates are divided by the upscale
 * factor exactly like the flat block bounds.
 *
 * Args:
 *   page: Page returned by Tesseract.js.
 *   scale: Upscale factor applied before recognition, always `>= 1`.
 *
 * Returns:
 *   The native hierarchy in the coordinate system of the source image.
 */
function buildNativeStructure(page: Page, scale: number): OCRNativeStructure {
  const blocks: OCRNativeBlock[] = []
  let lineOrder = 0
  let paragraphOrder = 0

  for (const block of page.blocks ?? []) {
    const paragraphs: OCRNativeParagraph[] = []

    for (const paragraph of block.paragraphs ?? []) {
      const lines: OCRNativeLine[] = []

      for (const line of paragraph.lines ?? []) {
        if (!hasRecognizedText(line.words ?? [])) {
          continue
        }

        lines.push({
          id: `${NATIVE_LINE_ID_PREFIX}-${lineOrder}`,
          text: line.text,
          order: lineOrder,
          confidence: clampConfidence(line.confidence),
          bounds: toBounds(line.bbox, scale),
        })
        lineOrder += 1
      }

      if (lines.length === 0) {
        continue
      }

      paragraphs.push({
        id: `${NATIVE_PARAGRAPH_ID_PREFIX}-${paragraphOrder}`,
        text: paragraph.text,
        order: paragraphOrder,
        confidence: clampConfidence(paragraph.confidence),
        bounds: toBounds(paragraph.bbox, scale),
        lines,
      })
      paragraphOrder += 1
    }

    if (paragraphs.length === 0) {
      continue
    }

    blocks.push({
      id: `${NATIVE_BLOCK_ID_PREFIX}-${blocks.length}`,
      text: block.text,
      order: blocks.length,
      confidence: clampConfidence(block.confidence),
      bounds: toBounds(block.bbox, scale),
      paragraphs,
    })
  }

  return { blocks }
}

/**
 * Build the structured {@link OCRDocument} from a Tesseract.js page.
 *
 * Args:
 *   page: Page returned by Tesseract.js.
 *   dimensions: Intrinsic size of the source image in pixels.
 *   scale: Upscale factor applied before recognition. The word coordinates are
 *     divided by it so that the block bounds stay in the coordinate system of
 *     the original image. Defaults to `1`.
 *
 * Returns:
 *   The recognized document: the full text together with one block per
 *   recognized word, in reading order. Blank words are skipped, and an image
 *   without recognized text yields an empty text and an empty block list. The
 *   native Tesseract hierarchy is preserved in `nativeStructure`.
 */
export function mapTesseractPageToOCRDocument(
  page: Page,
  dimensions: ImageDimensions,
  scale = 1,
): OCRDocument {
  const blocks: TextBlock[] = []

  for (const word of collectWords(page)) {
    const text = word.text
    if (text.trim() === '') {
      continue
    }

    const confidence = normalizeConfidence(word.confidence)
    const block: TextBlock = {
      id: `${BLOCK_ID_PREFIX}-${blocks.length}`,
      text,
      bounds: toBounds(word.bbox, scale),
    }

    blocks.push(confidence === undefined ? block : { ...block, confidence })
  }

  return {
    imageWidth: dimensions.width,
    imageHeight: dimensions.height,
    text: page.text,
    blocks,
    nativeStructure: buildNativeStructure(page, scale),
  }
}
