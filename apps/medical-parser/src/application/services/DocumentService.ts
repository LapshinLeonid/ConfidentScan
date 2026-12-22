import type { BatchUploadResult } from '@/application/types/BatchUploadResult.ts'
import { ImageLoadError, loadImageSource } from '@/application/services/ImageService.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { ImageDecoder } from '@/domain/image/imageValidation.ts'
import { MAX_BATCH_SIZE } from '@/shared/config/upload.ts'
import type { RejectedFile, UploadErrorCode } from '@/shared/types/upload.ts'
import { createUniqueId } from '@/shared/utils/id.ts'

/** Options that tune how a batch of files is turned into documents. */
export interface CreateDocumentsOptions {
  /** Maximum number of files accepted in a single batch. */
  readonly maxBatchSize?: number

  /** Maximum accepted file size in bytes. */
  readonly maxFileSizeBytes?: number

  /** Maximum accepted number of decoded pixels. */
  readonly maxImagePixels?: number

  /** Custom decoder used instead of the browser implementation. */
  readonly decodeImage?: ImageDecoder
}

/**
 * Turn a batch of selected files into documents.
 *
 * Files are processed one at a time, in the order they were provided, so the
 * resulting `documents` array preserves the selection (or drag-and-drop) order
 * even when decoding completes asynchronously. Sequential processing also
 * bounds the peak memory usage: only one decoded image is alive at a time.
 *
 * Each valid file becomes a {@link Document} in the `uploaded` status with a
 * unique `id`. A file that fails validation or decoding is reported in
 * `rejected` and does not interrupt the rest of the batch; an unexpected error
 * is mapped to the `unknown_error` code instead of aborting the batch. An empty
 * input yields an empty result without throwing.
 *
 * Duplicate policy: within one batch, files sharing the same `name`, `size`
 * and `lastModified` are treated as duplicates. Only the first occurrence
 * creates a document; the rest are reported with the `duplicate_file` code.
 * Files with the same name but a different size or modification time are
 * treated as distinct files, so two identically named photos from different
 * folders are both accepted. File contents are not compared, so the
 * `name + size + lastModified` triple is the sole identity key.
 *
 * Batch limit policy: when more than `maxBatchSize` files are provided, the
 * first `maxBatchSize` files are still processed and the remaining ones are
 * reported with the `batch_limit_exceeded` code, so already valid files are not
 * lost and the reason is explicit.
 *
 * The service performs no network requests, writes to no persistent storage
 * (`localStorage`/`IndexedDB`) and keeps no global state.
 *
 * Args:
 *   files: Files selected or dropped by the user, in their original order.
 *   options: Optional batch size, limit overrides and a custom decoder.
 *
 * Returns:
 *   A {@link BatchUploadResult} with the accepted documents and the rejected
 *   files with their reasons.
 */
export async function createDocuments(
  files: readonly File[],
  options: CreateDocumentsOptions = {},
): Promise<BatchUploadResult> {
  const maxBatchSize = options.maxBatchSize ?? MAX_BATCH_SIZE
  const documents: Document[] = []
  const rejected: RejectedFile[] = []
  const seenFileIdentities = new Set<string>()

  for (const [index, file] of files.entries()) {
    if (index >= maxBatchSize) {
      rejected.push(
        reject(
          file,
          'batch_limit_exceeded',
          `За один раз можно загрузить не более ${maxBatchSize} файлов.`,
        ),
      )
      continue
    }

    const identity = fileIdentity(file)
    if (seenFileIdentities.has(identity)) {
      rejected.push(reject(file, 'duplicate_file', 'Такой файл уже добавлен в пачку.'))
      continue
    }

    seenFileIdentities.add(identity)

    try {
      const image = await loadImageSource(file, {
        maxFileSizeBytes: options.maxFileSizeBytes,
        maxImagePixels: options.maxImagePixels,
        decodeImage: options.decodeImage,
      })
      documents.push({ id: createUniqueId(), image, status: 'uploaded' })
    } catch (error) {
      rejected.push(rejectFromError(file, error))
    }
  }

  return { documents, rejected }
}

/** Build a stable identity key from the fields that define a duplicate. */
function fileIdentity(file: File): string {
  return `${file.name}\u0000${file.size}\u0000${file.lastModified}`
}

/** Convert a caught error into a rejected-file entry. */
function rejectFromError(file: File, error: unknown): RejectedFile {
  if (error instanceof ImageLoadError) {
    return reject(file, error.code, error.message)
  }

  return reject(file, 'unknown_error', 'Не удалось обработать файл. Попробуйте выбрать его снова.')
}

/** Build a rejected-file entry with the given reason. */
function reject(file: File, errorCode: UploadErrorCode, reason: string): RejectedFile {
  return { fileName: file.name, errorCode, reason }
}
