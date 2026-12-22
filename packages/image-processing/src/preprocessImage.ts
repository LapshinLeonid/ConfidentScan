/**
 * Image preprocessing performed before OCR.
 *
 * Tesseract.js recognizes the raw bytes it is given, so a small or low-contrast
 * scan is recognized noticeably worse than the same document rendered at a
 * higher resolution with a clean black-on-white palette. This module turns an
 * encoded image into an OCR-friendly raster: it upscales images whose smaller
 * side is below the reference resolution, converts the pixels to grayscale,
 * optionally applies a light median filter and binarizes the result (Otsu or
 * adaptive). The transformation runs through an `OffscreenCanvas` and falls
 * back to a regular `<canvas>` when the offscreen one is unavailable.
 *
 * The preprocessing is deliberately best-effort: whenever the canvas API is
 * missing, the image cannot be decoded or the raster cannot be re-encoded, the
 * original blob is returned unchanged. Recognition therefore never fails
 * because of preprocessing; it simply runs on the original image.
 *
 * The decode ignores the EXIF orientation (`imageOrientation: 'none'`) so that
 * the raster stays in the raw pixel space of the file, which is the space the
 * rest of the pipeline uses for `ImageSource.width`/`ImageSource.height` and
 * therefore the space the block coordinates are expressed in. Transparent
 * pixels are flattened onto a white background, so a PNG with a transparent
 * background becomes a clean black-on-white page instead of turning black.
 *
 * Because upscaling changes the raster, the recognized block coordinates are
 * expressed in the coordinate system of the upscaled image. The scale factor is
 * reported back to the caller so that the coordinates can be mapped to the
 * original image again (see `tesseractPageMapping`).
 *
 * The geometry normalization is estimated and applied in the pixel space of the
 * decoded source raster, before the engine-specific upscale. The image is drawn
 * at its source dimensions, converted to grayscale, optionally median-filtered
 * and deskewed there (see {@link normalizeImageGeometry}); only then is the
 * canonically straightened raster scaled to the final size. This makes the
 * deskew decision independent of the upscale factor — the same decoded image
 * with the same geometry options yields the same correction for Paddle
 * (`scale` = 1) and Tesseract (`scale` = 2) — and avoids resampling a binary
 * image: binarization, when requested, runs after the geometry stage and after
 * the upscale. A slanted or slightly curved page is deskewed so that the text
 * lines become horizontal through a vertical remap, so the recognized lines
 * line up with the rows of the raster. Like the rest of the preprocessing the
 * geometry step is best-effort: when no reliable skew can be estimated the
 * geometry is left untouched.
 *
 * This module owns only the composition of the preprocessing stages: resolving
 * the options and the upscale factor, decoding, the grayscale/geometry stage,
 * the optional profile observation, the upscale, the binarization and the
 * result/fallback handling. The geometry orchestration lives in
 * `normalizeImageGeometry.ts`, the raster remap in `deskewRemap.ts` and the
 * diagnostic representation in `preprocessingDiagnosticsBuilder.ts`.
 */

import type { RasterDimensions } from './preprocessingDiagnostics.ts'

import {
  applyAdaptiveThreshold,
  applyMedianFilter,
  applyThreshold,
  computeOtsuThreshold,
  toGrayscale,
} from './pixelOperations.ts'

import { createRasterTarget, decodeSource, type RasterTarget } from './rasterAdapter.ts'

import {
  DESKEW_METRIC_VERSION,
  MIN_SHARPNESS_GAIN,
  normalizeImageGeometry,
  type GeometryNormalizationResult,
} from './normalizeImageGeometry.ts'

/** Binarization strategy applied after grayscale conversion. */
export type BinarizationMode = 'otsu' | 'adaptive' | 'none'

/**
 * Read-only view of the canonical grayscale raster handed to a profile.
 *
 * The buffer holds the straightened raster in the decoded source pixel space,
 * already converted to grayscale and before binarization and the
 * engine-specific upscale. A profile must treat it as read-only evidence: it is
 * the same buffer the rest of the pipeline continues to transform.
 */
export interface PreprocessingRasterView {
  /** RGBA pixels of the canonical grayscale raster. */
  readonly data: Uint8ClampedArray

  /** Raster width in pixels. */
  readonly width: number

  /** Raster height in pixels. */
  readonly height: number
}

/**
 * Consumer-provided extension of the neutral preprocessing pipeline.
 *
 * The neutral pipeline knows nothing about what a consumer wants to observe on
 * the raster. A consumer that needs an extra observation (for example the
 * Medical Parser worker composition, which detects the dark bottom panel of the
 * photographed medical interface) creates a profile and hands it to
 * {@link preprocessImageForOCR}. The {@link PreprocessingProfile.observe} method
 * then runs on the canonical raster, so the observation is expressed in the
 * decoded source pixel space and is independent of the engine-specific upscale.
 *
 * A profile carries behavior (a function), so it is created on the consumer
 * side and is never serialized or sent over `postMessage`. Only the neutral,
 * serializable {@link ImagePreprocessOptions} cross that boundary. When no
 * profile is provided the pipeline runs in its neutral mode and produces no
 * observation at all.
 *
 * Type parameter:
 *   TObservation: Serializable value the profile derives from the raster.
 */
export interface PreprocessingProfile<TObservation> {
  /** Stable identifier of the profile, for diagnostics and logging. */
  readonly id: string

  /**
   * Observe the canonical raster and return the profile-defined value.
   *
   * Args:
   *   raster: Straightened, already grayscale raster in source pixel space.
   *
   * Returns:
   *   The profile-defined observation of the raster.
   */
  observe(raster: PreprocessingRasterView): TObservation
}

/** Options that tune {@link preprocessImageForOCR}. */
export interface ImagePreprocessOptions {
  /**
   * Whether preprocessing runs at all.
   *
   * Defaults to `true`. When disabled the original blob is returned unchanged;
   * pass `{ enabled: false }` to recognize the raw bytes as-is.
   */
  readonly enabled?: boolean

  /**
   * Reference resolution, in pixels, that the smaller side of the image is
   * upscaled to. A common target is roughly 300 DPI for a full page.
   *
   * Defaults to `1000`. Images that already meet the target are not resized.
   *
   * Ignored when {@link ImagePreprocessOptions.scale} is set.
   */
  readonly targetMinDimension?: number

  /**
   * Upper bound of the upscale factor, so a tiny thumbnail is not blown up to
   * an unreasonable size.
   *
   * Defaults to `3`.
   *
   * Ignored when {@link ImagePreprocessOptions.scale} is set.
   */
  readonly maxScale?: number

  /**
   * Fixed upscale factor applied to both image dimensions.
   *
   * When set to a finite value greater than zero it overrides the
   * reference-resolution based scaling and every image is enlarged by exactly
   * this factor (a value below `1` is clamped to `1`, so only upscaling is
   * performed). When omitted, the factor is derived from
   * {@link ImagePreprocessOptions.targetMinDimension} and capped by
   * {@link ImagePreprocessOptions.maxScale}.
   *
   * Defaults to `undefined`.
   */
  readonly scale?: number

  /**
   * Binarization strategy. `otsu` picks a global threshold, `adaptive` uses a
   * local mean, and `none` keeps the grayscale image without thresholding.
   *
   * Defaults to `otsu`.
   */
  readonly binarization?: BinarizationMode

  /**
   * Whether a light 3x3 median filter is applied before binarization.
   *
   * When the geometry step is enabled the filter runs on the decoded source
   * raster, before the engine-specific upscale, so its 3x3 window is measured
   * in source pixels and covers a smaller fraction of the final raster once the
   * image is upscaled. With the geometry step disabled it keeps running on the
   * final raster, exactly as before.
   *
   * Defaults to `false`, because the filter can erase very thin strokes.
   */
  readonly medianFilter?: boolean

  /**
   * Side length of the local window used by the adaptive binarization, in
   * pixels. Ignored by the other binarization modes.
   *
   * Defaults to `25`.
   */
  readonly adaptiveWindowSize?: number

  /**
   * Constant subtracted from the local mean by the adaptive binarization.
   * Ignored by the other binarization modes.
   *
   * Defaults to `10`.
   */
  readonly adaptiveConstant?: number

  /**
   * Whether the geometry of the page is normalized before binarization.
   *
   * When enabled, text lines that are slanted because of a rotated or curved
   * page are straightened by a vertical remap. The correction is estimated from
   * the image itself and is skipped when no reliable skew is found, so an
   * already-straight page is left untouched.
   *
   * Defaults to `true`.
   */
  readonly deskew?: boolean

  /**
   * Width, in pixels, of the vertical windows used to trace the text lines
   * during the geometry normalization.
   *
   * Smaller windows follow a curved page more closely but are noisier; larger
   * windows are steadier but smooth out local curvature.
   *
   * When the geometry step is enabled the window width is measured in the
   * pixels of the decoded source raster, not of the engine-specific upscaled
   * raster, so the same window covers the same part of the page regardless of
   * the upscale factor.
   *
   * Defaults to `100`.
   */
  readonly deskewWindowWidth?: number

  /**
   * Largest skew angle, in degrees, that the geometry normalization corrects.
   *
   * The estimated correction is clamped to this angle so a misestimated skew
   * cannot rotate the page by an unreasonable amount.
   *
   * Defaults to `15`.
   */
  readonly deskewMaxAngleDeg?: number

  /**
   * Smallest skew angle, in degrees, that triggers the geometry normalization.
   *
   * A page whose estimated skew stays below this angle is treated as straight
   * and returned untouched, which avoids resampling a clean scan.
   *
   * Defaults to `0.2`.
   */
  readonly deskewMinAngleDeg?: number
}

/**
 * Result of {@link preprocessImageForOCR}.
 *
 * `blob` is the value that should be handed to the OCR engine. `scale` is the
 * factor between the returned raster and the original image (`1` when no
 * upscaling happened), so the caller can map the recognized coordinates back
 * to the original image.
 */
export interface PreprocessedImage<TObservation = unknown> {
  /** Image to feed to the OCR engine. */
  readonly blob: Blob

  /** Ratio between the returned raster and the original image, always `>= 1`. */
  readonly scale: number

  /** Whether any transformation was applied to the original image. */
  readonly preprocessed: boolean

  /**
   * Human-readable list of the steps that actually ran, in execution order.
   *
   * Built while the raster is transformed, so it cannot drift from what ran;
   * absent only when a caller injected a partial result and the diagnostic
   * builder has to reconstruct the steps from the options.
   */
  readonly steps?: readonly string[]

  /**
   * Dimensions of the decoded input raster, when the image was decoded.
   *
   * Together with {@link PreprocessedImage.analysisRaster} and
   * {@link PreprocessedImage.outputRaster} it lets a report prove that both
   * engines analyzed the same source geometry even when their output rasters
   * differ.
   */
  readonly sourceRaster?: RasterDimensions

  /**
   * Dimensions of the raster the shared geometry stage ran on, when it ran.
   *
   * The geometry is estimated and applied in the decoded source pixel space, so
   * this equals {@link PreprocessedImage.sourceRaster} whenever the deskew step
   * ran; with deskew disabled the stage still runs (grayscale and the optional
   * median filter) but on the final raster, so this equals
   * {@link PreprocessedImage.outputRaster} instead.
   */
  readonly analysisRaster?: RasterDimensions

  /** Dimensions of the final raster handed to the OCR engine. */
  readonly outputRaster?: RasterDimensions

  /**
   * Geometry normalization that ran on the raster, when preprocessing
   * succeeded. Absent when the original image was returned untouched.
   */
  readonly deskew?: GeometryNormalizationResult

  /**
   * Observation the consumer-provided profile derived from the canonical
   * raster, when one was configured and the geometry stage ran.
   *
   * Produced by {@link PreprocessingProfile.observe} on the straightened
   * canonical raster in the decoded source pixel space, so it is expressed in
   * the same coordinate system as the OCR blocks and is independent of the
   * engine-specific upscale. Absent in the neutral mode (no profile) and on the
   * path that skips the geometry stage.
   *
   * Type parameter:
   *   TObservation: Profile-defined, serializable observation value.
   */
  readonly observation?: TObservation
}

/** Default values of the preprocessing options. */
export const DEFAULT_IMAGE_PREPROCESS_OPTIONS = {
  enabled: true,
  targetMinDimension: 1000,
  maxScale: 3,
  binarization: 'otsu',
  medianFilter: false,
  adaptiveWindowSize: 25,
  adaptiveConstant: 10,
  deskew: true,
  deskewWindowWidth: 100,
  deskewMaxAngleDeg: 15,
  deskewMinAngleDeg: 0.2,
} as const satisfies Omit<Required<ImagePreprocessOptions>, 'scale'>

/** Options with every field resolved to a concrete value. */
interface ResolvedOptions {
  readonly enabled: boolean
  readonly targetMinDimension: number
  readonly maxScale: number
  readonly scale: number | undefined
  readonly binarization: BinarizationMode
  readonly medianFilter: boolean
  readonly adaptiveWindowSize: number
  readonly adaptiveConstant: number
  readonly deskew: boolean
  readonly deskewWindowWidth: number
  readonly deskewMaxAngleDeg: number
  readonly deskewMinAngleDeg: number
}

/**
 * Merge the user-provided options with the defaults.
 *
 * Args:
 *   options: Optional preprocessing overrides.
 *
 * Returns:
 *   Options with every field resolved to a concrete value.
 */
function resolveOptions(options: ImagePreprocessOptions): ResolvedOptions {
  return {
    enabled: options.enabled ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.enabled,
    targetMinDimension:
      options.targetMinDimension ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.targetMinDimension,
    maxScale: options.maxScale ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.maxScale,
    scale: options.scale,
    binarization: options.binarization ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.binarization,
    medianFilter: options.medianFilter ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.medianFilter,
    adaptiveWindowSize:
      options.adaptiveWindowSize ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.adaptiveWindowSize,
    adaptiveConstant: options.adaptiveConstant ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.adaptiveConstant,
    deskew: options.deskew ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.deskew,
    deskewWindowWidth:
      options.deskewWindowWidth ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.deskewWindowWidth,
    deskewMaxAngleDeg:
      options.deskewMaxAngleDeg ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.deskewMaxAngleDeg,
    deskewMinAngleDeg:
      options.deskewMinAngleDeg ?? DEFAULT_IMAGE_PREPROCESS_OPTIONS.deskewMinAngleDeg,
  }
}

/**
 * Compute the upscale factor for the given image.
 *
 * A fixed {@link ResolvedOptions.scale} wins over the reference-resolution
 * based scaling: when it is a finite value greater than zero every image is
 * enlarged by exactly that factor. Otherwise only upscaling is performed — an
 * image whose smaller side already meets the target keeps a factor of `1` —
 * and the factor is capped by `maxScale` so that a tiny thumbnail is not
 * enlarged without bound.
 *
 * Args:
 *   minDimension: Smaller side of the source image in pixels.
 *   options: Resolved preprocessing options.
 *
 * Returns:
 *   A factor `>= 1` to apply to both image dimensions.
 */
function resolveScale(minDimension: number, options: ResolvedOptions): number {
  const fixedScale = options.scale
  if (fixedScale !== undefined && Number.isFinite(fixedScale) && fixedScale > 0) {
    return Math.max(1, fixedScale)
  }

  const cap = Math.max(1, options.maxScale)

  if (!Number.isFinite(minDimension) || minDimension <= 0) {
    return 1
  }
  if (!Number.isFinite(options.targetMinDimension) || options.targetMinDimension <= minDimension) {
    return 1
  }

  return Math.min(options.targetMinDimension / minDimension, cap)
}

/**
 * Convert an RGBA buffer to grayscale, optionally median-filter it and normalize
 * its geometry, in place.
 *
 * This is the geometry stage of the preprocessing. It runs on the decoded
 * source raster, before the engine-specific upscale, so the deskew estimation
 * and the median filter are expressed in source pixels. Binarization is
 * intentionally not part of this stage: it runs separately, after the geometry
 * and after the upscale, so a binary raster is never resampled again.
 *
 * Args:
 *   data: RGBA pixel buffer to transform.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   options: Resolved preprocessing options.
 *
 * Returns:
 *   The geometry normalization result; `applied` is `false` when the deskew
 *   step is disabled or when the page was already straight.
 */
function applyGrayscaleAndGeometry(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options: ResolvedOptions,
): GeometryNormalizationResult {
  toGrayscale(data)

  if (options.medianFilter) {
    applyMedianFilter(data, width, height)
  }

  if (!options.deskew) {
    return {
      applied: false,
      angleDeg: 0,
      model: null,
      sharpnessGain: 0,
      threshold: MIN_SHARPNESS_GAIN,
      modelKind: 'none',
      reason: 'deskew step disabled',
      metricVersion: DESKEW_METRIC_VERSION,
    }
  }

  return normalizeImageGeometry(data, width, height, {
    windowWidth: options.deskewWindowWidth,
    maxAngleDeg: options.deskewMaxAngleDeg,
    minAngleDeg: options.deskewMinAngleDeg,
  })
}

/**
 * Binarize an RGBA buffer in place.
 *
 * This is the final stage of the preprocessing. It runs after the geometry
 * stage and after the engine-specific upscale, so the threshold is computed on
 * the final raster and a binary image is never upscaled with a second
 * interpolation. The buffer is assumed to be grayscale.
 *
 * Args:
 *   data: RGBA pixel buffer to threshold.
 *   width: Image width in pixels.
 *   height: Image height in pixels.
 *   options: Resolved preprocessing options.
 */
function applyBinarization(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  options: ResolvedOptions,
): void {
  if (options.binarization === 'otsu') {
    applyThreshold(data, computeOtsuThreshold(data))
  } else if (options.binarization === 'adaptive') {
    applyAdaptiveThreshold(
      data,
      width,
      height,
      options.adaptiveWindowSize,
      options.adaptiveConstant,
    )
  }
}

/**
 * Binarize the final raster, write it back to its canvas and encode it.
 *
 * This is the shared tail of every preprocessing path: the geometry stage
 * (and, when it runs, the upscale) has already produced the raster whose pixels
 * are held by `imageData`, so only the final binarization and the PNG encoding
 * remain. Keeping the tail in one place stops the `scale === 1` and `scale > 1`
 * paths from drifting apart.
 *
 * Args:
 *   target: Canvas holding the final raster.
 *   imageData: Pixels of the final raster, binarized in place.
 *   width: Raster width in pixels.
 *   height: Raster height in pixels.
 *   options: Resolved preprocessing options.
 *
 * Returns:
 *   The encoded PNG blob.
 */
async function finalizeRaster(
  target: RasterTarget,
  imageData: ImageData,
  width: number,
  height: number,
  options: ResolvedOptions,
): Promise<Blob> {
  applyBinarization(imageData.data, width, height, options)
  target.context.putImageData(imageData, 0, 0)
  return target.toBlob()
}

/** Build the result that hands the original blob back untouched. */
function originalResult<TObservation>(blob: Blob): PreprocessedImage<TObservation> {
  return { blob, scale: 1, preprocessed: false }
}

/**
 * Describe the preprocessing steps that actually ran, in execution order.
 *
 * The list is built while the raster is transformed, from the resolved options
 * and the concrete geometry outcome, so it can never disagree with what the
 * raster went through. With the geometry step enabled the deskew runs in the
 * decoded source pixel space, before the engine-specific upscale; without it
 * the raster is drawn once at the final size, so the upscale precedes the
 * grayscale conversion.
 *
 * Args:
 *   options: Resolved preprocessing options.
 *   scale: Factor between the output raster and the source raster.
 *   deskew: Geometry outcome of the run, when the geometry stage ran.
 *   geometryEnabled: Whether the geometry stage ran at all.
 *
 * Returns:
 *   The applied steps, in order.
 */
function describePreprocessingSteps(
  options: ResolvedOptions,
  scale: number,
  deskew: GeometryNormalizationResult | undefined,
  geometryEnabled: boolean,
): string[] {
  const steps: string[] = []
  if (geometryEnabled) {
    steps.push('grayscale')
    if (options.medianFilter) {
      steps.push('median filter')
    }
    if (deskew?.applied) {
      steps.push(`deskew ${deskew.angleDeg.toFixed(2)}°`)
    }
    if (scale !== 1) {
      steps.push(`upscale x${scale}`)
    }
  } else {
    if (scale !== 1) {
      steps.push(`upscale x${scale}`)
    }
    steps.push('grayscale')
    if (options.medianFilter) {
      steps.push('median filter')
    }
  }
  if (options.binarization !== 'none') {
    steps.push(`binarization ${options.binarization}`)
  }
  return steps
}

/**
 * Preprocess an encoded image before OCR.
 *
 * The image is decoded, geometrically normalized in its source pixel space,
 * optionally upscaled to the engine-specific size, converted to grayscale and
 * binarized, and re-encoded as a PNG blob. The whole transformation is
 * best-effort: when the canvas API is unavailable, the image cannot be decoded
 * or the raster cannot be re-encoded, the original blob is returned unchanged
 * so recognition can still proceed.
 *
 * The order of the transformations is:
 *
 * 1. draw the decoded source at its own dimensions on the canonical raster;
 * 2. grayscale, optional median filter and geometry normalization there;
 * 3. when the raster must be enlarged, draw the canonical raster into the
 *    engine-sized raster (reusing the same raster when `scale` is `1`);
 * 4. binarize the final raster, when a binarization is requested;
 * 5. encode the final raster as a PNG.
 *
 * Args:
 *   blob: Original encoded image bytes.
 *   options: Optional preprocessing overrides.
 *   profile: Optional consumer-provided raster profile. When provided its
 *     `observe` method runs on the canonical raster of the geometry stage and
 *     its result is reported as {@link PreprocessedImage.observation}. When
 *     omitted the pipeline runs in its neutral mode and produces no
 *     observation.
 *
 * Returns:
 *   A promise resolving to the image to recognize and the upscale factor that
 *   maps its coordinates back to the original image.
 */
export async function preprocessImageForOCR<TObservation = undefined>(
  blob: Blob,
  options: ImagePreprocessOptions = {},
  profile?: PreprocessingProfile<TObservation>,
): Promise<PreprocessedImage<TObservation>> {
  const resolved = resolveOptions(options)
  if (!resolved.enabled) {
    return originalResult(blob)
  }

  const source = await decodeSource(blob)
  if (!source) {
    return originalResult(blob)
  }

  try {
    const scale = resolveScale(Math.min(source.width, source.height), resolved)
    const finalWidth = Math.max(1, Math.round(source.width * scale))
    const finalHeight = Math.max(1, Math.round(source.height * scale))

    if (!resolved.deskew) {
      // No geometry stage runs, so the raster is rendered once at the final
      // size and processed there, without an intermediate canonical raster.
      const target = createRasterTarget(finalWidth, finalHeight)
      if (!target) {
        return originalResult(blob)
      }

      target.context.drawImage(source.image, 0, 0, finalWidth, finalHeight)

      let imageData: ImageData
      try {
        imageData = target.context.getImageData(0, 0, finalWidth, finalHeight)
      } catch {
        // A tainted or oversized canvas cannot be read back; keep the original.
        return originalResult(blob)
      }

      const geometry = applyGrayscaleAndGeometry(imageData.data, finalWidth, finalHeight, resolved)
      const output = await finalizeRaster(target, imageData, finalWidth, finalHeight, resolved)
      return {
        blob: output,
        scale,
        preprocessed: true,
        steps: describePreprocessingSteps(resolved, scale, geometry, false),
        sourceRaster: { width: source.width, height: source.height },
        analysisRaster: { width: finalWidth, height: finalHeight },
        outputRaster: { width: finalWidth, height: finalHeight },
        deskew: geometry,
      }
    }

    // Canonical raster in the decoded source pixel space: the geometry is
    // always estimated and applied at the source resolution, so the deskew
    // decision is independent of the engine-specific upscale.
    const canonical = createRasterTarget(source.width, source.height)
    if (!canonical) {
      return originalResult(blob)
    }

    canonical.context.drawImage(source.image, 0, 0, source.width, source.height)

    let canonicalData: ImageData
    try {
      canonicalData = canonical.context.getImageData(0, 0, source.width, source.height)
    } catch {
      return originalResult(blob)
    }

    const geometry = applyGrayscaleAndGeometry(
      canonicalData.data,
      source.width,
      source.height,
      resolved,
    )

    // The profile observes the straightened canonical raster before any
    // binarization or upscale, so its result matches the OCR block coordinates
    // and is produced identically for every engine scale. In the neutral mode
    // (no profile) no observation is produced.
    const observation = profile?.observe({
      data: canonicalData.data,
      width: source.width,
      height: source.height,
    })

    if (scale === 1) {
      // The canonical raster already has the final size; binarize it in place
      // and reuse the same canvas instead of allocating a second one.
      const output = await finalizeRaster(
        canonical,
        canonicalData,
        source.width,
        source.height,
        resolved,
      )
      return {
        blob: output,
        scale,
        preprocessed: true,
        steps: describePreprocessingSteps(resolved, scale, geometry, true),
        sourceRaster: { width: source.width, height: source.height },
        analysisRaster: { width: source.width, height: source.height },
        outputRaster: { width: source.width, height: source.height },
        deskew: geometry,
        observation,
      }
    }

    canonical.context.putImageData(canonicalData, 0, 0)

    const target = createRasterTarget(finalWidth, finalHeight)
    if (!target) {
      return originalResult(blob)
    }

    // Draw the already deskewed canonical raster at the engine-specific size
    // instead of serializing it to a PNG and decoding it again.
    target.context.drawImage(canonical.drawable, 0, 0, finalWidth, finalHeight)

    let imageData: ImageData
    try {
      imageData = target.context.getImageData(0, 0, finalWidth, finalHeight)
    } catch {
      return originalResult(blob)
    }

    const output = await finalizeRaster(target, imageData, finalWidth, finalHeight, resolved)
    return {
      blob: output,
      scale,
      preprocessed: true,
      steps: describePreprocessingSteps(resolved, scale, geometry, true),
      sourceRaster: { width: source.width, height: source.height },
      analysisRaster: { width: source.width, height: source.height },
      outputRaster: { width: finalWidth, height: finalHeight },
      deskew: geometry,
      observation,
    }
  } catch {
    // Any unexpected canvas or encoding failure degrades to the original image
    // instead of breaking recognition.
    return originalResult(blob)
  } finally {
    source.close?.()
  }
}
