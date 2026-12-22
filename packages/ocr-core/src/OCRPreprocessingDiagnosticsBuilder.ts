/**
 * Neutral extension point for describing the preprocessing of one recognition.
 *
 * An OCR engine records what its preprocessing stage did with the neutral
 * {@link OCRPreprocessingDiagnostics} contract of `@confidentscan/image-processing`.
 * The neutral builder below produces exactly that description. A consumer that
 * observes something subject-specific on the raster (through a
 * {@link PreprocessingProfile}) can supply its own builder to attach the extra
 * observation to the same description, without the engine or this package
 * knowing about it.
 *
 * The engine only calls the builder; it never interprets the result beyond
 * storing it on the recognized document. A caller that omits the builder gets
 * the neutral description, so a standalone engine or a future neutral OCR
 * consumer stays free of any subject-specific field.
 */

import {
  buildOCRPreprocessingDiagnostics,
  type ImagePreprocessOptions,
  type OCRPreprocessingDiagnostics,
  type PreprocessedImage,
  type PreprocessingProfile,
} from '@confidentscan/image-processing'

/**
 * Describe the preprocessing applied to one recognition.
 *
 * Args:
 *   preprocessed: Result of the preprocessing stage, or `null` when the stage
 *     could not run at all.
 *   options: Preprocessing options used for the run.
 *   profile: Raster profile the engine ran with, or `undefined` in the neutral
 *     mode.
 *
 * Returns:
 *   A structured description of the applied steps and the deskew outcome.
 */
export type OCRPreprocessingDiagnosticsBuilder = (
  preprocessed: PreprocessedImage | null,
  options: ImagePreprocessOptions,
  profile?: PreprocessingProfile<unknown>,
) => OCRPreprocessingDiagnostics

/**
 * Default builder producing the neutral preprocessing description.
 *
 * A consumer that needs a subject-specific observation on top of the neutral
 * description supplies its own builder through the engine options; the
 * observation is only added when the consumer explicitly configures it.
 */
export const defaultOCRPreprocessingDiagnosticsBuilder: OCRPreprocessingDiagnosticsBuilder = (
  preprocessed,
  options,
) => buildOCRPreprocessingDiagnostics(preprocessed, options)
