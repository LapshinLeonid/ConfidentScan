import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { RasterDimensions } from '@confidentscan/image-processing'

/**
 * Formatting helpers shared by the diagnostic report renderers.
 *
 * Every helper turns one value of a {@link DiagnosticsReport} into the exact
 * text the report used before the renderers were split out. Keeping them in one
 * compact module means the sections and stages agree on how a bounding box, a
 * score, an unknown value, a raster size or a list of block identifiers is
 * written, without repeating the same formatting rule.
 */

/**
 * Format one raster size for the report.
 *
 * Args:
 *   raster: Raster dimensions, or `null` when the stage did not run.
 *
 * Returns:
 *   `width x height`, or an em dash when the size is unknown.
 */
export function formatRaster(raster: RasterDimensions | null): string {
  return raster === null ? '—' : `${raster.width} x ${raster.height}`
}

/**
 * Format a list of per-band gains for the report.
 *
 * Args:
 *   gains: Per-band gains, or `null` when the candidate was not scored.
 *
 * Returns:
 *   The gains joined by commas, or an em dash when unavailable.
 */
export function formatBandGains(gains: readonly number[] | null | undefined): string {
  return gains === null || gains === undefined
    ? '—'
    : gains.map((gain) => gain.toFixed(3)).join(', ')
}

/** Format an optional numeric detail, rendering a missing value as unknown. */
export function formatUnknown(value: number | null): string {
  return value === null ? '—' : String(value)
}

/** Format an optional pixel measurement, rendering a missing value as unknown. */
export function formatOptionalPx(value: number | null): string {
  return value === null ? '—' : `${value.toFixed(3)} px`
}

/** Display geometry without implying a calibrated probability. */
export function formatNumber(value: number | null): string {
  return value === null ? '—' : value.toFixed(3)
}

/** Format a bounding box as a single readable line. */
export function formatBounds(bounds: TextBounds): string {
  return `x=${bounds.x}, y=${bounds.y}, width=${bounds.width}, height=${bounds.height}`
}

/** Format a match score, tolerating a missing value. */
export function formatScore(score: number | null): string {
  return score === null ? '—' : score.toFixed(2)
}

/** Format a list of block identifiers as a single readable line. */
export function formatBlockIds(blockIds: readonly string[]): string {
  return blockIds.length === 0 ? '—' : blockIds.join(', ')
}

/**
 * Format the per-block band coverage of a removed fragment.
 *
 * Args:
 *   coverage: Coverage fractions, one per source block.
 *
 * Returns:
 *   The fractions joined by commas, or an em dash when empty.
 */
export function formatCoverages(coverage: readonly number[]): string {
  return coverage.length === 0 ? '—' : coverage.map((value) => value.toFixed(3)).join(', ')
}
