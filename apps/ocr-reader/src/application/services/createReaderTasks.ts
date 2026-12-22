import {
  normalizeMimeType,
  snapshotFile,
  validateImageFile,
  type ImageDecoder,
} from '@confidentscan/image-processing'
import type { OCRImageSource, OCRTask } from '@confidentscan/ocr-core'
import { MAX_BATCH_SIZE } from '../../shared/config/upload.ts'
import { createUniqueId } from '../../shared/utils/id.ts'
import type {
  ReaderAcceptedImage,
  ReaderBatchState,
  ReaderRejectedFile,
} from '../types/ReaderBatch.ts'

/** Options that tune how a selection is accepted into a reader batch. */
export interface CreateReaderTasksOptions {
  /** Maximum number of images accepted in the accumulated batch. */
  readonly maxBatchSize?: number

  /** Maximum accepted file size in bytes. */
  readonly maxFileSizeBytes?: number

  /** Maximum accepted number of decoded pixels. */
  readonly maxImagePixels?: number

  /** Custom decoder used instead of the browser implementation. */
  readonly decodeImage?: ImageDecoder

  /**
   * Images already accepted into the batch by previous selections.
   *
   * Passing the accepted list back in on a repeated selection appends the new
   * files after the existing ones and applies the batch limit and the duplicate
   * policy to the accumulated batch, so already occupied slots are respected.
   */
  readonly existing?: readonly ReaderAcceptedImage[]
}

/**
 * Accept an array of files into a neutral reader batch.
 *
 * Files are processed one at a time, in the order they were provided, so the
 * resulting `accepted` array preserves the selection order even when decoding
 * completes asynchronously. Sequential processing also bounds peak memory: only
 * one decoded image is alive at a time. A file that fails validation or cannot
 * be snapshotted is reported in `rejected` and does not interrupt the rest of
 * the selection; an unexpected error is mapped to `unreadable_file` instead of
 * aborting the batch.
 *
 * Each accepted file becomes a {@link ReaderAcceptedImage} with a stable,
 * unique `id`, the original file metadata, the intrinsic image dimensions, one
 * in-memory snapshot of the original bytes and a neutral {@link OCRTask} that
 * reuses the same id and blob. The bytes are never re-encoded, resized or
 * otherwise modified.
 *
 * Duplicate policy: files sharing the same `name`, `size` and `lastModified`
 * are treated as duplicates, both within one selection and against the images
 * already accepted by previous selections. Only the first occurrence is
 * accepted; the rest are reported with the `duplicate_file` code. Files with
 * the same name but a different size or modification time are distinct.
 *
 * Batch limit policy: the limit applies to the accumulated batch. When the
 * batch is already full, further files are reported with the
 * `batch_limit_exceeded` code so already accepted images are not lost and the
 * reason is explicit.
 *
 * The service creates no worker, runs no OCR, performs no network requests and
 * writes to no persistent storage. It returns only the neutral accepted and
 * rejected model for a UI controller.
 *
 * Args:
 *   files: Files selected or dropped by the user, in their original order.
 *   options: Optional batch size, limit overrides, a custom decoder and the
 *     images already accepted by previous selections.
 *
 * Returns:
 *   A {@link ReaderBatchState} with the accepted images and the files rejected
 *   during this selection.
 */
export async function createReaderTasks(
  files: readonly File[],
  options: CreateReaderTasksOptions = {},
): Promise<ReaderBatchState> {
  const maxBatchSize = options.maxBatchSize ?? MAX_BATCH_SIZE
  const accepted: ReaderAcceptedImage[] = options.existing ? [...options.existing] : []
  const rejected: ReaderRejectedFile[] = []
  const seenFileIdentities = new Set(accepted.map(identityOfAccepted))

  for (const file of files) {
    if (accepted.length >= maxBatchSize) {
      rejected.push({ fileName: file.name, code: 'batch_limit_exceeded' })
      continue
    }

    const identity = fileIdentity(file)
    if (seenFileIdentities.has(identity)) {
      rejected.push({ fileName: file.name, code: 'duplicate_file' })
      continue
    }

    try {
      const result = await validateImageFile(file, {
        maxFileSizeBytes: options.maxFileSizeBytes,
        maxImagePixels: options.maxImagePixels,
        decodeImage: options.decodeImage,
      })

      if (!result.ok) {
        rejected.push({ fileName: file.name, code: result.code })
        continue
      }

      const blob = await snapshotFile(file)
      const id = createUniqueId()
      const mimeType = normalizeMimeType(result.mimeType)
      const image: OCRImageSource = {
        id,
        name: file.name,
        blob,
        width: result.width,
        height: result.height,
        mimeType,
      }
      const task: OCRTask = { id, image }

      seenFileIdentities.add(identity)
      accepted.push({
        id,
        name: file.name,
        size: file.size,
        lastModified: file.lastModified,
        mimeType,
        width: result.width,
        height: result.height,
        blob,
        task,
      })
    } catch {
      rejected.push({ fileName: file.name, code: 'unreadable_file' })
    }
  }

  return { accepted, rejected }
}

/** Build a stable identity key from the fields that define a duplicate. */
function fileIdentity(file: File): string {
  return identityKey(file.name, file.size, file.lastModified)
}

/** Build the identity key of an image already accepted into the batch. */
function identityOfAccepted(image: ReaderAcceptedImage): string {
  return identityKey(image.name, image.size, image.lastModified)
}

function identityKey(name: string, size: number, lastModified: number): string {
  return `${name}\u0000${size}\u0000${lastModified}`
}
