/**
 * Catalog of the OCR engines available to the application.
 *
 * The registry is the single source of truth for the list of engines the
 * interface can offer. It is deliberately independent of any concrete engine
 * implementation and of the interface itself: a selection component only reads
 * the descriptors and renders them, so adding an engine means adding one
 * descriptor here (and its implementation in the host application)
 * without touching the presentation layer.
 *
 * The identifiers are plain strings so that an engine can be registered from
 * either the application or a test without extending a closed union.
 */

/** Identifier of an OCR engine. */
export type OCREngineId = string

/**
 * Lifecycle state of the currently selected OCR engine.
 *
 * The state is engine-agnostic: `idle` means the engine has not been loaded
 * yet, `initializing` means it is being loaded, `ready` means it finished
 * loading successfully and `error` means loading failed and the user should be
 * told why.
 */
export const OCR_ENGINE_STATUSES = ['idle', 'initializing', 'ready', 'error'] as const

/** Lifecycle state of the currently selected OCR engine. */
export type OCREngineStatus = (typeof OCR_ENGINE_STATUSES)[number]

/**
 * Human-readable description of an available OCR engine.
 *
 * A descriptor carries everything the interface needs to render one option of
 * the engine selector: the stable {@link OCREngineDescriptor.id} used to select
 * it, a short {@link OCREngineDescriptor.label} shown in the list and a longer
 * {@link OCREngineDescriptor.description} used as a hint.
 */
export interface OCREngineDescriptor {
  /** Stable identifier passed to the recognition pipeline. */
  readonly id: OCREngineId

  /** Short name shown in the engine selector. */
  readonly label: string

  /** Longer description used as an accessible hint. */
  readonly description: string
}

/**
 * OCR engines available in the application, in display order.
 *
 * Tesseract is the default engine; the PaddleOCR engine is offered as an
 * alternative and is loaded only when it is selected, so its (large) models
 * and ONNX Runtime Web never load for a Tesseract run. Further engines are
 * appended here once their implementations exist.
 */
export const OCR_ENGINE_REGISTRY: readonly OCREngineDescriptor[] = [
  {
    id: 'tesseract',
    label: 'Tesseract',
    description: 'Встроенный движок Tesseract.js с поддержкой русского и английского языков.',
  },
  {
    id: 'paddleocr',
    label: 'PaddleOCR',
    description:
      'Альтернативный офлайн-движок PaddleOCR (PP-OCR) на ONNX Runtime Web с поддержкой русского и английского языков.',
  },
]

/** Engine selected before the user has made a choice. */
export const DEFAULT_OCR_ENGINE_ID: OCREngineId = 'tesseract'

/**
 * List the OCR engines available in the application.
 *
 * Returns:
 *   The registered descriptors, in display order.
 */
export function listOCREngines(): readonly OCREngineDescriptor[] {
  return OCR_ENGINE_REGISTRY
}

/**
 * Find the descriptor of an OCR engine.
 *
 * Args:
 *   id: Identifier to look up.
 *
 * Returns:
 *   The matching descriptor, or `undefined` when no engine uses the id.
 */
export function findOCREngine(id: OCREngineId): OCREngineDescriptor | undefined {
  return OCR_ENGINE_REGISTRY.find((engine) => engine.id === id)
}

/**
 * Check whether a value is a registered OCR engine identifier.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is the id of a registered engine.
 */
export function isOCREngineId(value: unknown): value is OCREngineId {
  return typeof value === 'string' && OCR_ENGINE_REGISTRY.some((engine) => engine.id === value)
}

/**
 * Check whether a value is a known OCR engine status.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link OCR_ENGINE_STATUSES}.
 */
export function isOCREngineStatus(value: unknown): value is OCREngineStatus {
  return typeof value === 'string' && (OCR_ENGINE_STATUSES as readonly string[]).includes(value)
}
