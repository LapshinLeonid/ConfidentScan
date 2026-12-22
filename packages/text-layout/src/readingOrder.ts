import {
  hasTextBlockBounds,
  type TextBlock,
  type TextBlockRotation,
  type TextBounds,
} from '@confidentscan/ocr-core'
import {
  centerY,
  estimateColumnLeft,
  projectedCenterY,
  unionBounds,
  verticalOverlapRatio,
} from './geometry.ts'
import type { TextLine } from './TextLine.ts'

/**
 * Minimum number of rotated lines that must agree on the reference left edge.
 *
 * Below this support a single slanted line is not enough to justify replacing
 * the default row-major ordering.
 */
const FLOW_MIN_SUPPORT = 2

/**
 * Relative tolerance (of the source image width) for a line to be considered as
 * starting at the reference left edge.
 */
export const FLOW_LEFT_TOLERANCE_RATIO = 0.08

/**
 * Maximum extrapolation of the projected center, as a multiple of the nominal
 * line height.
 *
 * A short line far from the reference would otherwise be projected a long way
 * along the baseline; clamping the shift keeps the key close to the real line.
 */
const FLOW_MAX_EXTRAPOLATION_RATIO = 2

/** Shared vertical reference of a tilted single-column flow. */
export interface FlowReference {
  /** Horizontal coordinate, in pixels, at which line centers are projected. */
  readonly xRef: number

  /** Horizontal distance within which a line is treated as starting at xRef. */
  readonly tolerance: number
}

/**
 * Neutral trace of the global reading-order decision.
 *
 * It records the source of the ordering and the evidence the tilted-flow
 * detection was based on, without the application-specific body-replay
 * evidence, which stays in the application that owns the clinical rules.
 */
export interface FlowOrderingTrace {
  /** Source of the reading order that was resolved. */
  readonly source: 'native' | 'row-major' | 'tilted-flow'

  /** Human-readable reason or rejection of the ordering decision. */
  readonly reason: string

  /** Reference left edge of the flow, or `null` when none was estimated. */
  readonly xRef: number | null

  /** Rotated lines that supported the reference. */
  readonly supportingLines: number

  /** Rotated lines the detection examined. */
  readonly rotatedLines: number
}

/** A visual row: lines whose vertical ranges overlap. */
interface VisualBand<TBlock extends TextBlock> {
  /** Lines that belong to the row, in insertion order. */
  readonly lines: TextLine<TBlock>[]

  /** Bounding box that covers the current lines. */
  bounds: TextBounds
}

/** Order lines top to bottom, left to right within each visual row. */
export function orderLines<TBlock extends TextBlock>(
  lines: readonly TextLine<TBlock>[],
): TextLine<TBlock>[] {
  const sorted = [...lines].sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x)
  const bands: VisualBand<TBlock>[] = []

  for (const line of sorted) {
    const band = bands[bands.length - 1]
    if (band && verticalOverlapRatio(line.bounds, band.bounds) >= 0.5) {
      band.lines.push(line)
      band.bounds = unionBounds([band.bounds, line.bounds])
    } else {
      bands.push({ lines: [line], bounds: line.bounds })
    }
  }

  const ordered: TextLine<TBlock>[] = []
  for (const band of bands) {
    const bandLines = [...band.lines].sort((a, b) => a.bounds.x - b.bounds.x)
    for (const line of bandLines) {
      ordered.push({ ...line, order: ordered.length })
    }
  }
  return ordered
}

/**
 * Recognise the shared vertical reference of a tilted single-column flow.
 *
 * The reference is the lower median of the left edges of the long rotated
 * lines, i.e. of the lines wide enough to carry a reliable slope. The main
 * column starts at the margin and an indented continuation line sits further to
 * the right, so the lower median stays on the margin even when only two long
 * lines are present and one of them is indented; the upper median would jump to
 * the indented edge and lose the support. The flow is accepted only when at
 * least {@link FLOW_MIN_SUPPORT} rotated lines start at that reference and no
 * competing column sits far from it, so an upright document, a page with several
 * columns or a single slanted line all keep the default ordering.
 *
 * Args:
 *   lines: Lines assembled from the OCR blocks.
 *   imageWidth: Width of the source raster in pixels.
 *
 * Returns:
 *   The shared reference, or `null` when no tilted flow is supported.
 */
export function detectTiltedFlow(
  lines: readonly TextLine[],
  imageWidth: number | undefined,
): { reference: FlowReference | null; trace: FlowOrderingTrace } {
  const fallback = (
    reason: string,
    rotatedLines = 0,
    xRef: number | null = null,
    supportingLines = 0,
  ): { reference: null; trace: FlowOrderingTrace } => ({
    reference: null,
    trace: { source: 'row-major', reason, xRef, supportingLines, rotatedLines },
  })
  if (imageWidth === undefined || !Number.isFinite(imageWidth) || imageWidth <= 0) {
    return fallback('image width unavailable')
  }
  const rotated = lines.filter((line) => lineRotation(line) !== undefined)
  if (rotated.length < FLOW_MIN_SUPPORT) {
    return fallback('insufficient rotated lines', rotated.length)
  }
  const xRef = estimateColumnLeft(
    rotated.map((line) => line.bounds),
    imageWidth,
  )
  if (xRef === null) {
    return fallback('no long rotated lines', rotated.length)
  }
  const tolerance = FLOW_LEFT_TOLERANCE_RATIO * imageWidth
  const supporting = rotated.filter((line) => Math.abs(line.bounds.x - xRef) <= tolerance)
  if (supporting.length < FLOW_MIN_SUPPORT) {
    return fallback('insufficient support for reference', rotated.length, xRef, supporting.length)
  }
  if (hasCompetingColumn(rotated, xRef, tolerance, supporting.length)) {
    return fallback('competing column', rotated.length, xRef, supporting.length)
  }
  return {
    reference: { xRef, tolerance },
    trace: {
      source: 'tilted-flow',
      reason: 'supported reference without competing column',
      xRef,
      supportingLines: supporting.length,
      rotatedLines: rotated.length,
    },
  }
}

/**
 * Check whether the rotated lines form a competing second column.
 *
 * A page with several columns must keep the default row-major ordering, so the
 * tilted-flow correction is disabled as soon as a second column is present. A
 * column is recognized when at least {@link FLOW_MIN_SUPPORT} rotated lines
 * share a left edge that lies far from the reference; this keeps a lone block at
 * the page edge (a stamp) from disabling the correction, while any real second
 * column — however short compared with the first — does. A column that is at
 * least as large as the reference cluster is also rejected even when its lines
 * are not tightly aligned, which preserves the previous behaviour on a page
 * that is split evenly between two loose columns.
 *
 * Args:
 *   rotated: All rotated lines of the document.
 *   xRef: Reference left edge of the main column.
 *   tolerance: Horizontal distance within which two left edges agree.
 *   supportingCount: Number of rotated lines that support the reference.
 *
 * Returns:
 *   `true` when a competing column disables the tilted-flow correction.
 */
export function hasCompetingColumn(
  rotated: readonly TextLine[],
  xRef: number,
  tolerance: number,
  supportingCount: number,
): boolean {
  const far = rotated.filter((line) => Math.abs(line.bounds.x - xRef) > 2 * tolerance)
  if (far.length >= supportingCount) {
    return true
  }

  if (far.length < FLOW_MIN_SUPPORT) {
    return false
  }

  const lefts = far.map((line) => line.bounds.x).sort((a, b) => a - b)
  let run = 1
  for (let index = 1; index < lefts.length; index += 1) {
    const previous = lefts[index - 1] ?? 0
    const current = lefts[index] ?? 0
    if (current - previous <= tolerance) {
      run += 1
      if (run >= FLOW_MIN_SUPPORT) {
        return true
      }
    } else {
      run = 1
    }
  }

  return false
}

/**
 * Order lines by their projected center under a tilted flow.
 *
 * The comparator is the one used by the global tilted-flow correction: every
 * line is placed by {@link flowKey} and ties fall back to the left then the top
 * edge. Orders are reassigned from zero so the result can be concatenated with
 * another ordered region.
 *
 * Args:
 *   lines: Lines to place, with placeholder orders.
 *   flow: Shared vertical reference of the flow.
 *   nominalHeight: Estimated height of a single text line.
 *
 * Returns:
 *   The lines in flow order with consecutive orders.
 */
export function orderByFlow<TBlock extends TextBlock>(
  lines: readonly TextLine<TBlock>[],
  flow: FlowReference,
  nominalHeight: number,
): TextLine<TBlock>[] {
  const keyed = lines.map((line) => ({ line, key: flowKey(line, flow, nominalHeight) }))
  keyed.sort(
    (a, b) =>
      a.key - b.key || a.line.bounds.x - b.line.bounds.x || a.line.bounds.y - b.line.bounds.y,
  )
  return keyed.map((entry, index) => ({ ...entry.line, order: index }))
}

/**
 * Compute the ordering key of a line under a tilted flow.
 *
 * Every tilted line has its center projected onto the reference column along
 * its baseline, which yields the same vertical position for lines of different
 * lengths and keeps the keys of one flow comparable. Projecting every tilted
 * line — including an indented continuation line — avoids mixing projected and
 * unprojected keys, which would be incomparable under tilt. A line without a
 * usable baseline keeps its own center, so a block that is not tilted is not
 * dragged onto the reference. When the reference lies outside the horizontal
 * span of the line the projection becomes an extrapolation, which is clamped to
 * the line's own bounding height (or, for a very short line, to
 * {@link FLOW_MAX_EXTRAPOLATION_RATIO} nominal heights); within the span the
 * projection is an interpolation and is used as is.
 *
 * Args:
 *   line: Line to place.
 *   flow: Shared vertical reference.
 *   nominalHeight: Estimated height of a single text line.
 *
 * Returns:
 *   The vertical coordinate used to order the line.
 */
export function flowKey(line: TextLine, flow: FlowReference, nominalHeight: number): number {
  const reference = referenceBlock(line)
  if (!reference || reference.rotation === undefined) {
    return centerY(line.bounds)
  }

  const projected = projectedCenterY(reference, flow.xRef)
  const bounds = reference.bounds
  const natural = centerY(bounds)
  if (flow.xRef >= bounds.x && flow.xRef <= bounds.x + bounds.width) {
    return projected
  }

  const maxShift = Math.max(FLOW_MAX_EXTRAPOLATION_RATIO * nominalHeight, bounds.height)
  const shift = Math.max(-maxShift, Math.min(maxShift, projected - natural))
  return natural + shift
}

/**
 * Pick the block that represents the left edge of a line.
 *
 * The leftmost rotated block is preferred, because the tilt of the line is read
 * from its baseline; when no block of the line carries a rotation the leftmost
 * block is used instead, so a level line still contributes its own left edge.
 *
 * Args:
 *   line: Line whose representative block is searched.
 *
 * Returns:
 *   The representative block, or `undefined` when the line has no located
 *   block.
 */
export function referenceBlock<TBlock extends TextBlock>(
  line: TextLine<TBlock>,
): (TBlock & { readonly bounds: TextBounds }) | undefined {
  let leftmost: (TBlock & { readonly bounds: TextBounds }) | undefined
  let leftmostRotated: (TBlock & { readonly bounds: TextBounds }) | undefined

  for (const block of line.blocks) {
    if (!hasTextBlockBounds(block)) {
      continue
    }
    if (!leftmost || block.bounds.x < leftmost.bounds.x) {
      leftmost = block
    }
    if (block.rotation && (!leftmostRotated || block.bounds.x < leftmostRotated.bounds.x)) {
      leftmostRotated = block
    }
  }

  return leftmostRotated ?? leftmost
}

/**
 * Read the baseline rotation of a line from its representative block.
 *
 * Args:
 *   line: Line to inspect.
 *
 * Returns:
 *   The rotation of the representative block, or `undefined` when the line is
 *   not tilted.
 */
export function lineRotation(line: TextLine): TextBlockRotation | undefined {
  return referenceBlock(line)?.rotation
}
