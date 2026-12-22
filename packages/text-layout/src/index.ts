/**
 * Public entry point of the neutral text-layout package.
 *
 * The package owns the application-free layout contracts and algorithms of the
 * OCR stage: the neutral line and paragraph models, the layout mode, the
 * geometry primitives (bounding boxes, gaps, overlaps, centers and the
 * column-left estimate) and the universal reading-order reconstruction
 * (row-major ordering, tilted-flow detection and projection). It also owns the
 * two universal paths that rebuild the lines from the flat blocks: the
 * geometric grouping (with its neutral options and capped grouping trace) and
 * the native layout conversion (with the assignment of the flat blocks to the
 * engine's own lines).
 *
 * It never imports application or medical types: the medical parser keeps its
 * own document model and adapts it onto these neutral contracts at its own
 * boundary, so an independent consumer that knows nothing about the medical
 * domain can depend on the package. The block type of a line is a type
 * parameter, so a consumer that carries an application-specific extension of
 * the neutral `@confidentscan/ocr-core` `TextBlock` keeps it statically typed without
 * casts.
 *
 * Import everything from this single entry point:
 *
 * ```ts
 * import { orderLines, type TextLine } from '@confidentscan/text-layout'
 * ```
 */

export { DEFAULT_LAYOUT_MODE, LAYOUT_MODES, isLayoutMode, type LayoutMode } from './LayoutMode.ts'

export { isTextLine, type TextLine } from './TextLine.ts'

export { isTextParagraph, type TextParagraph } from './TextParagraph.ts'

export {
  centerY,
  compareReadingOrder,
  estimateColumnLeft,
  horizontalGap,
  horizontalOverlapRatio,
  intersectionArea,
  layoutBounds,
  lowerMedian,
  medianHeight,
  projectedCenterY,
  referenceHeight,
  unionBounds,
  verticalGap,
  verticalOverlapRatio,
} from './geometry.ts'

export {
  DEFAULT_LAYOUT_OPTIONS,
  resolveLayoutOptions,
  type LayoutOptions,
  type ResolvedLayoutOptions,
} from './layoutOptions.ts'

export { normalizeText, type TextNormalizer } from './textComparison.ts'

export {
  MAX_SEPARATED_PAIRS,
  buildLines,
  nominalLineHeight,
  type LineBuildingConfig,
  type LineGroupingTrace,
  type LineRejectionReason,
  type LocatedTextBlock,
  type SeparatedBlockPair,
} from './lineBuilding.ts'

export {
  assignBlocksToNativeLines,
  bestNativeLine,
  buildNativeLayout,
  resolveNativeLayout,
  type NativeLayout,
  type NativeLayoutRequest,
} from './nativeLayout.ts'

export {
  FLOW_LEFT_TOLERANCE_RATIO,
  detectTiltedFlow,
  flowKey,
  hasCompetingColumn,
  lineRotation,
  orderByFlow,
  orderLines,
  referenceBlock,
  type FlowOrderingTrace,
  type FlowReference,
} from './readingOrder.ts'

export {
  DEFAULT_TEXT_LAYOUT_OPTIONS,
  resolveTextLayoutOptions,
  type ResolvedTextLayoutOptions,
  type TextLayoutOptions,
} from './textLayoutOptions.ts'

export {
  buildParagraphs,
  computeLineGaps,
  continuesParagraph,
  type DraftParagraph,
} from './paragraphs.ts'

export {
  isCaption,
  isHeading,
  toCandidate,
  type ExtraHeadingCriterion,
  type TextLayoutCandidate,
} from './candidates.ts'

export {
  NATIVE_RUN_REFERENCE_HEIGHT_FACTOR,
  NATIVE_RUN_TYPICAL_GAP_FACTOR,
  splitNativeLineRuns,
  type NativeLineRun,
} from './nativeLineRuns.ts'

export {
  analyzeTextLayout,
  type BlockSelectionOutcome,
  type BlockSelectionRequest,
  type BlockSelector,
  type LayoutAnalysisTrace,
  type LayoutPolicies,
  type OrderRecovery,
  type OrderRecoveryOutcome,
  type OrderRecoveryRequest,
  type TextLayoutAnalysis,
  type TextLayoutInput,
} from './layoutAnalysis.ts'
