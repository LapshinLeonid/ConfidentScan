import type {
  LayoutDecisionTrace,
  FlowOrderingTrace as MedicalFlowOrderingTrace,
} from '@/domain/document/LayoutDecisionTrace.ts'
import { selectDocumentRegions } from '@/application/services/DocumentRegionSelector.ts'
import { replayBodyFlow } from '@/application/services/MedicalBodyFlowReplay.ts'
import type { DocumentRegionSelection } from '@/domain/document/DocumentRegionSelection.ts'
import type { BottomInterfaceBand } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { TextParagraph } from '@/domain/document/TextParagraph.ts'
import { SECTION_CAPTIONS, normalizeCaption } from '@/domain/document/sectionCaptions.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import {
  analyzeTextLayout as analyzeNeutralTextLayout,
  type LayoutPolicies,
  type TextLayoutAnalysis,
  type TextLayoutCandidate,
  type TextLayoutInput as NeutralTextLayoutInput,
  type TextLayoutOptions as NeutralTextLayoutOptions,
} from '@confidentscan/text-layout'

/**
 * Neutral layout thresholds, extended by the medical analysis.
 *
 * The threshold model is application-free and lives in `@confidentscan/text-layout`;
 * the application re-exports it from this stable path because it is the options
 * type of the medical {@link analyzeTextLayout} signature.
 */
export type TextLayoutOptions = NeutralTextLayoutOptions

/**
 * Input of the medical layout analysis.
 *
 * Extends the neutral input with the medical bottom-interface-band hint, which
 * the region-selection policy reads. Everything else — the blocks, the layout
 * mode, the native hierarchy and the raster size — is the neutral contract.
 */
export interface TextLayoutInput extends NeutralTextLayoutInput<TextBlock> {
  /** Fitted dark bottom-interface band, or absent when none was detected. */
  readonly bottomInterfaceBand?: BottomInterfaceBand | null
}

/**
 * Result of the spatial analysis of a medical document.
 *
 * `lines` and `paragraphs` describe the reconstructed structure in reading
 * order, `headings` and `captions` are heuristic candidates and `lineGaps`
 * holds the vertical gaps between consecutive lines. On top of the neutral
 * analysis the result carries the medical region-selection evidence and the
 * augmented decision trace.
 */
export interface TextLayoutResult {
  /** Lines reconstructed from the OCR blocks, in reading order. */
  readonly lines: readonly TextLine[]

  /** Paragraphs reconstructed from the lines, in reading order. */
  readonly paragraphs: readonly TextParagraph[]

  /** Lines that look like headings. */
  readonly headings: readonly TextLayoutCandidate[]

  /** Lines that look like captions. */
  readonly captions: readonly TextLayoutCandidate[]

  /** Vertical gaps between consecutive lines, in reading order. */
  readonly lineGaps: readonly number[]

  /** Metadata-only region-selection evidence, absent for the native layout path. */
  readonly regionSelection?: DocumentRegionSelection

  /** Augmented metadata-only decision trace, absent without raster dimensions. */
  readonly decisionTrace?: LayoutDecisionTrace
}

/**
 * Known section captions in their normalized form.
 *
 * A line whose normalized text equals one of these strings is treated as a
 * heading candidate even when it is neither taller than the body nor terminated
 * by a colon. The set is built once from the medical caption vocabulary and
 * injected into the neutral analysis as an extra heading criterion, so the
 * shared package never knows about the clinical sections.
 */
const NORMALIZED_SECTION_CAPTIONS: ReadonlySet<string> = new Set(
  Object.values(SECTION_CAPTIONS).flat().map(normalizeCaption),
)

/**
 * Reconstruct the spatial structure of a document from its OCR blocks.
 *
 * The neutral reconstruction, the block selection, the reading-order recovery,
 * the extra heading criterion and the OCR folding are all owned by
 * `@confidentscan/text-layout`; this function only wires the medical policies into it
 * and augments the neutral trace with the region-selection and body-replay
 * evidence. It never changes the medical algorithms themselves, so the previous
 * behaviour is preserved while the clinical rules stay outside the shared
 * package.
 *
 * Args:
 *   input: Recognized blocks, layout mode, native hierarchy, raster size and the
 *     medical bottom-interface band.
 *   options: Optional threshold overrides.
 *
 * Returns:
 *   A {@link TextLayoutResult} with the reconstructed lines, paragraphs,
 *   heading/caption candidates, the gaps between consecutive lines and the
 *   medical trace evidence.
 */
export function analyzeTextLayout(
  input: TextLayoutInput,
  options: TextLayoutOptions = {},
): TextLayoutResult {
  const policies: LayoutPolicies<TextBlock, DocumentRegionSelection, MedicalFlowOrderingTrace> = {
    selectBlocks: (request) => {
      const result = selectDocumentRegions(
        request.blocks,
        request.imageWidth,
        request.imageHeight,
        request.nominalHeight,
        input.bottomInterfaceBand,
      )
      return { blocks: result.blocks, selection: result.diagnostics }
    },
    recoverOrder: replayBodyFlow,
    normalizeText: normalizeCaption,
    extraHeadingCriterion: (line) => isKnownSectionCaption(line.text.trim()),
  }

  const analysis = analyzeNeutralTextLayout<
    TextBlock,
    DocumentRegionSelection,
    MedicalFlowOrderingTrace
  >(input, options, policies)

  return augmentResult(analysis, input)
}

/**
 * Augment the neutral analysis with the medical region and replay evidence.
 *
 * The generic trace keeps the neutral counts, the missing-box and native
 * assignment reasons and the global flow decision; the region-selection
 * exclusions and the bottom-boundary source are added here, in the previous
 * order, so diagnostics keep rendering the same reasons.
 */
function augmentResult(
  analysis: TextLayoutAnalysis<TextBlock, DocumentRegionSelection, MedicalFlowOrderingTrace>,
  input: TextLayoutInput,
): TextLayoutResult {
  const selection = analysis.selection
  const recordTrace = input.imageWidth !== undefined && input.imageHeight !== undefined
  const flow: MedicalFlowOrderingTrace = analysis.recovery
    ? analysis.recovery.trace
    : analysis.trace.flow
  const decisionTrace: LayoutDecisionTrace | undefined = recordTrace
    ? {
        rawBlockCount: analysis.trace.rawBlockCount,
        locatedBlockCount: analysis.trace.locatedBlockCount,
        effectiveBlockCount: analysis.trace.effectiveBlockCount,
        rejectedBlocks: [
          ...analysis.trace.rejectedBlocks.filter((block) => block.reason === 'missing-bounds'),
          ...(selection?.excluded ?? []),
          ...analysis.trace.rejectedBlocks.filter(
            (block) => block.reason === 'not-assigned-to-native-line',
          ),
        ],
        nominalHeight: analysis.trace.nominalHeight,
        flow,
        separatedPairs: analysis.trace.separatedPairs,
        omittedSeparatedPairs: analysis.trace.omittedSeparatedPairs,
        bottomBoundarySource: input.bottomInterfaceBand
          ? input.bottomInterfaceBand.window
            ? 'window'
            : 'full'
          : 'none',
      }
    : undefined

  return {
    lines: analysis.lines,
    paragraphs: analysis.paragraphs,
    headings: analysis.headings,
    captions: analysis.captions,
    lineGaps: analysis.lineGaps,
    ...(decisionTrace ? { decisionTrace } : {}),
    ...(selection && input.imageHeight !== undefined ? { regionSelection: selection } : {}),
  }
}

/**
 * Check whether a line reproduces a known section caption.
 *
 * The comparison normalizes the line with the same OCR-tolerant folding used by
 * the document structure analysis and requires it to equal a caption exactly: a
 * heading merged with unrelated text recognized to its right, or a caption
 * distorted past the normalization, is deliberately not accepted here, so a
 * body line that merely starts with a caption word is never promoted to a
 * heading. Near-misses stay with the structure analysis, which can still accept
 * them through its own similarity threshold.
 */
function isKnownSectionCaption(text: string): boolean {
  return NORMALIZED_SECTION_CAPTIONS.has(normalizeCaption(text))
}
