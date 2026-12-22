/** Engine identifiers used when the caller does not configure a list. */
export declare const DEFAULT_ENGINE_IDS: readonly string[]

/** Error raised when the configured engine list is not usable. */
export declare class EngineListError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Parse the comma- or whitespace-separated engine list.
 *
 * Args:
 *   raw: Raw value of the engine-list variable, or `undefined`/`null`.
 *   variableName: Name of the variable, used in diagnostics. Defaults to
 *     `OCR_REGRESSION_ENGINES`.
 *   defaultIds: Engine identifiers used when the value is unset or empty.
 *     Defaults to the regression default.
 *
 * Returns:
 *   The validated, deduplicated engine identifiers in caller order.
 *
 * Raises:
 *   EngineListError: When the value is not a non-empty list of well-formed
 *     engine identifiers.
 */
export declare function parseEngineList(
  raw: string | null | undefined,
  variableName?: string,
  defaultIds?: readonly string[],
): string[]

/**
 * Check whether the configured list selects the comparative scenario.
 *
 * Args:
 *   engineIds: Engine identifiers returned by `parseEngineList`.
 *
 * Returns:
 *   `true` when more than one engine is configured.
 */
export declare function isComparativeRun(engineIds: readonly string[]): boolean

/** Preprocessing modes used when the caller does not configure a list. */
export declare const DEFAULT_PREPROCESSING_MODES: readonly boolean[]

/**
 * Parse the comma- or whitespace-separated preprocessing-mode list.
 *
 * Args:
 *   raw: Raw value of the mode-list variable, or `undefined`/`null`.
 *   variableName: Name of the variable, used in diagnostics. Defaults to
 *     `OCR_REGRESSION_PREPROCESSING_MODES`.
 *
 * Returns:
 *   The validated, deduplicated preprocessing modes in caller order.
 *
 * Raises:
 *   EngineListError: When the value is not a non-empty list of known modes.
 */
export declare function parsePreprocessingModes(
  raw: string | null | undefined,
  variableName?: string,
): boolean[]

/** One engine/mode pair of a research or comparative run. */
export interface RunVariant {
  /** Stable identifier of the variant in the reports. */
  readonly id: string

  /** Identifier of the OCR engine of the variant. */
  readonly engineId: string

  /** Whether the variant preprocesses images before OCR. */
  readonly preprocessingEnabled: boolean
}

/**
 * Expand the configured engines and preprocessing modes into run variants.
 */
export declare function buildRunVariants(
  engineIds: readonly string[],
  preprocessingModes: readonly boolean[],
): RunVariant[]
