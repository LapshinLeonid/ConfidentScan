/**
 * Diagnostic view of the image preprocessing.
 *
 * This module owns the conversion from the neutral preprocessing result into the
 * diagnostic contracts of `preprocessingDiagnostics.ts`: it normalizes one
 * deskew candidate, turns a geometry outcome into its {@link DeskewDiagnostics}
 * view and describes a whole run for a diagnostic report. It is kept apart from
 * the raster transformation so the composition in `preprocessImage.ts` stays
 * free of the diagnostic representation and so the builder can be reused by a
 * neutral consumer without pulling in the pipeline.
 *
 * A dedicated module is used instead of extending `preprocessingDiagnostics.ts`
 * because the builder depends on the geometry result and on the preprocessing
 * result, which already depend on the diagnostic types; placing the builder in
 * the types module would introduce an import cycle.
 */

import type {
  DeskewCandidateDiagnostics,
  DeskewDiagnostics,
  OCRPreprocessingDiagnostics,
} from './preprocessingDiagnostics.ts'

import {
  DESKEW_METRIC_VERSION,
  type GeometryNormalizationResult,
} from './normalizeImageGeometry.ts'

import type { ImagePreprocessOptions, PreprocessedImage } from './preprocessImage.ts'

/**
 * Normalize one deskew candidate into its diagnostic view.
 *
 * The candidate fields added after the first version are optional on a partial
 * result, so a missing `best` is reported as `false` and a missing `bandGains`
 * as `null` instead of being left undefined.
 *
 * Args:
 *   candidate: Candidate outcome of a preprocessing run.
 *
 * Returns:
 *   The candidate with every diagnostic field populated.
 */
function toDeskewCandidateDiagnostics(
  candidate: DeskewCandidateDiagnostics,
): DeskewCandidateDiagnostics {
  return {
    kind: candidate.kind,
    maxAngleDeg: candidate.maxAngleDeg,
    sharpnessGain: candidate.sharpnessGain,
    best: candidate.best ?? false,
    selected: candidate.selected,
    reason: candidate.reason,
    bandGains: candidate.bandGains ?? null,
  }
}

/**
 * Convert a geometry normalization result into its diagnostic view.
 *
 * The numeric summary is preserved for comparability and the extended detail
 * is copied through; optional fields a caller did not provide stay `null`
 * instead of being replaced with a fabricated zero.
 *
 * Args:
 *   deskew: Geometry normalization outcome of a preprocessing run.
 *
 * Returns:
 *   The {@link DeskewDiagnostics} view of the outcome.
 */
export function toDeskewDiagnostics(deskew: GeometryNormalizationResult): DeskewDiagnostics {
  return {
    applied: deskew.applied,
    angleDeg: deskew.angleDeg,
    model: deskew.model,
    sharpnessGain: deskew.sharpnessGain,
    threshold: deskew.threshold,
    modelKind: deskew.modelKind ?? deskew.model?.kind ?? 'none',
    traceCount: deskew.traceCount ?? null,
    inlierCount: deskew.inlierCount ?? null,
    reason: deskew.reason ?? null,
    metricVersion: deskew.metricVersion ?? DESKEW_METRIC_VERSION,
    rowRange: deskew.rowRange ?? null,
    scoreRange: deskew.scoreRange ?? null,
    margin: deskew.margin ?? null,
    windowWidth: deskew.windowWidth ?? null,
    outsideRasterFraction: deskew.outsideRasterFraction ?? null,
    bandGains: deskew.bandGains ?? null,
    candidates: (deskew.candidates ?? []).map(toDeskewCandidateDiagnostics),
  }
}

/**
 * Describe the neutral raster preprocessing stage for a diagnostic report.
 *
 * The description is built once and reused both by the structured diagnostics
 * attached to an OCR result and by the image snapshot of a diagnostics sink, so
 * the two can never disagree about what ran. Disabled preprocessing, a silent
 * fallback when the canvas or a decoder is unavailable, and real processing are
 * reported with distinct steps so they are never confused.
 *
 * The function is engine-agnostic and carries no subject-specific observation,
 * so a neutral consumer (for example a dedicated OCR Reader) can describe the
 * shared preprocessing without depending on the application. A consumer that
 * attaches its own observation extends the returned
 * {@link OCRPreprocessingDiagnostics} with its own field.
 *
 * Args:
 *   preprocessed: Result of the preprocessing stage, or `null` when the stage
 *     could not run at all.
 *   options: Preprocessing options used for the run.
 *
 * Returns:
 *   A structured description of the applied steps and the deskew outcome.
 */
export function buildOCRPreprocessingDiagnostics(
  preprocessed: PreprocessedImage | null,
  options: ImagePreprocessOptions,
): OCRPreprocessingDiagnostics {
  if (preprocessed === null || !preprocessed.preprocessed) {
    return {
      applied: false,
      steps:
        options.enabled === false
          ? ['preprocessing disabled']
          : ['preprocessing unavailable; original image used'],
      scale: 1,
      sourceRaster: null,
      analysisRaster: null,
      outputRaster: null,
      deskew: null,
    }
  }

  // Prefer the step list the preprocessor recorded while it transformed the
  // raster, so the description cannot drift from what ran. Only a partial
  // result that carries no list is reconstructed from the options.
  const steps = preprocessed.steps ?? reconstructPreprocessingSteps(preprocessed, options)

  return {
    applied: true,
    steps,
    scale: preprocessed.scale,
    sourceRaster: preprocessed.sourceRaster ?? null,
    analysisRaster: preprocessed.analysisRaster ?? null,
    outputRaster: preprocessed.outputRaster ?? null,
    deskew: preprocessed.deskew ? toDeskewDiagnostics(preprocessed.deskew) : null,
  }
}

/**
 * Reconstruct the applied steps of a partial result from its options.
 *
 * Used only for a result that does not carry its own step list. With the
 * geometry step enabled the deskew runs in the decoded source pixel space,
 * before the engine-specific upscale; without it the raster is drawn once at
 * the final size, so the upscale precedes the grayscale conversion.
 *
 * Args:
 *   preprocessed: Partial preprocessing result without a recorded step list.
 *   options: Preprocessing options used for the run.
 *
 * Returns:
 *   The reconstructed steps, in order.
 */
function reconstructPreprocessingSteps(
  preprocessed: PreprocessedImage,
  options: ImagePreprocessOptions,
): string[] {
  const steps: string[] = []
  if (options.deskew !== false) {
    steps.push('grayscale')
    if (options.medianFilter) {
      steps.push('median filter')
    }
    if (preprocessed.deskew?.applied) {
      steps.push(`deskew ${preprocessed.deskew.angleDeg.toFixed(2)}°`)
    }
    if (preprocessed.scale !== 1) {
      steps.push(`upscale x${preprocessed.scale}`)
    }
  } else {
    if (preprocessed.scale !== 1) {
      steps.push(`upscale x${preprocessed.scale}`)
    }
    steps.push('grayscale')
    if (options.medianFilter) {
      steps.push('median filter')
    }
  }
  if (options.binarization !== undefined && options.binarization !== 'none') {
    steps.push(`binarization ${options.binarization}`)
  }
  return steps
}
