/**
 * Application preprocessing diagnostics contracts.
 *
 * The neutral contracts describe the raster preprocessing an OCR engine applied
 * to a document and are owned by the shared `@confidentscan/image-processing` package.
 * This module extends the neutral description with the subject-specific
 * observation the Medical Parser attaches through the package profile
 * extension point. Neutral contracts are imported from the package directly;
 * this module no longer re-exports them.
 */

import type { BottomInterfaceBandDetection } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { OCRPreprocessingDiagnostics } from '@confidentscan/image-processing'

/**
 * Preprocessing diagnostics of a Medical Parser document.
 *
 * Extends the neutral {@link OCRPreprocessingDiagnostics} with the observation
 * the Medical Parser raster profile produces. The neutral package does not know
 * about this field, so the subject-specific contract stays in the application.
 */
export interface MedicalPreprocessingDiagnostics extends OCRPreprocessingDiagnostics {
  /**
   * Raster evidence of a dark interface panel along the bottom of the image.
   *
   * Present when preprocessing ran; the status tells a fitted band apart from
   * the ordinary absence of a panel and from a detection that could not run.
   * Absent for a document produced without the Medical Parser profile.
   */
  readonly bottomInterfaceBand?: BottomInterfaceBandDetection | null
}
