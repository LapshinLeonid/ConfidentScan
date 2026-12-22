import type {
  OCRNativeLine,
  OCRNativeParagraph,
  OCRNativeStructure,
  TextBlock,
  TextBounds,
} from '@confidentscan/ocr-core'
import { intersectionArea } from './geometry.ts'
import { DEFAULT_LAYOUT_MODE, type LayoutMode } from './LayoutMode.ts'
import type { LocatedTextBlock } from './lineBuilding.ts'
import type { TextLine } from './TextLine.ts'
import type { TextParagraph } from './TextParagraph.ts'

/**
 * Native layout converted into the neutral line/paragraph contract.
 *
 * The line type is a parameter so a consumer keeps the concrete block type it
 * carries on its lines: the native reconstruction never widens the block type
 * to the neutral one.
 */
export interface NativeLayout<TBlock extends TextBlock = TextBlock> {
  /** Lines taken from the native hierarchy, in the engine reading order. */
  readonly lines: readonly TextLine<TBlock>[]

  /** Paragraphs taken from the native hierarchy, in the engine reading order. */
  readonly paragraphs: readonly TextParagraph<TextLine<TBlock>>[]
}

/** Input of {@link resolveNativeLayout}. */
export interface NativeLayoutRequest<TBlock extends TextBlock = TextBlock> {
  /**
   * Source of the reconstructed structure.
   *
   * Defaults to {@link DEFAULT_LAYOUT_MODE}, which prefers the native
   * segmentation.
   */
  readonly mode?: LayoutMode

  /**
   * Native hierarchy to convert, or absent when the caller has none.
   *
   * When it is absent or carries no lines the request yields `null`, so the
   * caller falls back to the geometric reconstruction.
   */
  readonly nativeStructure?: OCRNativeStructure

  /** Flat recognized blocks, used to fill each line's block list. */
  readonly blocks: readonly LocatedTextBlock<TBlock>[]
}

/**
 * Resolve the native layout when the request asks for it and it is usable.
 *
 * Returns `null` when the mode is not `tesseract`, when no native structure was
 * provided, or when the structure contains no lines. In all these cases the
 * caller falls back to the geometric reconstruction.
 *
 * Args:
 *   request: Layout mode, native hierarchy and flat blocks.
 *
 * Returns:
 *   The converted native layout, or `null` when the caller must fall back.
 */
export function resolveNativeLayout<TBlock extends TextBlock>(
  request: NativeLayoutRequest<TBlock>,
): NativeLayout<TBlock> | null {
  if ((request.mode ?? DEFAULT_LAYOUT_MODE) !== 'tesseract') {
    return null
  }

  if (!request.nativeStructure) {
    return null
  }

  return buildNativeLayout(request.nativeStructure, request.blocks)
}

/**
 * Convert the native hierarchy into lines and paragraphs.
 *
 * The traversal mirrors the order reported by the engine
 * (`blocks` → `paragraphs` → `lines`) without any spatial regrouping, so the
 * native reading order and the original coordinates are preserved. Each line
 * receives the flat blocks that fall inside its box (see
 * {@link assignBlocksToNativeLines}); a native line without recognized words
 * keeps an empty block list. Paragraphs without lines are skipped, and a
 * hierarchy without lines yields `null` so that the caller can fall back to the
 * geometric mode.
 *
 * Args:
 *   native: Native hierarchy to convert.
 *   blocks: Flat recognized blocks, used to fill `TextLine.blocks`.
 *
 * Returns:
 *   The converted layout, or `null` when the hierarchy carries no lines.
 */
export function buildNativeLayout<TBlock extends TextBlock>(
  native: OCRNativeStructure,
  blocks: readonly LocatedTextBlock<TBlock>[],
): NativeLayout<TBlock> | null {
  const nativeLines: OCRNativeLine[] = []
  const nativeParagraphs: OCRNativeParagraph[] = []

  for (const block of native.blocks) {
    for (const paragraph of block.paragraphs) {
      nativeParagraphs.push(paragraph)
      for (const line of paragraph.lines) {
        nativeLines.push(line)
      }
    }
  }

  if (nativeLines.length === 0) {
    return null
  }

  const blocksByLine = assignBlocksToNativeLines(nativeLines, blocks)
  const linesByNativeId = new Map<string, TextLine<TBlock>>()
  const lines: TextLine<TBlock>[] = []

  for (const nativeLine of nativeLines) {
    const line: TextLine<TBlock> = {
      text: nativeLine.text,
      bounds: { ...nativeLine.bounds },
      order: lines.length,
      blocks: blocksByLine.get(nativeLine.id) ?? [],
      nativeLineId: nativeLine.id,
    }
    lines.push(line)
    linesByNativeId.set(nativeLine.id, line)
  }

  const paragraphs: TextParagraph<TextLine<TBlock>>[] = []

  for (const nativeParagraph of nativeParagraphs) {
    const paragraphLines: TextLine<TBlock>[] = []
    for (const nativeLine of nativeParagraph.lines) {
      const line = linesByNativeId.get(nativeLine.id)
      if (line) {
        paragraphLines.push(line)
      }
    }

    if (paragraphLines.length === 0) {
      continue
    }

    paragraphs.push({
      text: nativeParagraph.text,
      bounds: { ...nativeParagraph.bounds },
      order: paragraphs.length,
      lines: paragraphLines,
    })
  }

  return { lines, paragraphs }
}

/**
 * Attach each flat block to the native line that contains it.
 *
 * A block is assigned to the native line with which it shares the largest
 * area; a block that overlaps no native line is not attached to any line, so
 * the native segmentation stays authoritative and a line without recognized
 * words keeps an empty block list. Blocks of a line are ordered left to right.
 *
 * Args:
 *   nativeLines: Native lines of the hierarchy, in reading order.
 *   blocks: Flat recognized blocks.
 *
 * Returns:
 *   A map from native line identifier to its blocks.
 */
export function assignBlocksToNativeLines<TBlock extends TextBlock>(
  nativeLines: readonly OCRNativeLine[],
  blocks: readonly LocatedTextBlock<TBlock>[],
): Map<string, LocatedTextBlock<TBlock>[]> {
  const byLine = new Map<string, LocatedTextBlock<TBlock>[]>()
  for (const line of nativeLines) {
    byLine.set(line.id, [])
  }

  for (const block of blocks) {
    const target = bestNativeLine(block.bounds, nativeLines)
    if (target) {
      byLine.get(target.id)?.push(block)
    }
  }

  for (const lineBlocks of byLine.values()) {
    lineBlocks.sort((a, b) => a.bounds.x - b.bounds.x)
  }

  return byLine
}

/**
 * Pick the native line with the largest overlap with the given box.
 *
 * Args:
 *   bounds: Bounding box of the block.
 *   nativeLines: Native lines to choose from.
 *
 * Returns:
 *   The best-overlapping line, or `null` when the box overlaps no line.
 */
export function bestNativeLine(
  bounds: TextBounds,
  nativeLines: readonly OCRNativeLine[],
): OCRNativeLine | null {
  let best: OCRNativeLine | null = null
  let bestArea = 0

  for (const line of nativeLines) {
    const area = intersectionArea(bounds, line.bounds)
    if (area > bestArea) {
      bestArea = area
      best = line
    }
  }

  return best
}
