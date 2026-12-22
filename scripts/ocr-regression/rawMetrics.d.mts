/** Aggregate figures of one document's raw OCR output. */
export interface DocumentRawMetrics {
  /** File name the document describes. */
  readonly fileName: string

  /** Number of recognised characters. */
  readonly characters: number

  /** Recognised block aggregates. */
  readonly blocks: {
    /** Number of recognised blocks. */
    readonly total: number

    /** Number of blocks that carry a bounding box. */
    readonly withBounds: number

    /** Recognised block confidences. */
    readonly confidences: number[]
  }

  /** Layout line aggregates. */
  readonly layoutLines: {
    /** Number of layout lines. */
    readonly total: number

    /** Number of layout lines that carry a bounding box. */
    readonly withBounds: number

    /** Reading-order values of the layout lines. */
    readonly orders: number[]
  }

  /** Source-text geometry, or `null` when the report does not carry it. */
  readonly geometry: DocumentSourceTextGeometry | null
}

/** One raw or effective geometry set of a document. */
export interface DocumentSourceTextGeometrySummary {
  /** Number of blocks the set was built from, or `null` when unmeasured. */
  readonly totalBlocks: number | null

  /** Number of long blocks, or `null` when unmeasured. */
  readonly eligibleCount: number | null

  /** Median thickness in pixels, or `null` when unavailable. */
  readonly medianThicknessPx: number | null

  /** Nearest-rank p10 thickness in pixels, or `null` when unavailable. */
  readonly p10ThicknessPx: number | null

  /** Median length per recognized character in pixels, or `null`. */
  readonly medianLengthPerCharacterPx: number | null

  /** Number of small-thickness blocks, or `null` when unmeasured. */
  readonly smallThicknessCount: number | null

  /** Number of blocks with a valid confidence, or `null` when unmeasured. */
  readonly validConfidenceCount: number | null

  /** Median confidence, or `null` when unavailable. */
  readonly medianConfidence: number | null
}

/** Source-text geometry of a document, separated into raw and effective views. */
export interface DocumentSourceTextGeometry {
  /** How the metric was obtained, or `null` when the report did not say. */
  readonly kind: string | null

  /** Reason the metric is unavailable, or `null`. */
  readonly unavailableReason: string | null

  /** Raw-block geometry, or `null` when unavailable. */
  readonly raw: DocumentSourceTextGeometrySummary | null

  /** Effective-layout geometry, or `null` when unavailable. */
  readonly effective: DocumentSourceTextGeometrySummary | null
}

/** Aggregate source-text geometry of one view across documents. */
export interface SourceTextGeometryAggregate {
  /** Number of documents whose geometry set was measured. */
  readonly availableDocuments: number

  /** Median of the per-document median thickness, or `null`. */
  readonly medianThicknessPx: number | null

  /** Median of the per-document median length per character, or `null`. */
  readonly medianLengthPerCharacterPx: number | null

  /** Summed number of blocks. */
  readonly totalBlocks: number

  /** Summed number of eligible blocks. */
  readonly eligibleCount: number

  /** Summed number of small-thickness blocks. */
  readonly smallThicknessCount: number

  /** Fraction of small-thickness blocks among the eligible ones, or `null`. */
  readonly smallThicknessFraction: number | null

  /** Summed number of blocks with a valid confidence. */
  readonly validConfidenceCount: number

  /** Median of the per-document median confidence, or `null`. */
  readonly medianConfidence: number | null
}

/** Engine-level aggregate metrics of the raw OCR output. */
export interface RawMetricsSummary {
  /** Number of documents described by the report. */
  readonly documents: number

  /** Recognised text length statistics. */
  readonly characters: {
    /** Total number of recognised characters. */
    readonly total: number

    /** Smallest document length, or `null`. */
    readonly min: number | null

    /** Largest document length, or `null`. */
    readonly max: number | null

    /** Mean document length, or `null`. */
    readonly mean: number | null
  }

  /** Block coverage and confidence statistics. */
  readonly blocks: {
    /** Number of recognised blocks. */
    readonly total: number

    /** Number of blocks that carry a bounding box. */
    readonly withBounds: number

    /** Fraction of blocks with coordinates, or `null`. */
    readonly boundsRatio: number | null

    /** Block confidence statistics. */
    readonly confidence: {
      /** Number of blocks with a numeric confidence. */
      readonly count: number

      /** Mean confidence, or `null`. */
      readonly mean: number | null
    }
  }

  /** Layout line coverage and reading-order statistics. */
  readonly layoutLines: {
    /** Number of layout lines. */
    readonly total: number

    /** Number of layout lines that carry a bounding box. */
    readonly withBounds: number

    /** Fraction of layout lines with coordinates, or `null`. */
    readonly boundsRatio: number | null

    /** Fraction of documents with a strictly increasing reading order, or `null`. */
    readonly orderedRatio: number | null
  }

  /** Source-text geometry aggregates, separated into raw and effective views. */
  readonly geometry: {
    /** Aggregates over the raw OCR blocks. */
    readonly raw: SourceTextGeometryAggregate

    /** Aggregates over the effective layout blocks. */
    readonly effective: SourceTextGeometryAggregate
  }
}

/**
 * Parse the diagnostic report into per-document aggregate figures.
 *
 * Args:
 *   text: Content of a diagnostic report produced by the application.
 *
 * Returns:
 *   One entry per described document, in report order.
 */
export declare function parseDiagnosticsDocuments(text: string): DocumentRawMetrics[]

/**
 * Reduce parsed documents to engine-level aggregate metrics.
 *
 * Args:
 *   documents: Documents returned by `parseDiagnosticsDocuments`.
 *
 * Returns:
 *   The aggregate metrics of the engine.
 */
export declare function summarizeRawMetrics(
  documents: readonly DocumentRawMetrics[],
): RawMetricsSummary
