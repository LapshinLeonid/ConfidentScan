import {
  hasTextBlockBounds,
  type OCRNativeStructure,
  type TextBlock,
} from '@confidentscan/ocr-core'
import { medianHeight } from './geometry.ts'
import { DEFAULT_LAYOUT_MODE, type LayoutMode } from './LayoutMode.ts'
import {
  buildLines,
  nominalLineHeight,
  type LineGroupingTrace,
  type LocatedTextBlock,
  type SeparatedBlockPair,
} from './lineBuilding.ts'
import { resolveNativeLayout } from './nativeLayout.ts'
import { buildParagraphs, computeLineGaps } from './paragraphs.ts'
import {
  detectTiltedFlow,
  orderByFlow,
  orderLines,
  type FlowOrderingTrace,
} from './readingOrder.ts'
import type { TextNormalizer } from './textComparison.ts'
import type { TextLine } from './TextLine.ts'
import type { TextParagraph } from './TextParagraph.ts'
import {
  isCaption,
  isHeading,
  toCandidate,
  type ExtraHeadingCriterion,
  type TextLayoutCandidate,
} from './candidates.ts'
import { resolveTextLayoutOptions, type TextLayoutOptions } from './textLayoutOptions.ts'

/** Input of {@link analyzeTextLayout}. */
export interface TextLayoutInput<TBlock extends TextBlock = TextBlock> {
  /** Recognized text blocks, in the order produced by the OCR engine. */
  readonly blocks: readonly TBlock[]

  /** Source of the reconstructed structure. Defaults to the native mode. */
  readonly mode?: LayoutMode

  /** Native Tesseract hierarchy, required by the `tesseract` mode. */
  readonly nativeStructure?: OCRNativeStructure

  /** Width of the source raster in pixels, or absent when unknown. */
  readonly imageWidth?: number

  /**
   * Height of the source raster in pixels, or absent when unknown.
   *
   * The neutral analysis does not read the raster height itself; it is exposed
   * to the injected block-selection policy and gates the diagnostic trace the
   * caller may expose.
   */
  readonly imageHeight?: number
}

/** Request handed to the block-selection policy before the geometric grouping. */
export interface BlockSelectionRequest<TBlock extends TextBlock> {
  /** Located blocks the grouping would otherwise consume. */
  readonly blocks: readonly LocatedTextBlock<TBlock>[]

  /** Width of the source raster, or absent. */
  readonly imageWidth: number | undefined

  /** Height of the source raster, or absent. */
  readonly imageHeight: number | undefined

  /** Nominal line height estimated from the located blocks. */
  readonly nominalHeight: number
}

/** Outcome of the block-selection policy. */
export interface BlockSelectionOutcome<TBlock extends TextBlock, TSelection> {
  /** Blocks fed to the geometric grouping. */
  readonly blocks: readonly LocatedTextBlock<TBlock>[]

  /** Application-specific evidence of the selection, kept out of the trace. */
  readonly selection: TSelection
}

/** App-injected policy that narrows the blocks before the geometric grouping. */
export type BlockSelector<TBlock extends TextBlock, TSelection> = (
  request: BlockSelectionRequest<TBlock>,
) => BlockSelectionOutcome<TBlock, TSelection>

/** Request handed to the reading-order recovery policy after a global rejection. */
export interface OrderRecoveryRequest<TBlock extends TextBlock> {
  /** Lines assembled by the geometric grouping, with placeholder orders. */
  readonly lines: readonly TextLine<TBlock>[]

  /** Blocks the lines were built from. */
  readonly blocks: readonly LocatedTextBlock<TBlock>[]

  /** Width of the source raster in pixels. */
  readonly imageWidth: number

  /** Rejected decision of the global reading-order algorithm. */
  readonly decision: FlowOrderingTrace
}

/** Outcome of the reading-order recovery policy. */
export interface OrderRecoveryOutcome<TBlock extends TextBlock, TTrace = FlowOrderingTrace> {
  /** Reordered lines, or `null` to keep the neutral row-major fallback. */
  readonly lines: TextLine<TBlock>[] | null

  /** Reading-order trace to report, in the caller's trace vocabulary. */
  readonly trace: TTrace
}

/** App-injected policy that recovers the reading order after a global rejection. */
export type OrderRecovery<TBlock extends TextBlock, TTrace> = (
  request: OrderRecoveryRequest<TBlock>,
) => OrderRecoveryOutcome<TBlock, TTrace>

/**
 * App-injected policies of the neutral analysis.
 *
 * Every policy is optional; without any the analysis keeps the neutral
 * behaviour. The policies let an application keep its domain rules out of the
 * shared package while reusing the universal grouping, ordering and paragraph
 * algorithms unchanged.
 */
export interface LayoutPolicies<TBlock extends TextBlock, TSelection, TTrace> {
  /** Narrows the blocks before the geometric grouping. */
  readonly selectBlocks?: BlockSelector<TBlock, TSelection>

  /** Recovers the reading order after the global algorithm rejects a competing column. */
  readonly recoverOrder?: OrderRecovery<TBlock, TTrace>

  /** Text normalizer used by the near-duplicate guard of the line grouping. */
  readonly normalizeText?: TextNormalizer

  /** Extra heading criterion applied after the height and colon heuristics. */
  readonly extraHeadingCriterion?: ExtraHeadingCriterion<TBlock>
}

/**
 * Neutral reading-order and grouping trace.
 *
 * It records the block counts, the blocks dropped for a missing box or left
 * unassigned by the native hierarchy, the rejected grouping comparisons and the
 * global flow decision, without the application-specific region and body-replay
 * evidence, which stays in the application that owns those rules.
 */
export interface LayoutAnalysisTrace {
  /** Number of blocks passed by the caller, including those without a box. */
  readonly rawBlockCount: number

  /** Number of blocks that carried a bounding box. */
  readonly locatedBlockCount: number

  /** Number of distinct blocks used by the resolved lines. */
  readonly effectiveBlockCount: number

  /** Blocks that were not used, with the neutral reason. */
  readonly rejectedBlocks: readonly {
    readonly blockId: string
    readonly reason: 'missing-bounds' | 'not-assigned-to-native-line'
  }[]

  /** Nominal line height of the geometric grouping, or `null` on the native path. */
  readonly nominalHeight: number | null

  /** Global reading-order decision. */
  readonly flow: FlowOrderingTrace

  /** Capped trace of the rejected geometric grouping comparisons. */
  readonly separatedPairs: readonly SeparatedBlockPair[]

  /** Rejected comparisons dropped once the cap was reached. */
  readonly omittedSeparatedPairs: number
}

/** Result of {@link analyzeTextLayout}. */
export interface TextLayoutAnalysis<TBlock extends TextBlock, TSelection, TTrace> {
  /** Lines reconstructed from the OCR blocks, in reading order. */
  readonly lines: readonly TextLine<TBlock>[]

  /** Paragraphs reconstructed from the lines, in reading order. */
  readonly paragraphs: readonly TextParagraph<TextLine<TBlock>>[]

  /** Lines that look like headings. */
  readonly headings: readonly TextLayoutCandidate[]

  /** Lines that look like captions. */
  readonly captions: readonly TextLayoutCandidate[]

  /** Vertical gaps between consecutive lines, in reading order. */
  readonly lineGaps: readonly number[]

  /** Metadata-only trace of the reconstruction. */
  readonly trace: LayoutAnalysisTrace

  /** Evidence produced by the block-selection policy, or `null` when none ran. */
  readonly selection: TSelection | null

  /** Outcome of the reading-order recovery policy, or `null` when none ran. */
  readonly recovery: OrderRecoveryOutcome<TBlock, TTrace> | null
}

/**
 * Reconstruct the spatial structure of a document from its OCR blocks.
 *
 * The neutral pipeline resolves the native or geometric structure, applies the
 * injected block-selection policy before the geometric grouping, orders the
 * lines with the universal row-major or tilted-flow algorithm (falling back to
 * the recovery policy only after a rejected competing column), groups the lines
 * into paragraphs and flags the heading and caption candidates. Every
 * application-specific rule — which blocks to drop, how to recover the reading
 * order, which extra captions count as headings and how to fold OCR text — is
 * injected through {@link LayoutPolicies}, so the package never knows about the
 * domain while the caller keeps its previous behaviour.
 *
 * Args:
 *   input: Recognized blocks, layout mode, native hierarchy and raster size.
 *   options: Optional threshold overrides.
 *   policies: Optional app-injected policies.
 *
 * Returns:
 *   The reconstructed lines, paragraphs, heading/caption candidates, gaps, the
 *   neutral trace and the evidence produced by the injected policies.
 */
export function analyzeTextLayout<
  TBlock extends TextBlock,
  TSelection = never,
  TTrace extends FlowOrderingTrace = FlowOrderingTrace,
>(
  input: TextLayoutInput<TBlock>,
  options: TextLayoutOptions = {},
  policies: LayoutPolicies<TBlock, TSelection, TTrace> = {},
): TextLayoutAnalysis<TBlock, TSelection, TTrace> {
  const resolved = resolveTextLayoutOptions(options)
  const locatedBlocks = input.blocks.filter(hasTextBlockBounds) as LocatedTextBlock<TBlock>[]
  const native = resolveNativeLayout<TBlock>({
    mode: input.mode ?? DEFAULT_LAYOUT_MODE,
    nativeStructure: input.nativeStructure,
    blocks: locatedBlocks,
  })
  const selectionOutcome = native
    ? null
    : (policies.selectBlocks?.({
        blocks: locatedBlocks,
        imageWidth: input.imageWidth,
        imageHeight: input.imageHeight,
        nominalHeight: nominalLineHeight(locatedBlocks),
      }) ?? null)
  const effectiveBlocks = selectionOutcome?.blocks ?? locatedBlocks
  const selection = selectionOutcome?.selection ?? null
  const recordTrace = input.imageWidth !== undefined && input.imageHeight !== undefined
  const separatedPairs: SeparatedBlockPair[] = []
  const groupingTrace: LineGroupingTrace = { pairs: separatedPairs, omitted: 0 }
  const geometric = native
    ? null
    : orderGeometricLines(
        buildLines(
          effectiveBlocks,
          resolved,
          { normalizeText: policies.normalizeText },
          recordTrace ? groupingTrace : undefined,
        ),
        effectiveBlocks,
        input.imageWidth,
        policies.recoverOrder,
      )
  const lines: readonly TextLine<TBlock>[] = native?.lines ?? geometric!.lines
  const recovery = geometric?.recovery ?? null
  const usedIds = new Set(lines.flatMap((line) => line.blocks.map((block) => block.id)))
  const trace: LayoutAnalysisTrace = {
    rawBlockCount: input.blocks.length,
    locatedBlockCount: locatedBlocks.length,
    effectiveBlockCount: usedIds.size,
    rejectedBlocks: [
      ...input.blocks
        .filter((block) => !hasTextBlockBounds(block))
        .map((block) => ({ blockId: block.id, reason: 'missing-bounds' as const })),
      ...(native
        ? locatedBlocks
            .filter((block) => !usedIds.has(block.id))
            .map((block) => ({
              blockId: block.id,
              reason: 'not-assigned-to-native-line' as const,
            }))
        : []),
    ],
    nominalHeight: native ? null : nominalLineHeight(effectiveBlocks),
    flow: geometric?.trace ?? {
      source: 'native',
      reason: 'native hierarchy used',
      xRef: null,
      supportingLines: 0,
      rotatedLines: 0,
    },
    separatedPairs,
    omittedSeparatedPairs: groupingTrace.omitted,
  }
  const bodyHeight = medianHeight(lines)
  const headings = lines.filter((line) =>
    isHeading(line, bodyHeight, resolved, policies.extraHeadingCriterion),
  )
  const headingOrders = new Set(headings.map((line) => line.order))
  const paragraphs: readonly TextParagraph<TextLine<TBlock>>[] = native
    ? native.paragraphs
    : buildParagraphs(lines, resolved, headingOrders)

  return {
    lines,
    paragraphs,
    headings: headings.map(toCandidate),
    captions: lines.filter((line) => isCaption(line, bodyHeight, resolved)).map(toCandidate),
    lineGaps: computeLineGaps(lines),
    trace,
    selection,
    recovery,
  }
}

/**
 * Order the geometric lines, correcting the reading order of a tilted flow.
 *
 * The universal tilted-flow detection is tried first. When it is accepted the
 * lines are ordered by the shared reference. When it is rejected because of a
 * competing column and the caller injected a recovery policy, that policy may
 * reorder the lines; otherwise — or when the policy keeps the neutral fallback —
 * the lines keep the default row-major ordering.
 */
function orderGeometricLines<TBlock extends TextBlock, TTrace extends FlowOrderingTrace>(
  lines: readonly TextLine<TBlock>[],
  blocks: readonly LocatedTextBlock<TBlock>[],
  imageWidth: number | undefined,
  recoverOrder: OrderRecovery<TBlock, TTrace> | undefined,
): {
  lines: TextLine<TBlock>[]
  trace: FlowOrderingTrace
  recovery: OrderRecoveryOutcome<TBlock, TTrace> | null
} {
  const decision = detectTiltedFlow(lines, imageWidth)
  if (decision.reference) {
    return {
      lines: orderByFlow(lines, decision.reference, nominalLineHeight(blocks)),
      trace: decision.trace,
      recovery: null,
    }
  }

  if (
    recoverOrder &&
    decision.trace.reason === 'competing column' &&
    decision.trace.xRef !== null &&
    imageWidth !== undefined
  ) {
    const recovery = recoverOrder({ lines, blocks, imageWidth, decision: decision.trace })
    if (recovery.lines) {
      return { lines: recovery.lines, trace: recovery.trace, recovery }
    }
    return { lines: orderLines(lines), trace: recovery.trace, recovery }
  }

  return { lines: orderLines(lines), trace: decision.trace, recovery: null }
}
