/** Metadata-only trace of geometric document region selection. */
export interface DocumentRegionSelection {
  readonly sidebar: 'excluded' | 'ambiguous' | 'not-detected' | 'unavailable'
  readonly bottomPanel: 'excluded' | 'ambiguous' | 'not-detected' | 'unavailable'
  readonly sidebarReason: string
  readonly bottomPanelReason: string
  readonly column: {
    readonly source: 'long-block-left-median' | 'unavailable'
    readonly xRef: number | null
    readonly nominalHeight: number | null
    readonly longBlocks: number
    readonly supportingLongBlocks: number
    /** Agreement ratio, not a calibrated probability of sidebar presence. */
    readonly supportRatio: number | null
  }
  readonly excluded: readonly {
    readonly blockId: string
    readonly reason: 'sidebar' | 'bottom-panel'
  }[]
}
