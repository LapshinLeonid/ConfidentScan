import {
  DEFAULT_LAYOUT_OPTIONS,
  resolveLayoutOptions,
  type LayoutOptions,
  type ResolvedLayoutOptions,
} from './layoutOptions.ts'

/**
 * Thresholds of the neutral layout analysis.
 *
 * The line-grouping thresholds are owned by {@link LayoutOptions}; this
 * interface adds the paragraph, heading and caption thresholds that the
 * paragraph assembly and the heading/caption heuristics read. Every distance is
 * expressed as a fraction of a reference text height, so the same defaults work
 * for images of different resolutions and stay stable when the OCR coordinates
 * drift by a few pixels.
 */
export interface TextLayoutOptions extends LayoutOptions {
  /** Maximum vertical gap that still keeps two lines in one paragraph. */
  readonly maxParagraphGapRatio?: number

  /** Minimum horizontal overlap for two lines to share a paragraph. */
  readonly minParagraphOverlapRatio?: number

  /** Maximum left-edge difference that still keeps two lines in one paragraph. */
  readonly maxParagraphIndentRatio?: number

  /** Maximum height ratio between two lines of one paragraph. */
  readonly maxParagraphHeightRatio?: number

  /** Minimum line height, relative to the body, for a potential heading. */
  readonly headingHeightRatio?: number

  /** Maximum number of words of a short `label:` line that still counts as a heading. */
  readonly headingMaxWords?: number

  /** Maximum line height, relative to the body, for a potential caption. */
  readonly captionHeightRatio?: number

  /** Maximum number of words of a line that still counts as a potential caption. */
  readonly captionMaxWords?: number
}

/** Resolved thresholds used by the neutral analysis. */
export interface ResolvedTextLayoutOptions extends ResolvedLayoutOptions {
  readonly maxParagraphGapRatio: number
  readonly minParagraphOverlapRatio: number
  readonly maxParagraphIndentRatio: number
  readonly maxParagraphHeightRatio: number
  readonly headingHeightRatio: number
  readonly headingMaxWords: number
  readonly captionHeightRatio: number
  readonly captionMaxWords: number
}

/** Default thresholds of the neutral analysis. */
export const DEFAULT_TEXT_LAYOUT_OPTIONS: ResolvedTextLayoutOptions = {
  ...DEFAULT_LAYOUT_OPTIONS,
  maxParagraphGapRatio: 1,
  minParagraphOverlapRatio: 0.3,
  maxParagraphIndentRatio: 1,
  maxParagraphHeightRatio: 1.5,
  headingHeightRatio: 1.3,
  headingMaxWords: 8,
  captionHeightRatio: 0.85,
  captionMaxWords: 6,
}

/**
 * Merge the caller-provided analysis options with the defaults.
 *
 * Args:
 *   options: Optional threshold overrides.
 *
 * Returns:
 *   The fully resolved thresholds used by the paragraph assembly and the
 *   heading/caption heuristics.
 */
export function resolveTextLayoutOptions(options: TextLayoutOptions): ResolvedTextLayoutOptions {
  return {
    ...resolveLayoutOptions(options),
    maxParagraphGapRatio:
      options.maxParagraphGapRatio ?? DEFAULT_TEXT_LAYOUT_OPTIONS.maxParagraphGapRatio,
    minParagraphOverlapRatio:
      options.minParagraphOverlapRatio ?? DEFAULT_TEXT_LAYOUT_OPTIONS.minParagraphOverlapRatio,
    maxParagraphIndentRatio:
      options.maxParagraphIndentRatio ?? DEFAULT_TEXT_LAYOUT_OPTIONS.maxParagraphIndentRatio,
    maxParagraphHeightRatio:
      options.maxParagraphHeightRatio ?? DEFAULT_TEXT_LAYOUT_OPTIONS.maxParagraphHeightRatio,
    headingHeightRatio:
      options.headingHeightRatio ?? DEFAULT_TEXT_LAYOUT_OPTIONS.headingHeightRatio,
    headingMaxWords: options.headingMaxWords ?? DEFAULT_TEXT_LAYOUT_OPTIONS.headingMaxWords,
    captionHeightRatio:
      options.captionHeightRatio ?? DEFAULT_TEXT_LAYOUT_OPTIONS.captionHeightRatio,
    captionMaxWords: options.captionMaxWords ?? DEFAULT_TEXT_LAYOUT_OPTIONS.captionMaxWords,
  }
}
