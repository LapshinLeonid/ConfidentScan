import { hasTextBlockBounds, type TextBlock, type TextBounds } from '@confidentscan/ocr-core'
import { unionBounds } from './geometry.ts'
import type { TextLine } from './TextLine.ts'

/** A block whose bounding box is known and therefore usable for geometry. */
type BoundedTextBlock = TextBlock & { readonly bounds: TextBounds }

/**
 * A horizontal group of native-line blocks that are separated from their
 * neighbours by a large horizontal gap.
 *
 * A native Tesseract line occasionally carries text that belongs to the
 * heading together with fragments recognized far to the right of the page.
 * Grouping the blocks of such a line into spatial runs keeps the whole line
 * intact (the text, order, paragraphs and raw OCR are never touched) while
 * giving the heading search a chance to look at the leftmost group on its own.
 */
export interface NativeLineRun {
  /** Text of the run, with the block texts joined by single spaces. */
  readonly text: string

  /** Bounding box that covers every block of the run. */
  readonly bounds: TextBounds

  /** Identifiers of the source blocks, left to right. */
  readonly blockIds: readonly string[]

  /**
   * Horizontal gap that separates the run from the previous run, or `0` for
   * the first run of the line.
   */
  readonly leadingGap: number

  /**
   * Horizontal gap that separates the run from the next run, or `0` for the
   * last run of the line.
   */
  readonly trailingGap: number

  /**
   * Lowest recognition confidence of the run's blocks, or `null` when at least
   * one block reports no confidence. Never fabricated from a missing value.
   */
  readonly confidence: number | null

  /** Gap threshold that was used to separate the run from its neighbours. */
  readonly threshold: number
}

/**
 * Multiple of the reference word height at which a gap is treated as a large
 * break between two spatial runs.
 *
 * The threshold is expressed relative to the height of the words rather than
 * in absolute pixels, so the same page keeps the same grouping at any image
 * scale.
 */
export const NATIVE_RUN_REFERENCE_HEIGHT_FACTOR = 4

/**
 * Multiple of the typical (lower-median) inter-block gap at which a gap is
 * treated as a large break between two spatial runs.
 *
 * Together with {@link NATIVE_RUN_REFERENCE_HEIGHT_FACTOR} it keeps the split
 * conservative: only gaps clearly wider than both the word height and the
 * usual spacing of the line start a new run.
 */
export const NATIVE_RUN_TYPICAL_GAP_FACTOR = 6

/**
 * Split the blocks of a native line into spatially connected horizontal runs.
 *
 * The function is a pure, read-only probe: it never mutates the line and only
 * returns evidence for callers that want to look at a spatial group on its own.
 * It is deliberately conservative and returns an empty array whenever the
 * evidence is not reliable or no large gap is present, so a caller that ignores
 * the result keeps its previous behaviour:
 *
 * - the line must carry a native-line identifier and at least two blocks;
 * - every block must have a bounding box with a positive size and a non-empty
 *   text, and the left-to-right order of the blocks must be unambiguous;
 * - the block texts joined by spaces must reproduce the line text after
 *   whitespace is collapsed and trimmed (no OCR folding is applied);
 * - the large-gap threshold is `max(4 x referenceHeight, 6 x typicalGap)`,
 *   where both references are lower medians so a couple of outliers do not
 *   raise the threshold.
 *
 * When a split happens, each returned run carries its text, the union of its
 * block bounds, the original block identifiers, the incoming and outgoing gap
 * and the threshold that was applied.
 *
 * Args:
 *   line: Line whose native blocks are inspected.
 *
 * Returns:
 *   The spatial runs, left to right, or an empty array when no reliable split
 *   can be made.
 */
export function splitNativeLineRuns(line: TextLine): readonly NativeLineRun[] {
  if (line.nativeLineId === undefined) {
    return []
  }

  const blocks = collectReliableBlocks(line)
  if (blocks === null || blocks.length < 2) {
    return []
  }

  const sorted = [...blocks].sort((left, right) => left.bounds.x - right.bounds.x)
  if (!hasUnambiguousOrder(sorted)) {
    return []
  }

  if (!textMatchesBlocks(line.text, sorted)) {
    return []
  }

  const referenceHeight = lowerMedian(
    sorted.filter(hasWordCharacter).map((block) => block.bounds.height),
  )
  if (referenceHeight === null || referenceHeight <= 0) {
    return []
  }

  const gaps = sorted.slice(1).map((block, index) => {
    const previous = sorted[index]!
    return Math.max(0, block.bounds.x - (previous.bounds.x + previous.bounds.width))
  })

  const typicalGap = lowerMedian(gaps.filter((gap) => gap > 0)) ?? 0
  const threshold = Math.max(
    NATIVE_RUN_REFERENCE_HEIGHT_FACTOR * referenceHeight,
    NATIVE_RUN_TYPICAL_GAP_FACTOR * typicalGap,
  )

  const splits: number[] = []
  for (let index = 0; index < gaps.length; index += 1) {
    if ((gaps[index] ?? 0) > threshold) {
      splits.push(index)
    }
  }

  if (splits.length === 0) {
    return []
  }

  const segmentStarts = [0, ...splits.map((index) => index + 1)]
  const segmentEnds = [...splits, sorted.length - 1]

  return segmentStarts.map((start, segment) => {
    const end = segmentEnds[segment]!
    const runBlocks = sorted.slice(start, end + 1)
    const leadingGap = segment === 0 ? 0 : (gaps[splits[segment - 1]!] ?? 0)
    const trailingGap = segment === splits.length ? 0 : (gaps[splits[segment]!] ?? 0)

    return {
      text: runBlocks
        .map((block) => block.text.trim())
        .filter((value) => value.length > 0)
        .join(' '),
      bounds: unionBounds(runBlocks.map((block) => block.bounds)),
      blockIds: runBlocks.map((block) => block.id),
      leadingGap,
      trailingGap,
      confidence: runConfidence(runBlocks),
      threshold,
    }
  })
}

/**
 * Collect the blocks of a line that carry usable geometry and text.
 *
 * Args:
 *   line: Line to inspect.
 *
 * Returns:
 *   The bounded blocks with a non-empty text, or `null` when any block is
 *   missing its coordinates, has a degenerate size or carries no text.
 */
function collectReliableBlocks(line: TextLine): BoundedTextBlock[] | null {
  const blocks: BoundedTextBlock[] = []

  for (const block of line.blocks) {
    if (!hasTextBlockBounds(block)) {
      return null
    }
    if (block.text.trim().length === 0) {
      return null
    }
    if (block.bounds.width <= 0 || block.bounds.height <= 0) {
      return null
    }
    blocks.push(block)
  }

  return blocks
}

/**
 * Check that the left-to-right order of the blocks is unambiguous.
 *
 * Blocks that share the same left edge cannot be ordered by their horizontal
 * position alone, so the geometry is treated as unreliable and no split is
 * attempted.
 *
 * Args:
 *   sorted: Blocks sorted by their left edge.
 *
 * Returns:
 *   `true` when every consecutive pair has a strictly larger left edge.
 */
function hasUnambiguousOrder(sorted: readonly BoundedTextBlock[]): boolean {
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1]!
    const current = sorted[index]!
    if (current.bounds.x <= previous.bounds.x) {
      return false
    }
  }
  return true
}

/**
 * Check that the block texts reproduce the line text.
 *
 * The comparison only collapses whitespace and trims; no OCR folding is
 * applied, so a line whose text and blocks disagree is rejected instead of
 * silently reconciled.
 *
 * Args:
 *   lineText: Text carried by the line.
 *   blocks: Bounded blocks of the line, left to right.
 *
 * Returns:
 *   `true` when the joined block texts equal the line text.
 */
function textMatchesBlocks(lineText: string, blocks: readonly BoundedTextBlock[]): boolean {
  const joined = collapseWhitespace(blocks.map((block) => block.text).join(' '))
  return joined === collapseWhitespace(lineText)
}

/** Collapse every run of whitespace into a single space and trim the result. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/** Check whether a block carries at least one letter. */
function hasWordCharacter(block: BoundedTextBlock): boolean {
  return /\p{L}/u.test(block.text)
}

/**
 * Compute the lowest confidence of a run's blocks.
 *
 * Args:
 *   blocks: Blocks of the run.
 *
 * Returns:
 *   The lowest reported confidence, or `null` when any block reports none.
 */
function runConfidence(blocks: readonly BoundedTextBlock[]): number | null {
  let lowest: number | null = null

  for (const block of blocks) {
    if (typeof block.confidence !== 'number' || !Number.isFinite(block.confidence)) {
      return null
    }
    lowest = lowest === null ? block.confidence : Math.min(lowest, block.confidence)
  }

  return lowest
}

/**
 * Lower median of a list of numbers.
 *
 * With an even count the lower of the two middle values is returned on
 * purpose: the majority of gaps and heights on a line are the small, typical
 * ones, so a couple of large outliers must not raise the reference.
 *
 * Args:
 *   values: Numbers to summarize. May be empty.
 *
 * Returns:
 *   The lower median, or `null` when the list is empty.
 */
function lowerMedian(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null
  }

  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? null
}
