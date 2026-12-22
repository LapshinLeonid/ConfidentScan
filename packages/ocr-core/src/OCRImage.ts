/**
 * Original image received from the user, as seen by the OCR core.
 *
 * The {@link OCRImageSource.blob} field holds the original bytes of the
 * uploaded file, copied once into memory when the file is accepted. The image
 * is never re-encoded, resized or otherwise modified during upload; later
 * processing stages work on a copy if they need to transform it. Keeping the
 * bytes in memory means the image stays readable even after the picker's file
 * reference is no longer valid.
 *
 * The type is intentionally free of any application or medical field: the OCR
 * core only needs the pixels and their intrinsic size, so a caller can adapt
 * its own document model onto this contract without the core depending on it.
 */
export interface OCRImageSource {
  /** Stable identifier of the image. */
  readonly id: string

  /** Original name of the uploaded file as provided by the user. */
  readonly name: string

  /**
   * Original bytes of the uploaded file, held in memory; the image is not
   * modified.
   */
  readonly blob: Blob

  /** Intrinsic width of the image in pixels. */
  readonly width: number

  /** Intrinsic height of the image in pixels. */
  readonly height: number

  /** MIME type of the original file, for example `image/jpeg`. */
  readonly mimeType: string
}
