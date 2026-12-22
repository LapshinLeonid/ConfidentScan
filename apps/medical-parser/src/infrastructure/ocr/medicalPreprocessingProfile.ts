/**
 * Medical Parser raster profile for the shared preprocessing pipeline.
 *
 * The neutral `@confidentscan/image-processing` pipeline knows nothing about medical
 * documents. The Medical Parser attaches the one subject-specific raster
 * observation it needs — the dark bottom panel of the photographed medical
 * interface — through the package's generic {@link PreprocessingProfile}
 * extension point. The profile is created on the application side (inside the
 * OCR worker composition) and handed to the engine; it carries behavior, so it
 * is never serialized or sent over `postMessage`.
 *
 * The observation runs on the straightened canonical grayscale raster in the
 * decoded source pixel space, so it is expressed in the same coordinate system
 * as the OCR blocks and is independent of the engine-specific upscale. Nothing
 * else of the medical pipeline (caption anchors, ICD-10 rules, patient info)
 * reaches the shared package.
 */

import type { PreprocessingProfile, PreprocessingRasterView } from '@confidentscan/image-processing'
import type { BottomInterfaceBandDetection } from '@/domain/ocr/BottomInterfaceBand.ts'
import { detectBottomInterfaceBandInRaster } from '@/infrastructure/ocr/bottomInterfaceBand.ts'

/** Stable identifier of the Medical Parser bottom-interface-band profile. */
export const MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID = 'medical.bottom-interface-band'

/**
 * Observe the medical bottom interface panel on the canonical raster.
 *
 * Args:
 *   raster: Straightened, already grayscale raster in source pixel space.
 *
 * Returns:
 *   The fitted bottom-interface-band detection, in the source pixel space.
 */
function observeBottomInterfaceBand(raster: PreprocessingRasterView): BottomInterfaceBandDetection {
  return detectBottomInterfaceBandInRaster(raster.data, raster.width, raster.height)
}

/**
 * Create a Medical Parser raster profile.
 *
 * A fresh profile is created by the worker composition and handed to the OCR
 * engine it builds, so the medical observation is attached only where the
 * application explicitly configures it. The neutral pipeline keeps running
 * without any observation when no profile is provided.
 *
 * Returns:
 *   The Medical Parser bottom-interface-band profile.
 */
export function createMedicalPreprocessingProfile(): PreprocessingProfile<BottomInterfaceBandDetection> {
  return {
    id: MEDICAL_BOTTOM_INTERFACE_BAND_PROFILE_ID,
    observe: observeBottomInterfaceBand,
  }
}

/**
 * Shared Medical Parser raster profile.
 *
 * The profile is stateless, so a single instance can be reused wherever the
 * application needs the medical observation without creating a new object per
 * engine.
 */
export const MEDICAL_PREPROCESSING_PROFILE: PreprocessingProfile<BottomInterfaceBandDetection> =
  createMedicalPreprocessingProfile()

/**
 * Check whether a profile observation is a bottom-interface-band detection.
 *
 * The neutral {@link PreprocessedImage.observation} is typed as an opaque
 * value, so the diagnostic mapper narrows it back to the medical observation
 * instead of asserting the shape. A missing or foreign observation is rejected
 * rather than reported as if a band had been fitted.
 *
 * Args:
 *   value: Observation value read from a preprocessing result.
 *
 * Returns:
 *   `true` when `value` is a well-formed bottom-interface-band detection.
 */
export function isBottomInterfaceBandDetection(
  value: unknown,
): value is BottomInterfaceBandDetection {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly status?: unknown
    readonly band?: unknown
    readonly reason?: unknown
  }

  if (
    candidate.status !== 'detected' &&
    candidate.status !== 'not-detected' &&
    candidate.status !== 'unavailable'
  ) {
    return false
  }

  if (candidate.band !== null && typeof candidate.band !== 'object') {
    return false
  }

  return candidate.reason === null || typeof candidate.reason === 'string'
}
