import type { Document } from '@/domain/document/Document.ts'
import type { RejectedFile } from '@/shared/types/upload.ts'

/**
 * Result of accepting a batch of uploaded files.
 *
 * The result groups the documents created from accepted files and the files
 * that were rejected, each with a stable reason. Partial success is a normal
 * outcome: a batch can contain both accepted documents and rejected files.
 * Counters are deliberately derived from the array lengths instead of being
 * stored separately, so the totals cannot drift out of sync with the data.
 */
export interface BatchUploadResult {
  /**
   * Documents created from accepted files, one per image, in the same order as
   * the input files.
   */
  readonly documents: readonly Document[]

  /** Files that could not be accepted, in the order they were encountered. */
  readonly rejected: readonly RejectedFile[]
}
