import type { OCRTask } from '@confidentscan/ocr-core'

import type { ProcessingStatus } from '@/domain/document/ProcessingStatus.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { ExtractionResult } from '@/domain/extraction/ExtractionResult.ts'
import type { ExtractionSnapshot } from '@/domain/extraction/ExtractionSnapshot.ts'
import type { MedicalOCRDocument } from '@/domain/ocr/OCRDocument.ts'

/**
 * A single uploaded image together with its processing state.
 *
 * One uploaded image produces exactly one {@link Document}. At the initial
 * stage a document is always in the `uploaded` status; the OCR and extraction
 * fields are populated by later stages of the pipeline.
 *
 * The document is the medical application's view of a neutral
 * {@link OCRTask}: it inherits the identifier, the original image and the OCR
 * result (or its failure) from the OCR core and adds the application-only
 * fields, namely the lifecycle {@link Document.status}, the structural
 * sections, the extracted fields and the later-stage failure reason. The OCR
 * orchestration therefore works on the neutral {@link OCRTask} and never has to
 * know about sections or extracted fields; the application adapts its document
 * onto the neutral task on its side.
 */
export interface Document extends OCRTask {
  /** Current status of the document in the processing pipeline. */
  readonly status: ProcessingStatus

  /** OCR output produced in a later stage. */
  readonly ocrDocument?: MedicalOCRDocument

  /**
   * Reason a later processing stage failed, with a human-readable message.
   *
   * Set together with the `failed` status when a stage after OCR (for example
   * the structural analysis) could not process the document, so the batch can
   * continue with the remaining documents and the interface can still explain
   * the reason. Absent for documents that have not failed at such a stage.
   */
  readonly processingError?: string

  /**
   * Structured extraction result produced in a later stage.
   *
   * Absent until the document has been processed; a document whose run failed
   * after it started carries a typed upstream-failure result, while a document
   * that has not been processed at all carries none. Within a finished run the
   * document and its processing-job result reference the very same value.
   */
  readonly extractionResult?: ExtractionResult

  /**
   * Detail snapshot of the extraction that produced {@link extractionResult}.
   *
   * Produced by the same extraction run and stored next to the result, so a
   * diagnostic report can describe how each value was obtained without running
   * the extractors a second time. Absent until the document has been processed
   * and absent for a document whose run stopped before the extraction could
   * run.
   */
  readonly extractionSnapshot?: ExtractionSnapshot

  /** Structural sections found in the document in a later stage. */
  readonly sections?: readonly DocumentSection[]
}
