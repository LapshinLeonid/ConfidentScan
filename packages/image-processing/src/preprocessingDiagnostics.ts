/**
 * Description of the image preprocessing an OCR engine applied to a document.
 *
 * Preprocessing can silently degrade to "return the original image" whenever a
 * canvas API or a decoder is unavailable, so the recognized text alone cannot
 * tell whether a step such as deskew actually ran. This model records what the
 * engine did, so a diagnostic report can show the applied steps and, for
 * deskew, the exact angle and the parameters the decision was based on.
 *
 * The payload carries only numeric and enumerated data: no pixel buffer, no
 * recognized text and no medical content.
 */

/**
 * Which skew model the deskew decision used.
 *
 * `linear` is a plain rotation, `piecewise` a curved (perspective) skew fitted
 * from several control points, and `none` a run that fitted no model at all.
 */
export type SkewModelKind = 'linear' | 'piecewise' | 'none'

/** A control point of a fitted skew model. */
export interface SkewKnotDiagnostics {
  /**
   * Row the control point applies to, in pixels of the decoded source raster
   * (the raster the deskew was estimated and applied on).
   */
  readonly y: number

  /**
   * Skew slope (`dy/dx`) at that row, expressed per source raster pixel.
   */
  readonly skew: number
}

/**
 * Diagnostic summary of the page skew used by the deskew step.
 *
 * The applied correction is piecewise linear, but it is reported as the
 * equivalent straight line `skew(y) = intercept + slope * y`: exact for a plain
 * rotation and the chord between the two page-edge values for a curved
 * (perspective) skew. The `kind` tells which model the summary describes and
 * the `knots` let a reader reconstruct the full fitted model, so a piecewise
 * correction is never reduced to its endpoints without the details being
 * recoverable.
 */
export interface SkewModelDiagnostics {
  /** Skew at row `0`, expressed as a slope (`dy/dx`). */
  readonly intercept: number

  /**
   * Change of the skew slope per row.
   *
   * For a `piecewise` model this is the average change between the two page
   * edge values, i.e. the slope of the chord between the extreme knots.
   */
  readonly slope: number

  /** Which fitted model these values summarize. */
  readonly kind: 'linear' | 'piecewise'

  /** Control points of the fitted model, ordered by ascending row. */
  readonly knots: readonly SkewKnotDiagnostics[]
}

/** Outcome of evaluating one deskew model candidate. */
export interface DeskewCandidateDiagnostics {
  /** Which candidate model was evaluated. */
  readonly kind: 'linear' | 'piecewise'

  /** Largest absolute skew angle of the candidate, in degrees. */
  readonly maxAngleDeg: number

  /**
   * Relative sharpness gain the candidate produced, or `null` when the
   * candidate was rejected before its gain was measured.
   */
  readonly sharpnessGain: number | null

  /**
   * Whether the candidate produced the best sharpness gain among the candidates
   * that were scored.
   *
   * Exactly one scored candidate is the best. It can still be rejected when its
   * gain stays below the threshold or when it would degrade an informative band,
   * so `best` alone does not mean the candidate was applied.
   *
   * Optional so a partial result can describe a candidate without it; the
   * diagnostic mapper fills a missing value with `false`.
   */
  readonly best?: boolean

  /**
   * Whether the candidate was chosen for the applied correction.
   *
   * `true` only for the single candidate whose remap actually changed the
   * raster. A best candidate rejected by a guard is not selected, so an
   * unapplied candidate is never mistaken for an applied one.
   */
  readonly selected: boolean

  /** Why the candidate was rejected, or `null` when it was applied. */
  readonly reason: string | null

  /**
   * Sharpness gain over the top, middle and bottom third of the score range
   * measured for this candidate, or `null` when the candidate was rejected
   * before its gain was measured.
   *
   * The value is measured on the simulated remap, so it is available for a
   * candidate that was rejected by the threshold or by a band guard and lets a
   * reader see whether one band would have degraded even when nothing was
   * applied.
   *
   * Optional so a partial result can describe a candidate without it; the
   * diagnostic mapper fills a missing value with `null`.
   */
  readonly bandGains?: readonly number[] | null
}

/**
 * Row range of the traced text lines a skew model was fitted from.
 *
 * This is the range of the trace coordinates, not the range the sharpness gain
 * was scored over; {@link DeskewScoreRange} carries the latter. Both are
 * expressed in pixels of the decoded source raster.
 */
export interface DeskewRowRange {
  /** First row of the range, inclusive. */
  readonly from: number

  /** Last row of the range, inclusive. */
  readonly to: number
}

/**
 * Half-open row range the sharpness gain was scored over.
 *
 * The range excludes the boundary margin the vertical remap needs to stay
 * inside the raster, so the baseline and every candidate are compared over the
 * same rows. It is expressed in pixels of the decoded source raster and is the
 * range `fromInclusive` (inclusive) to `toExclusive` (exclusive).
 */
export interface DeskewScoreRange {
  /** First row of the score range, inclusive. */
  readonly fromInclusive: number

  /** End of the score range, exclusive. */
  readonly toExclusive: number
}

/** Pixel dimensions of one raster of the preprocessing pipeline. */
export interface RasterDimensions {
  /** Raster width in pixels. */
  readonly width: number

  /** Raster height in pixels. */
  readonly height: number
}

/**
 * Outcome of the deskew step of a preprocessing run.
 *
 * `applied` tells whether the raster was actually remapped, `angleDeg` is the
 * angle that was applied (or `0` when the page was left untouched), and `model`,
 * `sharpnessGain` and `threshold` describe the decision: the fitted skew model,
 * the relative gain of the row-projection sharpness the estimated shear
 * produced, and the minimal gain a shear had to produce to be applied.
 */
export interface DeskewDiagnostics {
  /** Whether a remap was applied to the pixels. */
  readonly applied: boolean

  /** Largest absolute skew angle, in degrees, that was applied. */
  readonly angleDeg: number

  /** Fitted skew model the decision was based on, or `null` when none was fitted. */
  readonly model: SkewModelDiagnostics | null

  /**
   * Relative gain of the row-projection sharpness the shear produced.
   *
   * For a `piecewise` model the value is the gain of the full curved model; the
   * `intercept` and `slope` of {@link DeskewDiagnostics.model} only summarize
   * its extreme knots.
   *
   * The value belongs to the candidate the decision was based on: the applied
   * candidate when a remap ran, otherwise the candidate that failed the
   * threshold. The best measured candidate is reported separately through
   * {@link DeskewDiagnostics.candidates}.
   */
  readonly sharpnessGain: number

  /** Minimal relative gain a shear had to produce to be applied. */
  readonly threshold: number

  /**
   * Which skew model was selected, or `none` when no model was applied.
   *
   * Lets a reader tell a plain rotation from a curved correction without
   * reconstructing it from the knots.
   */
  readonly modelKind: SkewModelKind

  /**
   * Number of text lines (traces) the skew model was fitted from, or `null`
   * when the deskew step did not trace any line.
   */
  readonly traceCount: number | null

  /**
   * Number of traces that survived outlier rejection, or `null` when no trace
   * was traced.
   */
  readonly inlierCount: number | null

  /**
   * Outcome of every candidate model that was actually checked, in evaluation
   * order.
   *
   * Empty when no candidate was evaluated (for example a page too small to
   * analyze), so a reader can see why no model was chosen instead of only the
   * final decision.
   */
  readonly candidates: readonly DeskewCandidateDiagnostics[]

  /**
   * Why no correction was applied, or `null` when one was applied.
   *
   * Names the concrete reason (a page too small, fewer than two traces, an
   * estimated skew below the minimum angle, or a gain below the threshold), so
   * a skipped deskew is never indistinguishable from a failure to run it.
   */
  readonly reason: string | null

  /** Version of the sharpness-gain metric the reported gains were measured with. */
  readonly metricVersion: number

  /**
   * Row range of the traces the model was fitted from, or `null` when no trace
   * was traced. Expressed in decoded source raster pixels; this is the trace
   * range, not the range the gain was scored over.
   */
  readonly rowRange: DeskewRowRange | null

  /**
   * Row range the sharpness gain was scored over, or `null` when the range was
   * not reached (no model was fitted).
   *
   * Kept separate from {@link DeskewDiagnostics.rowRange} so the comparison
   * range is never confused with the trace range. Expressed in decoded source
   * raster pixels.
   */
  readonly scoreRange: DeskewScoreRange | null

  /**
   * Boundary margin removed from both ends of the score range, or `null` when
   * the range was not reached. Expressed in decoded source raster pixels.
   */
  readonly margin: number | null

  /**
   * Width of the vertical tracing windows the model was fitted with, or `null`
   * when it is unknown. Expressed in decoded source raster pixels, so it is
   * independent of the engine-specific upscale.
   */
  readonly windowWidth: number | null

  /**
   * Fraction of remap samples whose source row fell outside the raster, or
   * `null` when no remap was applied.
   *
   * A non-zero value marks the samples that a boundary-replicating remap would
   * fill with a copied edge row, so a reader can judge whether a reported gain
   * was inflated by edge replication. The value is measured on the applied
   * remap only; for a candidate that was not applied the fraction is a
   * prediction and is therefore left unknown instead of being reported as if it
   * had happened.
   */
  readonly outsideRasterFraction: number | null

  /**
   * Sharpness gain over the top, middle and bottom third of the score range for
   * the candidate the summary describes (the applied one, or the winning
   * candidate when nothing was applied), or `null` when no candidate was scored.
   *
   * Splitting the gain by band shows whether a correction improved the whole
   * page or only the band the model was fitted from. The value is reported even
   * when the candidate was rejected, so a potential band degradation is
   * visible; the per-candidate
   * {@link DeskewCandidateDiagnostics.bandGains} carry the same detail for every
   * scored candidate.
   */
  readonly bandGains: readonly number[] | null
}

/**
 * Diagnostic view of the image preprocessing applied to one document.
 *
 * `applied` is `true` when at least one step changed the raster, `steps` lists
 * the applied transformations in order (for example `upscale`, `grayscale`,
 * `deskew`), `scale` is the ratio between the recognized raster and the
 * original upload, the `*Raster` fields describe the pixel dimensions at each
 * stage, and `deskew` carries the deskew outcome when preprocessing ran (or
 * `null` when it did not run at all).
 */
export interface OCRPreprocessingDiagnostics {
  /** Whether any preprocessing step changed the raster. */
  readonly applied: boolean

  /** Human-readable list of the applied steps, in order. */
  readonly steps: readonly string[]

  /** Ratio between the recognized raster and the original upload, always `>= 1`. */
  readonly scale: number

  /**
   * Dimensions of the decoded input raster, or `null` when preprocessing did
   * not decode the image.
   */
  readonly sourceRaster: RasterDimensions | null

  /**
   * Dimensions of the raster the shared geometry stage ran on, or `null` when
   * preprocessing did not produce a raster.
   *
   * The geometry is estimated and applied in the decoded source pixel space
   * whenever the deskew step runs, so on the deskewed path this equals
   * {@link OCRPreprocessingDiagnostics.sourceRaster} for every engine and
   * differs from {@link OCRPreprocessingDiagnostics.outputRaster} whenever the
   * engine upscales. With the deskew step disabled the stage still runs
   * (grayscale and the optional median filter) but on the final raster, so this
   * equals {@link OCRPreprocessingDiagnostics.outputRaster} instead.
   */
  readonly analysisRaster: RasterDimensions | null

  /**
   * Dimensions of the final raster handed to the OCR engine, or `null` when the
   * image was not transformed.
   */
  readonly outputRaster: RasterDimensions | null

  /** Outcome of the deskew step, or `null` when preprocessing did not run. */
  readonly deskew: DeskewDiagnostics | null
}
