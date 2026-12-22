/**
 * Geometry normalization of the deskew stage.
 *
 * This module owns the orchestration of the geometry normalization: it turns a
 * grayscale raster into an ink map, traces the text lines, fits the straight
 * and piecewise-linear skew models, scores every candidate with the metrics of
 * `deskewCandidates.ts`, applies the guards and, when a candidate clears the
 * threshold, remaps the raster through `deskewRemap.ts`. The public
 * {@link normalizeImageGeometry} function keeps its signature so the package
 * entry point can expose it unchanged; the raster-stage composition that calls
 * it stays in `preprocessImage.ts`.
 */

import type {
  DeskewCandidateDiagnostics,
  DeskewRowRange,
  DeskewScoreRange,
  SkewModelDiagnostics,
  SkewModelKind,
} from './preprocessingDiagnostics.ts'

import {
  computeColumnProfiles,
  computeInkMap,
  estimateLineSlope,
  traceTextLines,
} from './deskewTextLines.ts'

import {
  fitLinearSkewModel,
  fitSkewModel,
  maxAbsSkew,
  modelsDiffer,
  rejectSlopeOutliers,
  toSkewModelDiagnostics,
  type SkewModel,
} from './skewModel.ts'

import {
  bandMetrics,
  isMonotonicRemap,
  outsideRasterFraction,
  projectionSharpness,
  shearedRowProjection,
} from './deskewCandidates.ts'

import { applyDeskewRemap } from './deskewRemap.ts'

/**
 * Minimal relative gain of the row-projection sharpness that the estimated
 * shear must produce. Straightening real text lines concentrates their ink
 * into fewer rows and raises the sharpness; shearing an already-straight page
 * by an angle fabricated from noise does not, which lets the caller reject it.
 *
 * The gain is measured over the common valid row range (see
 * {@link normalizeImageGeometry}), so it no longer depends on the sampled
 * boundary rows and is not comparable with the version-1 gain the old `0.5`
 * threshold was tuned for. On synthetic two-line pages the measured gain is
 * about `0` for straight and noisy pages, `0.13` for a skew of half a degree,
 * and `0.53` for a skew of just under a degree, so the threshold sits in the
 * gap between a skew that is too small to matter and one that clearly does. It
 * is kept conservative rather than lowered to force a single photograph
 * through: a page that does not clear it stays untouched.
 */
export const MIN_SHARPNESS_GAIN = 0.35

/**
 * Relative gain below which a correction is treated as harmful to one of the
 * informative bands (a third of the common comparison range that still carries
 * its ink after the remap). A shear that improves the page on average can still
 * smear the bottom third, where a long line lives; rejecting such a candidate
 * keeps the correction from trading a global gain for a local loss.
 *
 * A horizontal frame or table rule is tilted by any correct deskew, so the band
 * that holds it legitimately loses sharpness: on the synthetic pages used by
 * the tests such a band falls by at most about 10%, while a band whose real
 * text line is smeared by a model that does not describe it falls by 70% to
 * 95%. The guard therefore sits well below the frame effect and well above the
 * smearing effect.
 */
const BAND_DEGRADATION_GUARD = -0.25

/**
 * Version of the sharpness-gain metric {@link normalizeImageGeometry} reports.
 *
 * Version 2 measures the gain over a common valid row range and samples the
 * area outside the raster as a neutral value instead of replicating the
 * boundary rows, so a gain of version 2 is not comparable with a gain of
 * version 1.
 */
export const DESKEW_METRIC_VERSION = 2

/** Reasons the geometry normalization can report for a skipped correction. */
const DESKEW_REASONS = {
  tooSmall: 'image too small to analyze',
  invalidWindow: 'invalid tracing window width',
  invalidAngle: 'invalid maximum skew angle',
  tooFewLines: 'fewer than two text lines could be traced',
  belowMinAngle: 'estimated skew below the minimum angle',
  smallRange: 'common comparison range too small after removing the boundary margin',
  noInk: 'no ink in the common comparison range',
  nonMonotonic: 'remap geometry is not monotonic and would duplicate rows',
  bandDegradation: 'correction would degrade an informative band',
  noCandidate: 'no candidate model passed the guards',
  belowThreshold: 'best model did not raise the row-projection sharpness above the threshold',
  lowerGain: 'lower sharpness gain than the selected model',
} as const

/**
 * Options that tune {@link normalizeImageGeometry}.
 *
 * Every field is optional; the defaults are defined by
 * {@link DEFAULT_GEOMETRY_NORMALIZATION_OPTIONS}.
 */
export interface GeometryNormalizationOptions {
  /**
   * Width, in pixels, of the vertical windows used to trace the text lines.
   *
   * Defaults to `100`.
   */
  readonly windowWidth?: number

  /**
   * Largest skew angle, in degrees, that the correction may reach.
   *
   * Defaults to `15`.
   */
  readonly maxAngleDeg?: number

  /**
   * Smallest skew angle, in degrees, that triggers a remap.
   *
   * A page whose estimated skew stays below this angle is treated as straight
   * and returned untouched, which avoids needlessly resampling a clean scan.
   *
   * Defaults to `0.2`.
   */
  readonly minAngleDeg?: number
}

/** Default values of {@link GeometryNormalizationOptions}. */
export const DEFAULT_GEOMETRY_NORMALIZATION_OPTIONS = {
  windowWidth: 100,
  maxAngleDeg: 15,
  minAngleDeg: 0.2,
} as const satisfies Required<GeometryNormalizationOptions>

/** Outcome of {@link normalizeImageGeometry}. */
export interface GeometryNormalizationResult extends GeometryNormalizationDiagnostics {
  /** Whether a remap was applied to the pixels. */
  readonly applied: boolean

  /**
   * Largest absolute skew angle, in degrees, that was applied. The value is
   * clamped to
   * {@link GeometryNormalizationOptions.maxAngleDeg}. `0` when no remap ran.
   */
  readonly angleDeg: number

  /**
   * Fitted skew model the decision was based on, or `null` when no model was
   * fitted (a page too small to analyze, a disabled step, or too few traced
   * lines).
   */
  readonly model: SkewModelDiagnostics | null

  /**
   * Relative gain of the row-projection sharpness the estimated shear produced,
   * as a fraction (`0.5` means the sharpness grew by half). `0` when the gain
   * was not measured.
   */
  readonly sharpnessGain: number

  /** Minimal relative gain a shear had to produce to be applied. */
  readonly threshold: number
}

/**
 * Extended diagnostic detail of a geometry normalization.
 *
 * The fields beyond the numeric summary are optional on the result so that a
 * caller injecting a preprocessing stub only has to describe what it knows;
 * {@link normalizeImageGeometry} always populates them. Missing optional data
 * is reported as unknown (`null`) by the diagnostic builder rather than being
 * replaced with a fabricated zero.
 */
export interface GeometryNormalizationDiagnostics {
  /** Which skew model was selected, or `none`. */
  readonly modelKind?: SkewModelKind

  /** Number of text lines the model was fitted from, or `null` when unknown. */
  readonly traceCount?: number | null

  /** Number of traces that survived outlier rejection, or `null` when unknown. */
  readonly inlierCount?: number | null

  /** Outcome of every candidate model that was actually checked. */
  readonly candidates?: readonly DeskewCandidateDiagnostics[]

  /** Why no correction was applied, or `null` when one was applied. */
  readonly reason?: string | null

  /** Version of the sharpness-gain metric the gains were measured with. */
  readonly metricVersion?: number

  /**
   * Row range of the traces the model was fitted from, in source raster pixels,
   * or `null` when unknown.
   */
  readonly rowRange?: DeskewRowRange | null

  /**
   * Row range the sharpness gain was scored over, in source raster pixels, or
   * `null` when unknown.
   */
  readonly scoreRange?: DeskewScoreRange | null

  /**
   * Boundary margin removed from both ends of the score range, in source raster
   * pixels, or `null` when unknown.
   */
  readonly margin?: number | null

  /**
   * Width of the vertical tracing windows, in source raster pixels, or `null`
   * when unknown.
   */
  readonly windowWidth?: number | null

  /** Fraction of remap samples outside the raster, or `null` when unknown. */
  readonly outsideRasterFraction?: number | null

  /**
   * Sharpness gain over the top, middle and bottom third of the score range for
   * the candidate the decision was based on, or `null` when unknown.
   */
  readonly bandGains?: readonly number[] | null
}

/**
 * Normalize the geometry of a grayscale image, in place.
 *
 * The page is deskewed so that slanted text lines become horizontal: an ink
 * map is built by subtracting the local background, the text lines are traced
 * inside vertical windows, their slopes are turned into skew models with a
 * robust regression, and the raster is remapped vertically. Two models are
 * fitted — a straight line and a piecewise-linear curve — and the one that
 * sharpens the row projection the most is applied, so an S-shaped perspective
 * skew is corrected while a plain rotation still uses the simpler model. An
 * image whose estimated skew is below
 * {@link GeometryNormalizationOptions.minAngleDeg}, for which fewer than two
 * text lines can be traced, or whose best model does not raise the sharpness
 * enough, is returned untouched.
 *
 * Args:
 *   data: RGBA pixel buffer whose luminance channel is already grayscale. The
 *     red, green and blue channels are replaced in place when a remap runs.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   options: Optional geometry normalization overrides.
 *
 * Returns:
 *   Whether a remap was applied and the largest estimated skew angle.
 */
export function normalizeImageGeometry(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options: GeometryNormalizationOptions = {},
): GeometryNormalizationResult {
  const windowWidth = options.windowWidth ?? DEFAULT_GEOMETRY_NORMALIZATION_OPTIONS.windowWidth
  const maxAngleDeg = options.maxAngleDeg ?? DEFAULT_GEOMETRY_NORMALIZATION_OPTIONS.maxAngleDeg
  const minAngleDeg = options.minAngleDeg ?? DEFAULT_GEOMETRY_NORMALIZATION_OPTIONS.minAngleDeg

  // A skipped run always carries the same shape so a reader can tell the
  // concrete reason apart from a run that applied a correction.
  const skipped = (reason: string): GeometryNormalizationResult => ({
    applied: false,
    angleDeg: 0,
    model: null,
    sharpnessGain: 0,
    threshold: MIN_SHARPNESS_GAIN,
    modelKind: 'none',
    traceCount: null,
    inlierCount: null,
    candidates: [],
    reason,
    metricVersion: DESKEW_METRIC_VERSION,
    rowRange: null,
    scoreRange: null,
    margin: null,
    windowWidth: Number.isFinite(windowWidth) ? windowWidth : null,
    outsideRasterFraction: null,
    bandGains: null,
  })

  if (width < 8 || height < 8 || data.length < width * height * 4) {
    return skipped(DESKEW_REASONS.tooSmall)
  }
  if (!Number.isFinite(windowWidth) || windowWidth < 1) {
    return skipped(DESKEW_REASONS.invalidWindow)
  }
  if (!Number.isFinite(maxAngleDeg) || maxAngleDeg <= 0) {
    return skipped(DESKEW_REASONS.invalidAngle)
  }

  const luminance = new Float64Array(width * height)
  for (let pixel = 0; pixel < luminance.length; pixel += 1) {
    luminance[pixel] = data[pixel * 4] ?? 0
  }

  const maxSlope = Math.tan((maxAngleDeg * Math.PI) / 180)
  const minSlope = Math.tan((Math.max(0, minAngleDeg) * Math.PI) / 180)

  const ink = computeInkMap(luminance, width, height)
  const profiles = computeColumnProfiles(ink, width, height, windowWidth)

  // Full-page row projection, later used to check that the estimated shear
  // actually sharpens the text lines instead of only tilting a straight page.
  const rowProjection = new Float64Array(height)
  for (const profile of profiles) {
    for (let y = 0; y < height; y += 1) {
      rowProjection[y] = (rowProjection[y] ?? 0) + (profile.values[y] ?? 0)
    }
  }

  const lines = traceTextLines(profiles, height, maxSlope, windowWidth)
  const traceCount = lines.length
  if (lines.length < 2) {
    return { ...skipped(DESKEW_REASONS.tooFewLines), traceCount }
  }

  const samples = lines.map((line) => ({
    y: line.points.reduce((sum, point) => sum + point.y, 0) / line.points.length,
    slope: estimateLineSlope(line.points),
  }))
  const inlierCount = rejectSlopeOutliers(samples).length
  const rowRange: DeskewRowRange | null =
    samples.length === 0
      ? null
      : {
          from: Math.min(...samples.map((sample) => sample.y)),
          to: Math.max(...samples.map((sample) => sample.y)),
        }
  // Fit both a straight line and a piecewise-linear curve, then keep the model
  // that sharpens the row projection the most. A straight scan produces a
  // near-zero gain for both and stays untouched, while an S-shaped perspective
  // skew is only captured by the curved model.
  const linearModel = fitLinearSkewModel(samples, height)
  const piecewiseModel = fitSkewModel(samples, height)
  const fittedModels: { readonly model: SkewModel; readonly kind: 'linear' | 'piecewise' }[] = []
  if (linearModel) {
    fittedModels.push({ model: linearModel, kind: 'linear' })
  }
  // Skip the second sharpness pass when the curved model does not differ from
  // the straight one, which is the common case of a plain rotation.
  if (piecewiseModel && (!linearModel || modelsDiffer(piecewiseModel, linearModel, height))) {
    fittedModels.push({ model: piecewiseModel, kind: 'piecewise' })
  }

  if (fittedModels.length === 0) {
    return { ...skipped(DESKEW_REASONS.belowMinAngle), traceCount, inlierCount, rowRange }
  }

  // The remap reads source rows up to `maxCorrectedSlope * (width - 1) / 2`
  // away from the output row at the horizontal edges. Removing that margin from
  // the comparison range makes the baseline and every candidate share the same
  // rows that all of them can sample from inside the raster, so a candidate can
  // no longer win by filling the boundary with a duplicated edge row.
  let maxCorrectedSlope = 0
  for (const { model } of fittedModels) {
    maxCorrectedSlope = Math.max(maxCorrectedSlope, Math.min(maxAbsSkew(model, height), maxSlope))
  }
  const margin = Math.ceil((maxCorrectedSlope * (width - 1)) / 2) + 1
  const rangeFrom = margin
  const rangeTo = height - margin
  const scoreRange: DeskewScoreRange = { fromInclusive: rangeFrom, toExclusive: rangeTo }
  if (rangeTo - rangeFrom <= 0) {
    return {
      ...skipped(DESKEW_REASONS.smallRange),
      traceCount,
      inlierCount,
      rowRange,
      scoreRange,
      margin,
    }
  }

  const baselineSharpness = projectionSharpness(rowProjection, rangeFrom, rangeTo)
  if (baselineSharpness <= 0) {
    return {
      ...skipped(DESKEW_REASONS.noInk),
      traceCount,
      inlierCount,
      rowRange,
      scoreRange,
      margin,
    }
  }

  // Every fitted model is evaluated exactly once, and the outcome is kept even
  // when the model is rejected, so the report can explain the decision instead
  // of only naming the winner.
  const evaluations: {
    readonly model: SkewModel
    readonly kind: 'linear' | 'piecewise'
    readonly maxAbs: number
    readonly gain: number | null
    readonly projection: Float64Array | null
    readonly bandGains: readonly number[] | null
    readonly reason: string | null
  }[] = []
  for (const { model, kind } of fittedModels) {
    const maxAbs = maxAbsSkew(model, height)
    if (maxAbs <= minSlope) {
      evaluations.push({
        model,
        kind,
        maxAbs,
        gain: null,
        projection: null,
        bandGains: null,
        reason: DESKEW_REASONS.belowMinAngle,
      })
      continue
    }
    if (!isMonotonicRemap(model, width, height, maxSlope)) {
      evaluations.push({
        model,
        kind,
        maxAbs,
        gain: null,
        projection: null,
        bandGains: null,
        reason: DESKEW_REASONS.nonMonotonic,
      })
      continue
    }
    const projection = shearedRowProjection(ink, width, height, model, maxSlope)
    const shearedSharpness = projectionSharpness(projection, rangeFrom, rangeTo)
    const gain = shearedSharpness / baselineSharpness - 1
    const metrics = bandMetrics(rowProjection, projection, rangeFrom, rangeTo)
    const gains = metrics.map((metric) => metric.gain)
    const degradesBand = metrics.some(
      (metric) => metric.retained && metric.gain < BAND_DEGRADATION_GUARD,
    )
    evaluations.push({
      model,
      kind,
      maxAbs,
      gain,
      projection,
      bandGains: gains,
      reason: degradesBand ? DESKEW_REASONS.bandDegradation : null,
    })
  }

  // Candidates whose gain was actually measured, regardless of whether a guard
  // rejected them. The best candidate is the highest-gain one among these, so a
  // candidate rejected by the band guard can still be the best: `best` is the
  // winner of the evaluation, which is a different notion from the candidate
  // that is actually applied (`selected`).
  const scored = evaluations.filter(
    (evaluation): evaluation is (typeof evaluations)[number] & { readonly gain: number } =>
      evaluation.gain !== null,
  )
  // Candidates that passed every guard and could therefore be applied.
  const applicable = scored.filter((evaluation) => evaluation.reason === null)

  let best: (typeof scored)[number] | undefined
  for (const evaluation of scored) {
    if (!best || evaluation.gain > best.gain) {
      best = evaluation
    }
  }

  if (applicable.length === 0) {
    // No candidate can be applied. The best measured candidate (which may have
    // been rejected by a guard) is still summarized so the report shows which
    // model scored highest and why nothing was applied; a candidate without a
    // measured gain falls back to the fitted model.
    const fallback: { readonly model: SkewModel; readonly kind: 'linear' | 'piecewise' } | null =
      best
        ? { model: best.model, kind: best.kind }
        : linearModel
          ? { model: linearModel, kind: 'linear' as const }
          : piecewiseModel
            ? { model: piecewiseModel, kind: 'piecewise' as const }
            : null
    const allBelowMinAngle = evaluations.every(
      (evaluation) => evaluation.reason === DESKEW_REASONS.belowMinAngle,
    )
    return {
      ...skipped(allBelowMinAngle ? DESKEW_REASONS.belowMinAngle : DESKEW_REASONS.noCandidate),
      traceCount,
      inlierCount,
      rowRange,
      scoreRange,
      margin,
      model: fallback ? toSkewModelDiagnostics(fallback.model, height, fallback.kind) : null,
      modelKind: fallback ? fallback.kind : 'none',
      sharpnessGain: best ? best.gain : 0,
      bandGains: best?.bandGains ?? null,
      candidates: evaluations.map((evaluation) => ({
        kind: evaluation.kind,
        maxAngleDeg: (Math.atan(evaluation.maxAbs) * 180) / Math.PI,
        sharpnessGain: evaluation.gain,
        best: evaluation === best,
        selected: false,
        bandGains: evaluation.bandGains,
        reason: evaluation.reason,
      })),
    }
  }

  // The candidate that is applied is the highest-gain one that passed every
  // guard. It only changes the raster when it also clears the threshold, so
  // `selected` (applied) and `best` (highest gain) are reported separately: a
  // best candidate rejected by a guard or by the threshold is never applied.
  let winner: (typeof applicable)[number] | undefined
  for (const evaluation of applicable) {
    if (!winner || evaluation.gain > winner.gain) {
      winner = evaluation
    }
  }
  if (!winner) {
    return skipped(DESKEW_REASONS.belowMinAngle)
  }

  const passedThreshold = winner.gain >= MIN_SHARPNESS_GAIN
  // The numeric summary describes the candidate the decision was based on: the
  // applied correction when one was applied, otherwise the winner that failed
  // the threshold, so the model, gain and band gains always belong to one
  // candidate and stay consistent with the reported reason.
  const skewModel = toSkewModelDiagnostics(winner.model, height, winner.kind)
  const candidates = (applied: boolean): DeskewCandidateDiagnostics[] =>
    evaluations.map((evaluation) => ({
      kind: evaluation.kind,
      maxAngleDeg: (Math.atan(evaluation.maxAbs) * 180) / Math.PI,
      sharpnessGain: evaluation.gain,
      best: evaluation === best,
      selected: applied && evaluation === winner,
      bandGains: evaluation.bandGains,
      reason:
        applied && evaluation === winner
          ? null
          : (evaluation.reason ??
            (evaluation === winner ? DESKEW_REASONS.belowThreshold : DESKEW_REASONS.lowerGain)),
    }))

  const summary: GeometryNormalizationResult = {
    applied: false,
    angleDeg: 0,
    model: skewModel,
    sharpnessGain: winner.gain,
    threshold: MIN_SHARPNESS_GAIN,
    modelKind: winner.kind,
    traceCount,
    inlierCount,
    candidates: candidates(false),
    reason: passedThreshold ? null : DESKEW_REASONS.belowThreshold,
    metricVersion: DESKEW_METRIC_VERSION,
    rowRange,
    scoreRange,
    margin,
    windowWidth,
    outsideRasterFraction: null,
    bandGains: winner.bandGains,
  }

  if (!passedThreshold) {
    return summary
  }

  const outsideFraction = outsideRasterFraction(winner.model, width, height, maxSlope)

  applyDeskewRemap(luminance, width, height, winner.model, maxSlope)
  for (let pixel = 0; pixel < luminance.length; pixel += 1) {
    const value = Math.max(0, Math.min(255, Math.round(luminance[pixel] ?? 0)))
    const index = pixel * 4
    data[index] = value
    data[index + 1] = value
    data[index + 2] = value
  }

  const appliedSlope = Math.min(winner.maxAbs, maxSlope)
  return {
    ...summary,
    applied: true,
    angleDeg: (Math.atan(appliedSlope) * 180) / Math.PI,
    candidates: candidates(true),
    outsideRasterFraction: outsideFraction,
  }
}
