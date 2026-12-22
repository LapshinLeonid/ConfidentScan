import type { OCRDocument } from './OCRDocument.ts'
import type { OCRError } from './OCRError.ts'
import type { OCRImageSource } from './OCRImage.ts'

/**
 * A single neutral OCR task.
 *
 * The task is the engine-agnostic unit of work an OCR orchestrator consumes:
 * the identifier of the subject, the original image to recognize and, once the
 * recognition has run, the recognized {@link OCRDocument} or the structured
 * {@link OCRError} that prevented it. The contract deliberately carries no
 * application or medical field such as document sections or extracted fields,
 * so the same orchestration works for any caller that can adapt its own
 * document model onto this shape.
 *
 * A caller keeps the fields it needs on its own, wider document type and adapts
 * it onto the task (and back) at the application boundary; the core never has
 * to know about them.
 */
export interface OCRTask {
  /** Stable identifier of the subject being recognized. */
  readonly id: string

  /** Original image to recognize. */
  readonly image: OCRImageSource

  /**
   * Recognition result, or absent before the task has been recognized.
   *
   * A task that already carries a document is treated as recognized and is
   * never recognized again, so a batch can be re-run without duplicating work.
   */
  readonly ocrDocument?: OCRDocument

  /**
   * Reason the recognition failed, or absent when it did not fail.
   *
   * Set together with the failure of a single task so the caller can explain
   * why one image could not be recognized without stopping the rest of the
   * batch.
   */
  readonly ocrError?: OCRError
}

/**
 * Result of recognizing a single task.
 *
 * The outcome is a discriminated view of a recognized {@link OCRTask}: either
 * the recognized document or the structured error, never both. A caller that
 * only needs the outcome can consume the result without depending on the
 * mutable shape of its own document model.
 */
export type OCRTaskResult =
  | { readonly status: 'recognized'; readonly document: OCRDocument }
  | { readonly status: 'failed'; readonly error: OCRError }
