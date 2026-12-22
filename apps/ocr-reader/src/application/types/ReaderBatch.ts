import type { ImageValidationErrorCode } from '@confidentscan/image-processing'
import type { OCRTask } from '@confidentscan/ocr-core'

/**
 * Stable reason why a reader file was rejected.
 *
 * The neutral validation codes are reused unchanged; the reader adds the
 * reasons that come from its own batch policy (the accumulated batch limit and
 * duplicate detection) and from a file that could no longer be read while it
 * was being snapshotted. The codes are language-independent: the UI layer
 * adapts them to localized text.
 */
export type ReaderFileErrorCode =
  ImageValidationErrorCode | 'duplicate_file' | 'batch_limit_exceeded' | 'unreadable_file'

/**
 * An image accepted into the reader batch.
 *
 * The entry keeps the original file metadata (`name`, `size`, `lastModified`)
 * so the batch can detect duplicates across repeated selections, the intrinsic
 * image metadata, the in-memory snapshot of the original bytes, and a neutral
 * {@link OCRTask} ready for the recognition stage. The task reuses the same
 * identifier and the same blob, so there is exactly one source blob per
 * accepted image and no re-encoding.
 */
export interface ReaderAcceptedImage {
  /** Stable, unique identifier shared by the image and its OCR task. */
  readonly id: string

  /** Original name of the uploaded file. */
  readonly name: string

  /** Original file size in bytes. */
  readonly size: number

  /** Original file last-modified timestamp, in milliseconds. */
  readonly lastModified: number

  /** MIME type sniffed from the file content. */
  readonly mimeType: string

  /** Intrinsic width of the image in pixels. */
  readonly width: number

  /** Intrinsic height of the image in pixels. */
  readonly height: number

  /** In-memory snapshot of the original bytes; never re-encoded or resized. */
  readonly blob: Blob

  /** Neutral OCR task for this image, ready to be recognized. */
  readonly task: OCRTask
}

/** A file that could not be accepted into the reader batch. */
export interface ReaderRejectedFile {
  /** Name of the rejected file as provided by the user. */
  readonly fileName: string

  /** Machine-readable reason for the rejection. */
  readonly code: ReaderFileErrorCode
}

/**
 * Neutral result of accepting one or more selections into a reader batch.
 *
 * `accepted` holds every image in the batch (from previous selections and from
 * the current one) in input order; `rejected` holds the files that the current
 * selection could not accept. The model is deliberately free of UI, worker and
 * persistence concerns so a controller can render it directly.
 */
export interface ReaderBatchState {
  /** Accepted images, in the order they were selected. */
  readonly accepted: readonly ReaderAcceptedImage[]

  /** Files rejected during the current selection, in the order encountered. */
  readonly rejected: readonly ReaderRejectedFile[]
}
