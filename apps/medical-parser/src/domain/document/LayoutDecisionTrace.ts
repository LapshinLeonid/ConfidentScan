import type {
  FlowOrderingTrace as NeutralFlowOrderingTrace,
  SeparatedBlockPair,
} from '@confidentscan/text-layout'

/**
 * Metadata-only evidence from an actual geometric grouping comparison.
 *
 * The comparison record and its neutral reasons are owned by
 * `@confidentscan/text-layout` (the capped grouping trace of the geometric line
 * reconstruction); the application re-exports it from this stable path so
 * consumers and diagnostics keep importing it from the document model.
 */
export type { SeparatedBlockPair } from '@confidentscan/text-layout'

/** Global rejection that triggered a local body replay, when present. */
export interface FlowGlobalRejectionTrace {
  /** Reason the global tilted-flow detection was rejected. */
  readonly reason: string

  /** Global reference left edge, or `null` when it was not estimated. */
  readonly xRef: number | null

  /** Rotated lines that supported the global reference. */
  readonly supportingLines: number

  /** Rotated lines the global detection examined. */
  readonly rotatedLines: number
}

/**
 * Evidence of a local tilted-flow replay on the body region.
 *
 * When the global detection is rejected as a competing column, the same
 * detection is retried on the clinical body only. This record keeps both the
 * outcome and the geometry the replay was based on, so a report can tell a
 * genuinely multi-column page apart from a page whose header merely added a
 * couple of rotated fragments.
 */
export interface FlowBodyReplayTrace {
  /** Whether the local body replay replaced the row-major ordering. */
  readonly accepted: boolean

  /** Human-readable outcome or rejection reason of the replay. */
  readonly reason: string

  /** Reference left edge accepted by the replay, or `null` when none. */
  readonly xRef: number | null

  /** Rotated body lines that supported the local reference. */
  readonly supportingLines: number

  /** Rotated body lines the replay examined. */
  readonly rotatedLines: number

  /** Nominal line height the boundary was measured against. */
  readonly nominalHeight: number | null

  /** Vertical boundary separating the header prefix from the body. */
  readonly boundary: number | null

  /** Number of structural section anchors that confirmed the body. */
  readonly anchorCount: number

  /** Identifiers of the structural section anchor blocks. */
  readonly anchorBlockIds: readonly string[]

  /** Lines kept in the unchanged header prefix. */
  readonly prefixLineCount: number

  /** Lines reordered inside the clinical body. */
  readonly bodyLineCount: number
}

/**
 * Medical reading-order trace: the neutral global ordering trace enriched with
 * the application-only replay evidence.
 *
 * The neutral source, reason and reference fields live in `@confidentscan/text-layout`
 * (see {@link NeutralFlowOrderingTrace}); this interface adds the local
 * body-replay evidence, which describes clinical rules the neutral package must
 * not know about.
 */
export interface FlowOrderingTrace extends NeutralFlowOrderingTrace {
  /**
   * Region the ordering was resolved on.
   *
   * `document` for the previous whole-page behaviour and `body` when a local
   * replay reordered the clinical body under an unchanged header prefix.
   */
  readonly scope?: 'document' | 'body'

  /** Global rejection that led to a local replay, when one was attempted. */
  readonly globalRejection?: FlowGlobalRejectionTrace

  /** Local body replay evidence, present only after a competing column. */
  readonly bodyReplay?: FlowBodyReplayTrace
}

export interface LayoutDecisionTrace {
  readonly rawBlockCount: number
  readonly locatedBlockCount: number
  readonly effectiveBlockCount: number
  readonly rejectedBlocks: readonly {
    readonly blockId: string
    readonly reason: 'missing-bounds' | 'sidebar' | 'bottom-panel' | 'not-assigned-to-native-line'
  }[]
  readonly nominalHeight: number | null
  readonly flow: FlowOrderingTrace
  readonly separatedPairs: readonly SeparatedBlockPair[]
  readonly omittedSeparatedPairs: number
  readonly bottomBoundarySource: 'full' | 'window' | 'none'
}
