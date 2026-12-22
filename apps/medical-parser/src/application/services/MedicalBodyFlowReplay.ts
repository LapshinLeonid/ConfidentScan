import {
  FLOW_LEFT_TOLERANCE_RATIO,
  centerY,
  detectTiltedFlow,
  flowKey,
  nominalLineHeight,
  orderByFlow,
  orderLines,
  type FlowReference,
  type OrderRecoveryOutcome,
  type OrderRecoveryRequest,
  type TextLine,
} from '@confidentscan/text-layout'
import type { DocumentSectionType } from '@/domain/document/DocumentSection.ts'
import type {
  FlowBodyReplayTrace,
  FlowOrderingTrace,
} from '@/domain/document/LayoutDecisionTrace.ts'
import {
  matchSectionCaptionBlock,
  type BlockCaptionMatch,
} from '@/domain/document/sectionCaptions.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import { hasTextBlockBounds } from '@confidentscan/ocr-core'

/**
 * A structural section heading reproduced by a single located block.
 */
interface SectionAnchor {
  /** Identifier of the block that reproduced the caption. */
  readonly blockId: string

  /** Section the caption introduces. */
  readonly key: DocumentSectionType

  /** Bounding box of the matched block. */
  readonly bounds: TextBounds
}

/**
 * Relative tolerance (of the nominal line height) for a section heading to be
 * treated as belonging to the main column.
 */
const FLOW_ANCHOR_LEFT_TOLERANCE_RATIO = 2

/** Minimum number of distinct section types that confirm a clinical body. */
const FLOW_ANCHOR_MIN_TYPES = 2

/**
 * Retry the tilted-flow ordering on the clinical body after a competing column.
 *
 * The global detection rejects a page as soon as it sees a competing column,
 * which is the safe default. When the rejection is caused by a couple of
 * rotated fragments above the clinical body, the body itself is still a single
 * tilted column. This replay finds the body through independent structural
 * anchors — a unique `patientInfo` heading and at least two distinct section
 * headings that agree with the reference left edge — cuts the prefix above the
 * `patientInfo` heading by one nominal line height, and re-runs the neutral
 * tilted-flow detection on the body lines only. The header prefix keeps its
 * previous row-major order and no line is dropped.
 *
 * The replay refuses to guess: a missing or ambiguous `patientInfo` anchor, a
 * heading that does not agree with the reference, a boundary that would cut a
 * line, a confirmed heading above the boundary or a body that still shows a
 * competing column all keep the previous global row-major ordering.
 *
 * It reuses the neutral reading-order primitives of `@confidentscan/text-layout`
 * ({@link detectTiltedFlow}, {@link orderByFlow}, {@link orderLines}) and only
 * owns the clinical constraints, so it never duplicates the detection or
 * projection algorithms.
 *
 * Args:
 *   request: The geometric lines, the blocks they were built from, the raster
 *     width and the rejected global detection.
 *
 * Returns:
 *   The reordered lines and trace when the body flow is confirmed, or `null`
 *   with a fallback trace otherwise.
 */
export function replayBodyFlow<TBlock extends TextBlock>(
  request: OrderRecoveryRequest<TBlock>,
): OrderRecoveryOutcome<TBlock, FlowOrderingTrace> {
  const { lines, blocks, imageWidth, decision: globalTrace } = request
  const nominalHeight = nominalLineHeight(blocks)
  const xRef = globalTrace.xRef
  if (xRef === null || !Number.isFinite(nominalHeight) || nominalHeight <= 0) {
    return rejectBodyFlow(globalTrace, 'no usable reference for a local replay', {
      nominalHeight: Number.isFinite(nominalHeight) ? nominalHeight : null,
    })
  }

  const { anchors, ambiguous } = collectSectionAnchors(lines, xRef, nominalHeight)
  const anchorBlockIds = anchors.map((anchor) => anchor.blockId)
  const baseReplay = { nominalHeight, anchorCount: anchors.length, anchorBlockIds }
  if (ambiguous) {
    return rejectBodyFlow(globalTrace, 'ambiguous section anchor line', baseReplay)
  }

  const patientAnchors = anchors.filter((anchor) => anchor.key === 'patientInfo')
  if (patientAnchors.length === 0) {
    return rejectBodyFlow(globalTrace, 'no patient-info anchor for the body start', baseReplay)
  }
  if (patientAnchors.length > 1) {
    return rejectBodyFlow(
      globalTrace,
      'several patient-info anchors for the body start',
      baseReplay,
    )
  }

  const distinctKeys = new Set(anchors.map((anchor) => anchor.key))
  if (distinctKeys.size < FLOW_ANCHOR_MIN_TYPES) {
    return rejectBodyFlow(globalTrace, 'fewer than two distinct section anchors', baseReplay)
  }

  const patientAnchor = patientAnchors[0]!
  const boundary = centerY(patientAnchor.bounds) - nominalHeight
  const withBoundary = { ...baseReplay, boundary }

  if (
    lines.some((line) => boundary > line.bounds.y && boundary < line.bounds.y + line.bounds.height)
  ) {
    return replayBodyFlowByAnchorLine(
      lines,
      anchors,
      patientAnchor,
      xRef,
      nominalHeight,
      imageWidth,
      globalTrace,
      withBoundary,
    )
  }
  if (
    anchors.some(
      (anchor) => anchor.blockId !== patientAnchor.blockId && centerY(anchor.bounds) <= boundary,
    )
  ) {
    return rejectBodyFlow(
      globalTrace,
      'a confirmed section heading lies above the boundary',
      withBoundary,
    )
  }

  const prefix = lines.filter((line) => centerY(line.bounds) <= boundary)
  const body = lines.filter((line) => centerY(line.bounds) > boundary)
  if (body.length === 0) {
    return rejectBodyFlow(globalTrace, 'no lines left in the clinical body', withBoundary)
  }

  const bodyDecision = detectTiltedFlow(body, imageWidth)
  const withBody = {
    ...withBoundary,
    prefixLineCount: prefix.length,
    bodyLineCount: body.length,
    supportingLines: bodyDecision.trace.supportingLines,
    rotatedLines: bodyDecision.trace.rotatedLines,
    xRef: bodyDecision.reference?.xRef ?? null,
  }
  if (!bodyDecision.reference) {
    return rejectBodyFlow(globalTrace, `body rejected: ${bodyDecision.trace.reason}`, withBody)
  }

  const tolerance = FLOW_LEFT_TOLERANCE_RATIO * imageWidth
  if (Math.abs(bodyDecision.reference.xRef - xRef) > tolerance) {
    return rejectBodyFlow(
      globalTrace,
      'the local reference disagrees with the global one',
      withBody,
    )
  }

  const orderedPrefix = orderLines(prefix)
  const orderedBody = orderByFlow(body, bodyDecision.reference, nominalHeight)
  const ordered = [...orderedPrefix, ...orderedBody].map((line, index) => ({
    ...line,
    order: index,
  }))

  return {
    lines: ordered,
    trace: {
      source: 'tilted-flow',
      reason: 'local body flow accepted',
      xRef: bodyDecision.reference.xRef,
      supportingLines: bodyDecision.trace.supportingLines,
      rotatedLines: bodyDecision.trace.rotatedLines,
      scope: 'body',
      globalRejection: {
        reason: globalTrace.reason,
        xRef: globalTrace.xRef,
        supportingLines: globalTrace.supportingLines,
        rotatedLines: globalTrace.rotatedLines,
      },
      bodyReplay: {
        accepted: true,
        reason: 'local body flow accepted',
        xRef: bodyDecision.reference.xRef,
        supportingLines: bodyDecision.trace.supportingLines,
        rotatedLines: bodyDecision.trace.rotatedLines,
        nominalHeight,
        boundary,
        anchorCount: anchors.length,
        anchorBlockIds,
        prefixLineCount: prefix.length,
        bodyLineCount: body.length,
      },
    },
  }
}

/**
 * Retry the local body replay by cutting the lines at the patient anchor line.
 *
 * The nominal replay cuts the page at a horizontal boundary one nominal line
 * height above the `patientInfo` caption. When the neighbouring tilted lines
 * overlap in Y the boundary falls inside a box, even though the lines are
 * already separate rows. Because the analyzer orders whole lines rather than
 * pixels, the split can be taken at the row that carries the anchor instead of
 * at a horizontal coordinate. The header prefix keeps its row-major order, the
 * anchor line and everything below it form the body, and the body is reordered
 * by the shared flow projection.
 *
 * The fallback refuses to guess: the anchor must name exactly one row-major
 * line that carries no other block, the prefix must be non-empty and free of
 * any other confirmed section anchor, the flow keys of the main-column rows on
 * both sides of the cut must stay strictly ordered around the anchor key and be
 * separated from it by at least half a nominal line height, and the body must
 * still support a single tilted flow that agrees with the global reference.
 * Any of these failing keeps the previous global row-major ordering.
 */
function replayBodyFlowByAnchorLine<TBlock extends TextBlock>(
  lines: readonly TextLine<TBlock>[],
  anchors: readonly SectionAnchor[],
  patientAnchor: SectionAnchor,
  xRef: number,
  nominalHeight: number,
  imageWidth: number,
  globalTrace: FlowOrderingTrace,
  baseReplay: Partial<FlowBodyReplayTrace>,
): OrderRecoveryOutcome<TBlock, FlowOrderingTrace> {
  const boundary = centerY(patientAnchor.bounds) - nominalHeight
  const withBoundary = { ...baseReplay, boundary }
  const rowMajor = orderLines(lines)

  const anchorIndices: number[] = []
  rowMajor.forEach((line, index) => {
    if (line.blocks.some((block) => block.id === patientAnchor.blockId)) {
      anchorIndices.push(index)
    }
  })
  if (anchorIndices.length !== 1) {
    return rejectBodyFlow(
      globalTrace,
      'anchor-line split rejected: ambiguous patient anchor line',
      withBoundary,
    )
  }

  const anchorIndex = anchorIndices[0]!
  if (anchorIndex === 0) {
    return rejectBodyFlow(
      globalTrace,
      'anchor-line split rejected: no header lines before the anchor',
      withBoundary,
    )
  }

  const anchorLine = rowMajor[anchorIndex]!
  if (anchorLine.blocks.some((block) => block.id !== patientAnchor.blockId)) {
    return rejectBodyFlow(
      globalTrace,
      'anchor-line split rejected: foreign blocks on the anchor line',
      withBoundary,
    )
  }

  const prefix = rowMajor.slice(0, anchorIndex)
  const body = rowMajor.slice(anchorIndex)
  const prefixBlockIds = new Set(prefix.flatMap((line) => line.blocks.map((block) => block.id)))
  if (
    anchors.some(
      (anchor) => anchor.blockId !== patientAnchor.blockId && prefixBlockIds.has(anchor.blockId),
    )
  ) {
    return rejectBodyFlow(
      globalTrace,
      'anchor-line split rejected: another section anchor lies in the header',
      withBoundary,
    )
  }

  const flow: FlowReference = { xRef, tolerance: FLOW_LEFT_TOLERANCE_RATIO * imageWidth }
  const mainColumnTolerance = FLOW_ANCHOR_LEFT_TOLERANCE_RATIO * nominalHeight
  const isMainColumn = (line: TextLine<TBlock>) =>
    Math.abs(line.bounds.x - xRef) <= mainColumnTolerance
  const anchorKey = flowKey(anchorLine, flow, nominalHeight)
  const prefixKeys = prefix.filter(isMainColumn).map((line) => flowKey(line, flow, nominalHeight))
  const bodyKeys = body
    .filter((line) => !line.blocks.some((block) => block.id === patientAnchor.blockId))
    .filter(isMainColumn)
    .map((line) => flowKey(line, flow, nominalHeight))

  if (
    !Number.isFinite(anchorKey) ||
    prefixKeys.some((key) => !Number.isFinite(key) || key >= anchorKey) ||
    bodyKeys.some((key) => !Number.isFinite(key) || key <= anchorKey)
  ) {
    return rejectBodyFlow(
      globalTrace,
      'anchor-line split rejected: ambiguous neighbouring rows',
      withBoundary,
    )
  }

  const minSeparation = 0.5 * nominalHeight
  if (
    prefixKeys.length === 0 ||
    bodyKeys.length === 0 ||
    anchorKey - Math.max(...prefixKeys) < minSeparation ||
    Math.min(...bodyKeys) - anchorKey < minSeparation
  ) {
    return rejectBodyFlow(
      globalTrace,
      'anchor-line split rejected: ambiguous neighbouring rows',
      withBoundary,
    )
  }

  const bodyDecision = detectTiltedFlow(body, imageWidth)
  const withBody = {
    ...withBoundary,
    prefixLineCount: prefix.length,
    bodyLineCount: body.length,
    supportingLines: bodyDecision.trace.supportingLines,
    rotatedLines: bodyDecision.trace.rotatedLines,
    xRef: bodyDecision.reference?.xRef ?? null,
  }
  if (!bodyDecision.reference) {
    return rejectBodyFlow(globalTrace, `body rejected: ${bodyDecision.trace.reason}`, withBody)
  }

  const tolerance = FLOW_LEFT_TOLERANCE_RATIO * imageWidth
  if (Math.abs(bodyDecision.reference.xRef - xRef) > tolerance) {
    return rejectBodyFlow(
      globalTrace,
      'the local reference disagrees with the global one',
      withBody,
    )
  }

  const orderedPrefix = orderLines(prefix)
  const orderedBody = orderByFlow(body, bodyDecision.reference, nominalHeight)
  const firstBodyLine = orderedBody[0]
  if (
    firstBodyLine === undefined ||
    !firstBodyLine.blocks.some((block) => block.id === patientAnchor.blockId)
  ) {
    return rejectBodyFlow(
      globalTrace,
      'anchor-line split rejected: the anchor is not the first body row',
      withBody,
    )
  }

  const ordered = [...orderedPrefix, ...orderedBody].map((line, index) => ({
    ...line,
    order: index,
  }))

  const reason = 'local body flow accepted (anchor-line split)'
  return {
    lines: ordered,
    trace: {
      source: 'tilted-flow',
      reason,
      xRef: bodyDecision.reference.xRef,
      supportingLines: bodyDecision.trace.supportingLines,
      rotatedLines: bodyDecision.trace.rotatedLines,
      scope: 'body',
      globalRejection: {
        reason: globalTrace.reason,
        xRef: globalTrace.xRef,
        supportingLines: globalTrace.supportingLines,
        rotatedLines: globalTrace.rotatedLines,
      },
      bodyReplay: {
        accepted: true,
        reason,
        xRef: bodyDecision.reference.xRef,
        supportingLines: bodyDecision.trace.supportingLines,
        rotatedLines: bodyDecision.trace.rotatedLines,
        nominalHeight,
        boundary,
        anchorCount: anchors.length,
        anchorBlockIds: anchors.map((anchor) => anchor.blockId),
        prefixLineCount: prefix.length,
        bodyLineCount: body.length,
      },
    },
  }
}

/**
 * Reject a local body replay and keep the global row-major ordering.
 *
 * Args:
 *   globalTrace: Trace of the rejected global detection.
 *   reason: Why the local replay was rejected.
 *   bodyReplay: Partial evidence collected before the rejection.
 *
 * Returns:
 *   The fallback ordering trace, annotated with the replay attempt.
 */
function rejectBodyFlow<TBlock extends TextBlock>(
  globalTrace: FlowOrderingTrace,
  reason: string,
  bodyReplay: Partial<FlowBodyReplayTrace>,
): OrderRecoveryOutcome<TBlock, FlowOrderingTrace> {
  return {
    lines: null,
    trace: {
      ...globalTrace,
      scope: 'document',
      globalRejection: {
        reason: globalTrace.reason,
        xRef: globalTrace.xRef,
        supportingLines: globalTrace.supportingLines,
        rotatedLines: globalTrace.rotatedLines,
      },
      bodyReplay: {
        accepted: false,
        reason,
        xRef: null,
        supportingLines: 0,
        rotatedLines: 0,
        nominalHeight: null,
        boundary: null,
        anchorCount: 0,
        anchorBlockIds: [],
        prefixLineCount: 0,
        bodyLineCount: 0,
        ...bodyReplay,
      },
    },
  }
}

/**
 * Collect the section headings that start the clinical body.
 *
 * A heading is a section anchor only when one of its own blocks reproduces a
 * known caption in full (see {@link matchSectionCaptionBlock}) and the block
 * starts at the reference left edge, within
 * {@link FLOW_ANCHOR_LEFT_TOLERANCE_RATIO} nominal line heights. Comparing the
 * blocks of a line instead of the joined text keeps a heading that the layout
 * merged with a neighbouring fragment usable. A line that reproduces two
 * different section captions is ambiguous and is not used as an anchor.
 */
function collectSectionAnchors<TBlock extends TextBlock>(
  lines: readonly TextLine<TBlock>[],
  xRef: number,
  nominalHeight: number,
): { anchors: SectionAnchor[]; ambiguous: boolean } {
  const tolerance = FLOW_ANCHOR_LEFT_TOLERANCE_RATIO * nominalHeight
  const anchors: SectionAnchor[] = []
  let ambiguous = false

  for (const line of lines) {
    const matches: { block: TBlock; match: BlockCaptionMatch }[] = []
    for (const block of line.blocks) {
      const match = matchSectionCaptionBlock([block.text])
      if (match) {
        matches.push({ block, match })
      }
    }
    if (matches.length === 0) {
      continue
    }

    const keys = new Set(matches.map((entry) => entry.match.key))
    if (keys.size > 1) {
      ambiguous = true
      continue
    }

    const { block, match } = matches[0]!
    if (!hasTextBlockBounds(block)) {
      continue
    }
    if (Math.abs(block.bounds.x - xRef) > tolerance) {
      continue
    }

    anchors.push({ blockId: block.id, key: match.key, bounds: block.bounds })
  }

  return { anchors, ambiguous }
}
