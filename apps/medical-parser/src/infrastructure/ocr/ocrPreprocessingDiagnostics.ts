/**
 * Medical Parser preprocessing diagnostics for the OCR engines.
 *
 * Preprocessing can silently degrade to "return the original image" whenever a
 * canvas API or a decoder is unavailable, so the recognized text alone cannot
 * tell whether a step such as deskew actually ran. The neutral description of
 * the shared preprocessing stage is produced by `@confidentscan/image-processing`, so
 * both the Tesseract and the PaddleOCR engine describe their preprocessing with
 * exactly the same rules and neither engine depends on the other. This module
 * only adds the Medical Parser observation (the bottom interface panel) on top
 * of that neutral description.
 */

import type { BottomInterfaceBandDetection } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { MedicalPreprocessingDiagnostics } from '@/domain/ocr/OCRPreprocessing.ts'
import {
  buildOCRPreprocessingDiagnostics,
  type ImagePreprocessOptions,
  type PreprocessedImage,
  type PreprocessingProfile,
} from '@confidentscan/image-processing'
import { isBottomInterfaceBandDetection } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'

/**
 * Describe the preprocessing stage for the diagnostic report.
 *
 * The neutral description is built once by the shared package and reused both
 * by the structured diagnostics attached to the OCR result and by the image
 * snapshot of the diagnostics sink, so the two can never disagree about what
 * ran. This wrapper adds the Medical Parser observation (the bottom interface
 * panel) on top of the neutral description.
 *
 * Args:
 *   preprocessed: Result of the preprocessing stage, or `null` when the stage
 *     could not run at all.
 *   options: Preprocessing options used for the run.
 *   profile: Raster profile the engine ran with, or `undefined` in the neutral
 *     mode. Distinguishes a skipped observation (a configured profile that the
 *     geometry stage did not run) from a neutral run without any profile.
 *
 * Returns:
 *   A structured description of the applied steps and the deskew outcome.
 */
export function buildPreprocessingDiagnostics(
  preprocessed: PreprocessedImage | null,
  options: ImagePreprocessOptions,
  profile?: PreprocessingProfile<unknown>,
): MedicalPreprocessingDiagnostics {
  const diagnostics = buildOCRPreprocessingDiagnostics(preprocessed, options)

  // The medical observation is produced only when a profile is configured and
  // the geometry stage ran. A foreign or missing observation is reported as
  // unavailable instead of being mistaken for a fitted band. A result that did
  // not run preprocessing never carries a usable observation.
  const observation = diagnostics.applied ? preprocessed?.observation : undefined
  const bottomInterfaceBand: BottomInterfaceBandDetection = isBottomInterfaceBandDetection(
    observation,
  )
    ? observation
    : {
        status: 'unavailable',
        band: null,
        reason: diagnostics.applied
          ? profile
            ? 'deskew branch not executed'
            : 'no raster profile configured for this engine'
          : options.enabled === false
            ? 'preprocessing disabled'
            : 'preprocessing unavailable; original image used',
      }

  return {
    ...diagnostics,
    bottomInterfaceBand,
  }
}
