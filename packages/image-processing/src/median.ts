/**
 * Shared numeric median used by the deskew geometry algorithms.
 *
 * The text-line search (`deskewTextLines.ts`) and the skew model
 * (`skewModel.ts`) both reduce numeric samples with the same robust median, so
 * the helper lives in this single-purpose module instead of being duplicated.
 */

/**
 * Compute the median of a numeric sample.
 *
 * Args:
 *   values: Sample to reduce. May be empty.
 *
 * Returns:
 *   The median, or `0` when the sample is empty.
 */
export function median(values: readonly number[]): number {
  if (values.length === 0) {
    return 0
  }

  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  if (sorted.length % 2 === 1) {
    return sorted[middle] ?? 0
  }

  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}
