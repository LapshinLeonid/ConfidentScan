/**
 * Neutral layout options of the universal line reconstruction.
 *
 * Only the thresholds that the application-free stages of the layout
 * analysis consume are defined here: the geometric line grouping
 * ({@link buildLines}) measures every distance against the nominal line height
 * and therefore needs the horizontal-gap and vertical-offset tolerances. The
 * paragraph, heading and caption thresholds stay with the consumer that owns
 * those heuristics, so this module never grows a policy the neutral package
 * must not know about.
 *
 * All options are optional; the values below are the defaults used when a
 * field is omitted. An explicitly provided override is used unchanged.
 */
export interface LayoutOptions {
  /**
   * Maximum horizontal gap between two blocks, relative to the nominal line
   * height, for them to be considered part of the same line.
   *
   * Defaults to `1.5`.
   */
  readonly maxHorizontalGapRatio?: number

  /**
   * Maximum difference of vertical centers, relative to the nominal line
   * height, for a block to be considered part of the same line.
   *
   * Defaults to `0.5`.
   */
  readonly maxVerticalOffsetRatio?: number
}

/** Layout options with every threshold resolved to a concrete number. */
export interface ResolvedLayoutOptions {
  /** Resolved {@link LayoutOptions.maxHorizontalGapRatio}. */
  readonly maxHorizontalGapRatio: number

  /** Resolved {@link LayoutOptions.maxVerticalOffsetRatio}. */
  readonly maxVerticalOffsetRatio: number
}

/** Default thresholds of the neutral line reconstruction. */
export const DEFAULT_LAYOUT_OPTIONS: ResolvedLayoutOptions = {
  maxHorizontalGapRatio: 1.5,
  maxVerticalOffsetRatio: 0.5,
}

/**
 * Merge the user-provided layout options with the defaults.
 *
 * Args:
 *   options: Optional threshold overrides.
 *
 * Returns:
 *   The resolved thresholds; a field that was not provided keeps its default
 *   value and a provided override is used unchanged.
 */
export function resolveLayoutOptions(options: LayoutOptions = {}): ResolvedLayoutOptions {
  return {
    maxHorizontalGapRatio:
      options.maxHorizontalGapRatio ?? DEFAULT_LAYOUT_OPTIONS.maxHorizontalGapRatio,
    maxVerticalOffsetRatio:
      options.maxVerticalOffsetRatio ?? DEFAULT_LAYOUT_OPTIONS.maxVerticalOffsetRatio,
  }
}
