import type { OCRImageSource } from '@confidentscan/ocr-core'

/**
 * Original image received from the user, as seen by the Medical Parser.
 *
 * The neutral contract is owned by `@confidentscan/ocr-core` as {@link OCRImageSource};
 * the application keeps this stable alias so its own document model reads the
 * same fields without a second description of the contract. The blob holds the
 * original bytes copied once into memory when the file is accepted, and the
 * image is never re-encoded, resized or otherwise modified during upload.
 */
export type ImageSource = OCRImageSource
