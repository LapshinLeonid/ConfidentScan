/**
 * Typed message protocol between the main thread and the OCR Web Worker.
 *
 * The OCR run is offloaded to a long-lived Web Worker so that the expensive
 * engine initialization and recognition never block the main thread. The two
 * threads exchange structured messages described by this module, which is the
 * single source of truth for the request and response shapes and is imported
 * by both sides.
 *
 * Requests flow from the main thread to the worker:
 *   * `init` — load the engine and its language data once;
 *   * `recognize` — run recognition on a single image;
 *   * `terminate` — release the engine and stop the worker.
 *
 * Responses flow from the worker back to the main thread:
 *   * `ready` — the engine finished initializing;
 *   * `result` — a recognition finished and carries the structured document;
 *   * `progress` — the progress of the current initialization or recognition;
 *   * `error` — a request failed with a machine-readable OCR error.
 *
 * Images are handed over without an intermediate copy. A decoded
 * {@link OCRWorkerBitmapImage} wraps an `ImageBitmap`, and an
 * {@link OCRWorkerBufferImage} wraps the original `ArrayBuffer`; both are
 * transferred with `postMessage` so that ownership moves to the worker instead
 * of cloning several megabytes of pixels.
 */

import type { OCRDocument } from './OCRDocument.ts'
import type { OCRError } from './OCRError.ts'
import { isOCRError } from './OCRError.ts'
import type { OCRProgress } from './OCRProgress.ts'
import { isOCRProgress } from './OCRProgress.ts'

/**
 * Request types accepted by the OCR Web Worker.
 *
 * Declared as a constant tuple so the matching union type can be derived from
 * it and the accepted types can be inspected at runtime.
 */
export const OCR_WORKER_REQUEST_TYPES = ['init', 'recognize', 'terminate'] as const

/** Type discriminator of an {@link OCRWorkerRequest}. */
export type OCRWorkerRequestType = (typeof OCR_WORKER_REQUEST_TYPES)[number]

/**
 * Response types emitted by the OCR Web Worker.
 *
 * Declared as a constant tuple so the matching union type can be derived from
 * it and the emitted types can be inspected at runtime.
 */
export const OCR_WORKER_RESPONSE_TYPES = ['ready', 'result', 'progress', 'error'] as const

/** Type discriminator of an {@link OCRWorkerResponse}. */
export type OCRWorkerResponseType = (typeof OCR_WORKER_RESPONSE_TYPES)[number]

/**
 * An image handed to the worker as a decoded bitmap.
 *
 * The `ImageBitmap` is a Transferable, so sending it moves ownership to the
 * worker without copying the pixels.
 */
export interface OCRWorkerBitmapImage {
  /** Discriminator selecting the bitmap variant. */
  readonly kind: 'bitmap'

  /** Decoded image transferred to the worker. */
  readonly bitmap: ImageBitmap
}

/**
 * An image handed to the worker as the original encoded bytes.
 *
 * The `ArrayBuffer` is a Transferable; sending it moves ownership to the worker
 * without copying the encoded bytes. The accompanying metadata is used to
 * rebuild an `ImageSource` inside the worker so that the recognized block
 * coordinates stay in the coordinate system of the original image.
 */
export interface OCRWorkerBufferImage {
  /** Discriminator selecting the buffer variant. */
  readonly kind: 'buffer'

  /** Stable identifier of the image. */
  readonly id: string

  /** Original name of the uploaded file. */
  readonly name: string

  /** MIME type of the original file, for example `image/jpeg`. */
  readonly mimeType: string

  /** Intrinsic width of the image in pixels. */
  readonly width: number

  /** Intrinsic height of the image in pixels. */
  readonly height: number

  /** Original encoded bytes of the image, transferred to the worker. */
  readonly buffer: ArrayBuffer
}

/** An image payload carried by a `recognize` request. */
export type OCRWorkerImage = OCRWorkerBitmapImage | OCRWorkerBufferImage

/** Request that loads the OCR engine and its language data. */
export interface OCRWorkerInitRequest {
  /** Discriminator of the request. */
  readonly type: 'init'

  /**
   * Identifier of the engine to load.
   *
   * Optional for backward compatibility: when the field is omitted the worker
   * falls back to the default engine. When present it selects which registered
   * engine the worker should create and initialize, so the engine can be
   * switched without changing the protocol.
   */
  readonly engineId?: string
}

/** Request that runs recognition on a single image. */
export interface OCRWorkerRecognizeRequest {
  /** Discriminator of the request. */
  readonly type: 'recognize'

  /**
   * Correlation identifier echoed back on every `result`, `progress` and
   * `error` response of this run.
   */
  readonly id: string

  /** Image to recognize. */
  readonly image: OCRWorkerImage

  /**
   * Whether image preprocessing runs before this recognition.
   *
   * Optional for backward compatibility: when the field is omitted the engine
   * keeps the preprocessing mode it was configured with. When present it
   * overrides that mode for this run only, so the mode can be switched between
   * runs without re-creating the worker or re-initializing the engine.
   */
  readonly preprocessingEnabled?: boolean
}

/** Request that releases the engine and stops the worker. */
export interface OCRWorkerTerminateRequest {
  /** Discriminator of the request. */
  readonly type: 'terminate'
}

/** A message sent from the main thread to the OCR Web Worker. */
export type OCRWorkerRequest =
  OCRWorkerInitRequest | OCRWorkerRecognizeRequest | OCRWorkerTerminateRequest

/** Response reporting that the OCR engine finished initializing. */
export interface OCRWorkerReadyResponse {
  /** Discriminator of the response. */
  readonly type: 'ready'
}

/** Response carrying the result of a `recognize` request. */
export interface OCRWorkerResultResponse {
  /** Discriminator of the response. */
  readonly type: 'result'

  /** Identifier of the `recognize` request this result belongs to. */
  readonly id: string

  /** Structured recognition result. */
  readonly document: OCRDocument
}

/** Response carrying the progress of the current run. */
export interface OCRWorkerProgressResponse {
  /** Discriminator of the response. */
  readonly type: 'progress'

  /**
   * Identifier of the `recognize` request this progress belongs to, or `null`
   * while the engine is initializing.
   */
  readonly id: string | null

  /** Progress of the run. */
  readonly progress: OCRProgress
}

/** Response reporting that a request failed. */
export interface OCRWorkerErrorResponse {
  /** Discriminator of the response. */
  readonly type: 'error'

  /**
   * Identifier of the `recognize` request that failed, or `null` for an
   * initialization, protocol or termination failure.
   */
  readonly id: string | null

  /** Machine-readable failure description. */
  readonly error: OCRError
}

/** A message sent from the OCR Web Worker back to the main thread. */
export type OCRWorkerResponse =
  | OCRWorkerReadyResponse
  | OCRWorkerResultResponse
  | OCRWorkerProgressResponse
  | OCRWorkerErrorResponse

/** Check whether a value is a known request type. */
function isOCRWorkerRequestType(value: unknown): value is OCRWorkerRequestType {
  return (
    typeof value === 'string' && (OCR_WORKER_REQUEST_TYPES as readonly string[]).includes(value)
  )
}

/** Check whether a value is a known response type. */
function isOCRWorkerResponseType(value: unknown): value is OCRWorkerResponseType {
  return (
    typeof value === 'string' && (OCR_WORKER_RESPONSE_TYPES as readonly string[]).includes(value)
  )
}

/** Check whether a value is a positive finite number. */
function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Check whether a value is a well-formed image payload.
 *
 * The `bitmap` variant only checks that the bitmap is a non-null object, so the
 * guard also works in environments (such as `jsdom` in tests) that do not
 * implement `ImageBitmap`. The `buffer` variant additionally checks the
 * metadata needed to rebuild an `ImageSource`.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is a valid {@link OCRWorkerImage}.
 */
export function isOCRWorkerImage(value: unknown): value is OCRWorkerImage {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly kind?: unknown
    readonly bitmap?: unknown
    readonly id?: unknown
    readonly name?: unknown
    readonly mimeType?: unknown
    readonly width?: unknown
    readonly height?: unknown
    readonly buffer?: unknown
  }

  if (candidate.kind === 'bitmap') {
    return typeof candidate.bitmap === 'object' && candidate.bitmap !== null
  }

  if (candidate.kind === 'buffer') {
    return (
      typeof candidate.id === 'string' &&
      typeof candidate.name === 'string' &&
      typeof candidate.mimeType === 'string' &&
      isPositiveFiniteNumber(candidate.width) &&
      isPositiveFiniteNumber(candidate.height) &&
      candidate.buffer instanceof ArrayBuffer
    )
  }

  return false
}

/**
 * Check whether a value is a well-formed {@link OCRWorkerRequest}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is an `init`, `recognize` or `terminate` request.
 */
export function isOCRWorkerRequest(value: unknown): value is OCRWorkerRequest {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly type?: unknown
    readonly id?: unknown
    readonly image?: unknown
    readonly engineId?: unknown
    readonly preprocessingEnabled?: unknown
  }
  if (!isOCRWorkerRequestType(candidate.type)) {
    return false
  }

  const hasValidEngineId =
    candidate.engineId === undefined || typeof candidate.engineId === 'string'
  if (!hasValidEngineId) {
    return false
  }

  if (candidate.type === 'recognize') {
    const hasValidPreprocessingEnabled =
      candidate.preprocessingEnabled === undefined ||
      typeof candidate.preprocessingEnabled === 'boolean'

    return (
      typeof candidate.id === 'string' &&
      isOCRWorkerImage(candidate.image) &&
      hasValidPreprocessingEnabled
    )
  }

  return true
}

/**
 * Check whether a value is a well-formed {@link OCRWorkerResponse}.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is a `ready`, `result`, `progress` or `error` response.
 */
export function isOCRWorkerResponse(value: unknown): value is OCRWorkerResponse {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as {
    readonly type?: unknown
    readonly id?: unknown
    readonly document?: unknown
    readonly progress?: unknown
    readonly error?: unknown
  }

  if (!isOCRWorkerResponseType(candidate.type)) {
    return false
  }

  const hasValidId = candidate.id === null || typeof candidate.id === 'string'

  switch (candidate.type) {
    case 'ready':
      return true
    case 'result':
      return (
        typeof candidate.id === 'string' &&
        typeof candidate.document === 'object' &&
        candidate.document !== null
      )
    case 'progress':
      return hasValidId && isOCRProgress(candidate.progress)
    case 'error':
      return hasValidId && isOCRError(candidate.error)
  }
}

/**
 * List the Transferables carried by an image payload.
 *
 * Passing the returned list to `postMessage` transfers ownership of the image
 * to the receiving thread without copying it.
 *
 * Args:
 *   image: Image payload to inspect.
 *
 * Returns:
 *   A single-element list with the `ImageBitmap` or the `ArrayBuffer`.
 */
export function getOCRWorkerImageTransferables(image: OCRWorkerImage): Transferable[] {
  return image.kind === 'bitmap' ? [image.bitmap] : [image.buffer]
}

/**
 * List the Transferables carried by a request.
 *
 * Only `recognize` requests carry an image; `init` and `terminate` have no
 * transferable payload and yield an empty list.
 *
 * Args:
 *   request: Request to inspect.
 *
 * Returns:
 *   The Transferables that must be passed to `postMessage`, possibly empty.
 */
export function getOCRWorkerRequestTransferables(request: OCRWorkerRequest): Transferable[] {
  return request.type === 'recognize' ? getOCRWorkerImageTransferables(request.image) : []
}
