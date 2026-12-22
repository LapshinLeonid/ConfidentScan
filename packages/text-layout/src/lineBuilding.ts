import type { TextBlock, TextBounds } from '@confidentscan/ocr-core'
import {
  centerY,
  compareReadingOrder,
  horizontalGap,
  layoutBounds,
  lowerMedian,
  unionBounds,
} from './geometry.ts'
import type { ResolvedLayoutOptions } from './layoutOptions.ts'
import { normalizeText, type TextNormalizer } from './textComparison.ts'
import type { TextLine } from './TextLine.ts'

/**
 * A neutral text block whose bounding box is present.
 *
 * The geometric line reconstruction needs coordinates, so it operates on this
 * narrowed view of {@link TextBlock}. Blocks that an engine reported without
 * coordinates are filtered out by the caller instead of being assigned a
 * fabricated box.
 */
export type LocatedTextBlock<TBlock extends TextBlock = TextBlock> = TBlock & {
  readonly bounds: TextBounds
}

/**
 * Maximum width of a block whose height still represents a single text line,
 * expressed as a multiple of the document's median block height.
 *
 * Wider boxes can span several visual lines once the text is tilted, so their
 * height is not representative of the real line height and they are excluded
 * from the nominal-height estimate. Measuring the cutoff against the median
 * block height rather than in absolute pixels keeps the estimate valid across
 * image resolutions: the median height scales with the resolution, so the
 * cutoff does too.
 */
const NOMINAL_HEIGHT_MAX_WIDTH_RATIO = 14

/**
 * Maximum horizontal overlap of two blocks, relative to the narrower block,
 * above which they can no longer belong to the same line.
 *
 * The words of one line are laid out next to each other, so their horizontal
 * spans only touch at most; a large overlap means the two boxes cover the same
 * horizontal run and therefore describe different lines. A block that is a
 * near-duplicate of an existing block is exempt, so a line recognized twice is
 * not split apart.
 */
const MAX_SAME_LINE_OVERLAP_RATIO = 0.5

/**
 * Relative tolerance used to recognise two blocks as near-duplicates.
 *
 * The two boxes must agree on their position and size within this fraction of
 * the larger box and carry the same normalized text, which is what a duplicated
 * line looks like after OCR.
 */
const DUPLICATE_GEOMETRY_TOLERANCE = 0.15

/** Bound comparison diagnostics independently of the number of OCR blocks. */
export const MAX_SEPARATED_PAIRS = 2000

/** Why a candidate block was not attached to an existing draft line. */
export type LineRejectionReason = 'vertical-offset' | 'horizontal-gap' | 'horizontal-overlap'

/** Metadata-only evidence from an actual geometric grouping comparison. */
export interface SeparatedBlockPair {
  /** Identifier of the candidate block. */
  readonly blockId: string

  /** Identifiers of the blocks already in the draft line. */
  readonly draftBlockIds: readonly string[]

  /** Bounding box the candidate was measured with. */
  readonly blockBounds: TextBounds

  /** Bounding box of the draft line at the moment of the comparison. */
  readonly draftBounds: TextBounds

  /** Vertical center of the candidate block. */
  readonly blockCenterY: number

  /** Vertical center of the draft line. */
  readonly draftCenterY: number

  /** Tolerated vertical offset at the moment of the comparison. */
  readonly verticalLimit: number

  /** Horizontal gap between the candidate and the draft line. */
  readonly horizontalGap: number

  /** Tolerated horizontal gap at the moment of the comparison. */
  readonly horizontalLimit: number

  /** Reason the candidate was not attached to the draft line. */
  readonly reason: LineRejectionReason
}

/**
 * Capped trace of the geometric grouping comparisons.
 *
 * `pairs` collects the near comparisons that were rejected, and `omitted`
 * counts the near comparisons that were dropped once the cap was reached, so
 * the number of recorded pairs stays bounded independently of the document
 * size while the total count is still observable.
 */
export interface LineGroupingTrace {
  /** Recorded rejected comparisons, up to {@link MAX_SEPARATED_PAIRS}. */
  readonly pairs: SeparatedBlockPair[]

  /** Rejected comparisons that were dropped once the cap was reached. */
  omitted: number
}

/**
 * Configuration of the neutral line reconstruction.
 *
 * The only injectable policy is the text normalizer used by the near-duplicate
 * guard. It defaults to the neutral {@link normalizeText}; a consumer with a
 * domain-specific OCR folding passes its own function, so the neutral package
 * keeps an ordinary comparison while the consumer preserves its previous
 * behaviour.
 */
export interface LineBuildingConfig {
  /** Text normalizer used by the near-duplicate guard. */
  readonly normalizeText?: TextNormalizer
}

/** A line that is still being assembled from blocks. */
interface DraftLine<TBlock extends TextBlock> {
  /** Blocks that currently belong to the line. */
  readonly blocks: LocatedTextBlock<TBlock>[]

  /** Bounding box that covers the current blocks. */
  bounds: TextBounds
}

/**
 * Group blocks into lines using the vertical proximity of their centers.
 *
 * The nominal line height — the median height of the narrow blocks, which are
 * not inflated by the tilt of long boxes — defines both the vertical and the
 * horizontal tolerances, so a line is assembled from blocks whose vertical
 * centers lie within half the nominal height and which stay horizontally close
 * to it. A block center is compared with the mean center of the blocks already
 * in the draft rather than with the growing bounding box, so a tall tilted box
 * cannot drag the reference toward a neighbouring line and swallow a word from
 * it. Box overlap is deliberately not used: a long tilted box overlaps many
 * lines at once and would pull their words together.
 *
 * A block is attached to the closest line it aligns with. When several lines
 * qualify, a line that lies entirely to the left of the block is preferred over
 * one that starts to its right: a word that sits between two neighbours belongs
 * to the line it continues, not to a nearer draft that merely begins after it.
 * Without this preference the greedy nearest-gap choice can pull a word of one
 * line into a draft that starts to its right, splitting a single visual line in
 * two and breaking the caption and section it belongs to. A block that has no
 * line to its left still joins the closest qualifying line, so side-by-side
 * words that arrive in an order other than left to right are not separated.
 *
 * A tilted block is measured by its oriented thickness instead of its inflated
 * bounding box (see {@link layoutBounds}), so the tilt does not merge it with a
 * neighbouring line. The original block objects are preserved unchanged and the
 * input array is never mutated; each returned line keeps its source block ids.
 *
 * Args:
 *   blocks: Located blocks of the document.
 *   options: Resolved line thresholds.
 *   config: Optional injected text normalizer.
 *   trace: Optional capped trace of the rejected comparisons.
 *
 * Returns:
 *   The assembled lines, in insertion order, with placeholder orders.
 */
export function buildLines<TBlock extends TextBlock>(
  blocks: readonly LocatedTextBlock<TBlock>[],
  options: ResolvedLayoutOptions,
  config: LineBuildingConfig = {},
  trace?: LineGroupingTrace,
): TextLine<TBlock>[] {
  const normalize = config.normalizeText ?? normalizeText
  const nominalHeight = nominalLineHeight(blocks)
  const sorted = [...blocks].sort((a, b) => compareReadingOrder(layoutBounds(a), layoutBounds(b)))
  const drafts: DraftLine<TBlock>[] = []

  for (const block of sorted) {
    const blockBounds = layoutBounds(block)
    let best: DraftLine<TBlock> | null = null
    let bestGap = Number.POSITIVE_INFINITY
    let bestLeft: DraftLine<TBlock> | null = null
    let bestLeftGap = Number.POSITIVE_INFINITY

    for (const draft of drafts) {
      const referenceCenter = draftCenter(draft)
      const rejection = lineRejection(
        blockBounds,
        referenceCenter,
        draft.bounds,
        nominalHeight,
        options,
      )
      const reason =
        rejection ?? (conflictsHorizontally(block, draft, normalize) ? 'horizontal-overlap' : null)
      if (reason !== null) {
        if (trace) {
          const gap = horizontalGap(blockBounds, draft.bounds)
          // Report nearby attempted comparisons, not all unrelated row pairs.
          if (
            Math.abs(centerY(blockBounds) - referenceCenter) <= 2 * nominalHeight &&
            gap <= 3 * nominalHeight
          ) {
            if (trace.pairs.length < MAX_SEPARATED_PAIRS) {
              trace.pairs.push({
                blockId: block.id,
                draftBlockIds: draft.blocks.map((member) => member.id),
                blockBounds,
                draftBounds: draft.bounds,
                blockCenterY: centerY(blockBounds),
                draftCenterY: referenceCenter,
                verticalLimit: options.maxVerticalOffsetRatio * nominalHeight,
                horizontalGap: gap,
                horizontalLimit: options.maxHorizontalGapRatio * nominalHeight,
                reason,
              })
            } else {
              trace.omitted += 1
            }
          }
        }
        continue
      }

      const gap = horizontalGap(blockBounds, draft.bounds)
      if (gap < bestGap) {
        bestGap = gap
        best = draft
      }

      const draftRight = draft.bounds.x + draft.bounds.width
      if (draftRight <= blockBounds.x && gap < bestLeftGap) {
        bestLeftGap = gap
        bestLeft = draft
      }
    }

    const target = bestLeft ?? best

    if (target) {
      target.blocks.push(block)
      target.bounds = unionBounds([target.bounds, blockBounds])
    } else {
      drafts.push({ blocks: [block], bounds: blockBounds })
    }
  }

  return drafts.map((draft) => finalizeLine(draft))
}

/**
 * Mean vertical center of the blocks that currently belong to a draft.
 *
 * Averaging over the blocks keeps the reference close to the real text center
 * of the line even when a single tilted box is taller than the others.
 */
function draftCenter<TBlock extends TextBlock>(draft: DraftLine<TBlock>): number {
  let sum = 0
  for (const block of draft.blocks) {
    sum += centerY(layoutBounds(block))
  }
  return sum / draft.blocks.length
}

/**
 * Estimate the nominal line height from the heights of the narrow blocks.
 *
 * Long boxes span several lines once the text is tilted, so their height grows
 * well past the real text height; blocks narrower than
 * {@link NOMINAL_HEIGHT_MAX_WIDTH_RATIO} times the document's median block
 * height stay close to a single line and therefore carry the representative
 * height. The cutoff is derived from the median height so that it scales with
 * the image resolution instead of an absolute pixel width. The lower median is
 * used, mirroring {@link medianHeight}, so a couple of tall boxes do not raise
 * the baseline. When no narrow block is available the median height of every
 * block is used.
 *
 * Args:
 *   blocks: Located blocks of the document. May be empty.
 *
 * Returns:
 *   The nominal line height in pixels, or `1` when no block has a height.
 */
export function nominalLineHeight<TBlock extends TextBlock>(
  blocks: readonly LocatedTextBlock<TBlock>[],
): number {
  const allHeights = blocks
    .map((block) => layoutBounds(block).height)
    .filter((height) => height > 0)
  if (allHeights.length === 0) {
    return 1
  }

  const cutoff = NOMINAL_HEIGHT_MAX_WIDTH_RATIO * lowerMedian(allHeights)
  const narrow = blocks
    .filter((block) => layoutBounds(block).width < cutoff)
    .map((block) => layoutBounds(block).height)
    .filter((height) => height > 0)

  return lowerMedian(narrow.length > 0 ? narrow : allHeights)
}

/**
 * Decide whether a block continues a line with the given center and bounds.
 *
 * The block joins the line only when its vertical center is within half the
 * nominal line height of the line center and it stays within the tolerated
 * horizontal gap. Both thresholds are measured against the nominal height, so
 * the decision is independent of the inflated height of long tilted boxes.
 *
 * Args:
 *   block: Bounding box of the candidate block.
 *   lineCenter: Mean vertical center of the blocks already in the line.
 *   lineBounds: Bounding box that covers the blocks already in the line.
 *   nominalHeight: Estimated height of a single text line.
 *   options: Resolved line thresholds.
 *
 * Returns:
 *   The first rejection reason, or null when the block is geometrically compatible.
 */
function lineRejection(
  block: TextBounds,
  lineCenter: number,
  lineBounds: TextBounds,
  nominalHeight: number,
  options: ResolvedLayoutOptions,
): 'vertical-offset' | 'horizontal-gap' | null {
  if (Math.abs(centerY(block) - lineCenter) > options.maxVerticalOffsetRatio * nominalHeight) {
    return 'vertical-offset'
  }

  return horizontalGap(block, lineBounds) <= options.maxHorizontalGapRatio * nominalHeight
    ? null
    : 'horizontal-gap'
}

/**
 * Decide whether a block is horizontally incompatible with a draft line.
 *
 * The candidate is rejected when it overlaps any block already in the draft by
 * more than {@link MAX_SAME_LINE_OVERLAP_RATIO} of the narrower block, because
 * two words of one line never cover the same horizontal run. A near-duplicate
 * block is exempt, so a line that the engine recognized twice is still joined
 * instead of being torn apart by a single intersection.
 *
 * Args:
 *   block: Candidate block.
 *   draft: Draft line the block may join.
 *   normalize: Text normalizer used by the near-duplicate guard.
 *
 * Returns:
 *   `true` when the block must not join the draft.
 */
function conflictsHorizontally<TBlock extends TextBlock>(
  block: LocatedTextBlock<TBlock>,
  draft: DraftLine<TBlock>,
  normalize: TextNormalizer,
): boolean {
  const blockBounds = layoutBounds(block)

  for (const member of draft.blocks) {
    if (isNearDuplicateBlock(block, member, normalize)) {
      continue
    }

    const memberBounds = layoutBounds(member)
    const minWidth = Math.min(blockBounds.width, memberBounds.width)
    if (minWidth <= 0) {
      continue
    }

    const overlap =
      Math.min(blockBounds.x + blockBounds.width, memberBounds.x + memberBounds.width) -
      Math.max(blockBounds.x, memberBounds.x)
    if (overlap > 0 && overlap / minWidth > MAX_SAME_LINE_OVERLAP_RATIO) {
      return true
    }
  }

  return false
}

/**
 * Check whether two blocks are near-duplicates of each other.
 *
 * Two blocks are duplicates when their normalized text matches and their boxes
 * agree on the position and the size within {@link DUPLICATE_GEOMETRY_TOLERANCE}
 * of the larger box. Blocks without recognized text are never duplicates, so an
 * empty block does not shield a real second line from the overlap guard. The
 * text comparison is delegated to the injected normalizer, so the neutral
 * default and a consumer-specific folding stay interchangeable.
 *
 * Args:
 *   a: First block.
 *   b: Second block.
 *   normalize: Text normalizer used for the comparison.
 *
 * Returns:
 *   `true` when the blocks describe the same recognized line twice.
 */
function isNearDuplicateBlock<TBlock extends TextBlock>(
  a: LocatedTextBlock<TBlock>,
  b: LocatedTextBlock<TBlock>,
  normalize: TextNormalizer,
): boolean {
  const aText = normalize(a.text)
  const bText = normalize(b.text)
  if (aText.length === 0 || bText.length === 0 || aText !== bText) {
    return false
  }

  const aBounds = layoutBounds(a)
  const bBounds = layoutBounds(b)
  const toleranceWidth = DUPLICATE_GEOMETRY_TOLERANCE * Math.max(aBounds.width, bBounds.width, 1)
  const toleranceHeight = DUPLICATE_GEOMETRY_TOLERANCE * Math.max(aBounds.height, bBounds.height, 1)

  return (
    Math.abs(aBounds.x - bBounds.x) <= toleranceWidth &&
    Math.abs(aBounds.y - bBounds.y) <= toleranceHeight &&
    Math.abs(aBounds.width - bBounds.width) <= toleranceWidth &&
    Math.abs(aBounds.height - bBounds.height) <= toleranceHeight
  )
}

/** Build an immutable line from a draft, sorting its blocks left to right. */
function finalizeLine<TBlock extends TextBlock>(draft: DraftLine<TBlock>): TextLine<TBlock> {
  const blocks = [...draft.blocks].sort((a, b) => a.bounds.x - b.bounds.x)
  const text = blocks
    .map((block) => block.text.trim())
    .filter((value) => value.length > 0)
    .join(' ')

  return {
    text,
    bounds: unionBounds(blocks.map(layoutBounds)),
    order: 0,
    blocks,
  }
}
