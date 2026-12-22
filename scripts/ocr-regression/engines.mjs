// OCR engine list of the comparative regression scenario.
//
// The scenario can exercise more than one OCR engine on the same reference set
// so that Tesseract and PaddleOCR can be compared field by field and in terms
// of performance. This module owns the parsing and validation of the engine
// list that the launcher hands over through `OCR_REGRESSION_ENGINES`.
//
// The identifiers mirror the application registry (`apps/medical-parser/src/domain/ocr`), but the
// list is validated structurally rather than against a hardcoded catalog: an
// identifier that is well formed but unknown to the deployment is not rejected
// here. It reaches the interface, which then fails to select the engine and the
// scenario records the engine as explicitly unavailable instead of pretending
// it ran. This keeps the runner independent of the application build and lets a
// new engine be compared without changing the runner.
//
// All diagnostics mention engine identifiers only. They never contain medical
// values.

/**
 * Engine identifiers used when the caller does not configure a list.
 *
 * The single default is the fixed Medical Parser product engine, so a direct
 * `run.mjs` invocation and the documented launcher exercise the product
 * scenario by default. A comparative research run is opt-in through an explicit
 * engine list.
 */
export const DEFAULT_ENGINE_IDS = ['paddleocr']

/** Pattern an engine identifier must match. */
const ENGINE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/

/**
 * Error raised when the configured engine list is not usable.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class EngineListError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'EngineListError'
    this.code = code
  }
}

/**
 * Parse the comma- or whitespace-separated engine list.
 *
 * The list is deduplicated while preserving the order the caller wrote, so the
 * engines are compared in a stable, predictable order. An unset or empty value
 * yields {@link DEFAULT_ENGINE_IDS}.
 *
 * The variable name is only used to phrase a diagnostic; it lets the dump
 * scenario reuse the exact same validation while naming its own
 * `OCR_DUMP_ENGINES` variable in the message.
 *
 * Args:
 *   raw: Raw value of the engine-list variable, or `undefined`/`null`.
 *   variableName: Name of the variable, used in diagnostics.
 *   defaultIds: Engine identifiers used when the value is unset or empty. Each
 *     scenario passes its own documented fallback, so the regression default
 *     and the dump default cannot drift apart through a shared constant.
 *
 * Returns:
 *   The validated, deduplicated engine identifiers in caller order.
 *
 * Raises:
 *   EngineListError: When the value is not a non-empty list of well-formed
 *     engine identifiers.
 */
export function parseEngineList(
  raw,
  variableName = 'OCR_REGRESSION_ENGINES',
  defaultIds = DEFAULT_ENGINE_IDS,
) {
  if (raw === undefined || raw === null || raw.trim() === '') {
    return [...defaultIds]
  }

  const parts = raw
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part !== '')

  if (parts.length === 0) {
    throw new EngineListError(
      'engine_list_empty',
      `${variableName} не содержит ни одного идентификатора движка.`,
    )
  }

  const seen = new Set()
  const engines = []
  for (const part of parts) {
    if (!ENGINE_ID_PATTERN.test(part)) {
      throw new EngineListError(
        'engine_id_invalid',
        `Недопустимый идентификатор движка в ${variableName}: '${part}'.`,
      )
    }
    if (!seen.has(part)) {
      seen.add(part)
      engines.push(part)
    }
  }

  return engines
}

/**
 * Check whether the configured list selects the comparative scenario.
 *
 * A single engine keeps the original single-engine report format; two or more
 * engines produce the comparative report.
 *
 * Args:
 *   engineIds: Engine identifiers returned by {@link parseEngineList}.
 *
 * Returns:
 *   `true` when more than one engine is configured.
 */
export function isComparativeRun(engineIds) {
  return engineIds.length > 1
}

/**
 * Preprocessing modes used when the caller does not configure a list.
 *
 * The single default keeps the fixed Medical Parser policy (preprocessing
 * enabled), so an existing invocation is unchanged and a research run only
 * compares modes when the caller explicitly asks for more than one.
 */
export const DEFAULT_PREPROCESSING_MODES = [true]

/** Tokens that select the preprocessing-enabled mode. */
const PREPROCESSING_ON_TOKENS = new Set(['on', 'true', '1', 'enabled', 'yes'])

/** Tokens that select the preprocessing-disabled mode. */
const PREPROCESSING_OFF_TOKENS = new Set(['off', 'false', '0', 'disabled', 'no'])

/**
 * Parse the comma- or whitespace-separated preprocessing-mode list.
 *
 * The list is deduplicated while preserving the order the caller wrote, so the
 * modes are compared in a stable, predictable order. An unset or empty value
 * yields {@link DEFAULT_PREPROCESSING_MODES}. Only the two documented modes are
 * accepted, so a typo cannot silently run a mode the operator did not ask for.
 *
 * Args:
 *   raw: Raw value of the mode-list variable, or `undefined`/`null`.
 *   variableName: Name of the variable, used in diagnostics.
 *
 * Returns:
 *   The validated, deduplicated preprocessing modes in caller order.
 *
 * Raises:
 *   EngineListError: When the value is not a non-empty list of known modes.
 */
export function parsePreprocessingModes(raw, variableName = 'OCR_REGRESSION_PREPROCESSING_MODES') {
  if (raw === undefined || raw === null || raw.trim() === '') {
    return [...DEFAULT_PREPROCESSING_MODES]
  }

  const parts = raw
    .split(/[\s,]+/)
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== '')

  if (parts.length === 0) {
    throw new EngineListError(
      'preprocessing_list_empty',
      `${variableName} не содержит ни одного режима предобработки.`,
    )
  }

  const seen = new Set()
  const modes = []
  for (const part of parts) {
    let enabled
    if (PREPROCESSING_ON_TOKENS.has(part)) {
      enabled = true
    } else if (PREPROCESSING_OFF_TOKENS.has(part)) {
      enabled = false
    } else {
      throw new EngineListError(
        'preprocessing_mode_invalid',
        `Недопустимый режим предобработки в ${variableName}: '${part}'. Допустимо: on, off.`,
      )
    }

    if (!seen.has(enabled)) {
      seen.add(enabled)
      modes.push(enabled)
    }
  }

  return modes
}

/**
 * Expand the configured engines and preprocessing modes into run variants.
 *
 * Each variant pairs one engine with one preprocessing mode. When only one
 * preprocessing mode is configured, the variant identifier is exactly the
 * engine identifier, so a single-mode run keeps the original engine-keyed
 * report shape. When several modes are compared, the variant identifier carries
 * the mode so the results of the same engine under different modes stay
 * distinguishable in the reports.
 *
 * Args:
 *   engineIds: Engine identifiers returned by {@link parseEngineList}.
 *   preprocessingModes: Modes returned by {@link parsePreprocessingModes}.
 *
 * Returns:
 *   The run variants in engine-major, mode-minor order.
 */
export function buildRunVariants(engineIds, preprocessingModes) {
  const multipleModes = preprocessingModes.length > 1
  const variants = []

  for (const engineId of engineIds) {
    for (const preprocessingEnabled of preprocessingModes) {
      const id = multipleModes
        ? `${engineId}-preprocessing-${preprocessingEnabled ? 'on' : 'off'}`
        : engineId
      variants.push({ id, engineId, preprocessingEnabled })
    }
  }

  return variants
}
