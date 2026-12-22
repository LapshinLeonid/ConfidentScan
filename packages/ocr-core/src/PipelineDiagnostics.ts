/**
 * Diagnostic model of the PaddleOCR inference pipeline.
 *
 * The report describes a single recognition run stage by stage so a run can be
 * reproduced and compared without ever carrying the medical content of the
 * image: it records model and dictionary identities, the numeric
 * characteristics of the input and output tensors, the geometry of the detected
 * regions, the sizes of the recognition crops, the duration of every stage and
 * the warnings and errors that occurred. Recognized text, patient names,
 * diagnoses and any other personal or medical data are intentionally absent
 * from the model, and {@link assertNoPhiFields} guards a report before it leaves
 * the pipeline.
 */

/** Stage of the PaddleOCR pipeline described by a diagnostic record. */
export type PipelineStageName = 'preprocessing' | 'detection' | 'recognition'

/** Role of an ONNX model inside the pipeline. */
export type PipelineModelRole = 'detector' | 'recognizer'

/**
 * Identity of one ONNX model used by the pipeline.
 *
 * `id` names the model (its local asset path), `sha256` is the lowercase
 * hexadecimal digest of its bytes when they could be read and `byteLength` is
 * their size. The hash is `null` when the bytes were not available, so a report
 * never fabricates an identity it could not observe.
 */
export interface PipelineModelIdentity {
  /** Role the model plays in the pipeline. */
  readonly role: PipelineModelRole

  /** Local asset path or identifier of the model. */
  readonly id: string

  /** SHA-256 of the model bytes, or `null` when they were not available. */
  readonly sha256: string | null

  /** Size of the model in bytes, or `null` when it was not available. */
  readonly byteLength: number | null
}

/**
 * Description of the recognition character dictionary.
 *
 * The dictionary is described by its size and by whether the model appends a
 * trailing space, not by its characters: the character list alone is not
 * medical data, but keeping the payload numeric makes the report safe to log by
 * construction. `sha256` is the digest of the dictionary file text when it was
 * read.
 */
export interface PipelineDictionaryInfo {
  /** Number of characters read from the dictionary file. */
  readonly size: number

  /** Whether the model appends a trailing `use_space_char` space. */
  readonly useSpaceChar: boolean

  /** SHA-256 of the dictionary text, or `null` when it was not available. */
  readonly sha256: string | null
}

/**
 * Aggregated numeric characteristics of a tensor.
 *
 * Tensors are never recorded in full — a single detector input can hold
 * millions of floats — so only the shape and the `min`, `max` and `mean` of the
 * finite samples are kept.
 */
export interface TensorStatistics {
  /** Dimensions of the tensor. */
  readonly shape: readonly number[]

  /** Smallest finite sample, or `0` when the tensor carries no finite sample. */
  readonly min: number

  /** Largest finite sample, or `0` when the tensor carries no finite sample. */
  readonly max: number

  /** Mean of the finite samples, or `0` when there is none. */
  readonly mean: number
}

/** Axis-aligned rectangle of a detected text region. */
export interface RegionGeometry {
  /** Horizontal offset of the region. */
  readonly x: number

  /** Vertical offset of the region. */
  readonly y: number

  /** Width of the region. */
  readonly width: number

  /** Height of the region. */
  readonly height: number
}

/**
 * Diagnostic view of a single recognition crop.
 *
 * `box` is the region cut from the working image, while `input` describes the
 * resized crop handed to the recognizer and `output` the recognizer tensor it
 * produced, so the reported crop size and tensor shape can be compared.
 */
export interface RecognitionCrop {
  /** Zero-based index of the crop in recognition order. */
  readonly index: number

  /** Region cut from the working image. */
  readonly box: RegionGeometry

  /** Statistics of the recognizer input tensor. */
  readonly input: TensorStatistics

  /** Statistics of the recognizer output tensor. */
  readonly output: TensorStatistics

  /**
   * Role of the crop in the recognition run, or absent for the first pass.
   *
   * The first pass recognizes every detected box; an `additional-recognition`
   * crop is one of the bounded extra runs a consumer-supplied strategy asked
   * for, so a report can tell the two inferences apart without assuming what
   * the extra recognition is used for.
   */
  readonly role?: 'first-pass' | 'additional-recognition'

  /**
   * Consumer-supplied identifier of an additional-recognition crop, or absent.
   *
   * A bounded extra run carries the request identifier its consumer chose, so
   * two additional crops of the same run can be told apart. It is a technical
   * identifier only and never carries recognized text.
   */
  readonly label?: string
}

/**
 * Diagnostic record of one pipeline stage.
 *
 * The record is uniform across stages: fields that do not apply to a stage stay
 * empty (`0` for `regionCount`, empty arrays for the rest), so a reader can walk
 * every stage with the same code. `durationMs` is the wall-clock time the stage
 * took, measured with a monotonic clock when one is available.
 */
export interface PipelineStageDiagnostics {
  /** Stage the record describes. */
  readonly stage: PipelineStageName

  /** Wall-clock duration of the stage in milliseconds. */
  readonly durationMs: number

  /** Statistics of the stage input tensors, when it has any. */
  readonly inputs: readonly TensorStatistics[]

  /** Statistics of the stage output tensors, when it has any. */
  readonly outputs: readonly TensorStatistics[]

  /** Number of regions the stage discovered. */
  readonly regionCount: number

  /** Geometry of the regions the stage discovered. */
  readonly regions: readonly RegionGeometry[]

  /** Recognition crops the stage produced, one per detected region. */
  readonly crops: readonly RecognitionCrop[]

  /** Non-fatal issues the stage reported. */
  readonly warnings: readonly string[]

  /** Failures the stage reported. */
  readonly errors: readonly string[]
}

/**
 * Diagnostic report of a single PaddleOCR recognition run.
 *
 * The stages are recorded in pipeline order (`preprocessing`, `detection`,
 * `recognition`) so a reader can find the first stage that deviated. The
 * top-level `warnings` and `errors` carry run-level issues such as an
 * unreadable model asset, next to the per-stage entries.
 */
export interface PipelineDiagnosticsReport {
  /** Version of the application that produced the report. */
  readonly applicationVersion: string

  /**
   * Commit (or build identifier) the application was built from.
   *
   * The version alone cannot identify the exact code: it is derived from a
   * release tag and can lag behind the working tree, so the commit is recorded
   * next to it when the composition root supplies one.
   */
  readonly applicationCommit?: string

  /** Moment the report was produced, as an ISO-8601 timestamp. */
  readonly processingDate: string

  /** Whether image preprocessing was applied before recognition. */
  readonly preprocessingEnabled: boolean

  /** Identity of every model the pipeline used. */
  readonly models: readonly PipelineModelIdentity[]

  /** Description of the recognition dictionary, or `null` when unavailable. */
  readonly dictionary: PipelineDictionaryInfo | null

  /** Per-stage diagnostics, in pipeline order. */
  readonly stages: readonly PipelineStageDiagnostics[]

  /** Run-level warnings. */
  readonly warnings: readonly string[]

  /** Run-level errors. */
  readonly errors: readonly string[]
}

/**
 * Field names that must never appear in a diagnostic payload.
 *
 * The list covers the personal and medical identifiers the application works
 * with (patient name, medical history, diagnosis, policy and identity numbers)
 * as well as free-text fields that could carry recognized medical content. The
 * names are compared case-insensitively and ignoring separators, so `fullName`,
 * `full_name` and `Full Name` all match.
 */
export const PHI_FIELD_NAMES: readonly string[] = [
  'fullname',
  'patientname',
  'patientfullname',
  'fio',
  'medicalhistory',
  'historyofillness',
  'anamnesis',
  'anamnesismorbi',
  'diagnosis',
  'diagnoses',
  'birthdate',
  'dateofbirth',
  'policynumber',
  'omspolicy',
  'snils',
  'passport',
  'address',
  'phone',
  'text',
  'recognizedtext',
  'rawtext',
  'ocrtext',
]

/** Error thrown when a diagnostic payload carries a forbidden field. */
export class PhiLeakError extends Error {
  /** Paths of the forbidden fields that were found. */
  readonly fields: readonly string[]

  constructor(fields: readonly string[]) {
    super(`Diagnostic payload carries personal or medical fields: ${fields.join(', ')}`)
    this.name = 'PhiLeakError'
    this.fields = fields
  }
}

/**
 * Normalize a field name for comparison against {@link PHI_FIELD_NAMES}.
 *
 * Args:
 *   name: Raw field name.
 *
 * Returns:
 *   The lowercased name with every non-alphanumeric character removed.
 */
function normalizeFieldName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '')
}

/** Check whether a raw field name is a forbidden PHI field. */
function isPhiFieldName(name: string): boolean {
  return PHI_FIELD_NAMES.includes(normalizeFieldName(name))
}

/** Check whether a value is a plain record whose keys can be inspected. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Collect the paths of every forbidden field in a payload.
 *
 * The payload is walked recursively; object keys are compared against
 * {@link PHI_FIELD_NAMES} and array elements are indexed, so the returned paths
 * point at the exact location of a leak (for example `report.documents[0].text`).
 *
 * Args:
 *   value: Arbitrary payload to inspect.
 *   path: Prefix prepended to the reported paths.
 *
 * Returns:
 *   The paths of the forbidden fields, in traversal order; empty when the
 *   payload is clean.
 */
export function findPhiFields(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => findPhiFields(item, `${path}[${index}]`))
  }

  if (!isPlainRecord(value)) {
    return []
  }

  const found: string[] = []
  for (const [key, entry] of Object.entries(value)) {
    const entryPath = path === '' ? key : `${path}.${key}`
    if (isPhiFieldName(key)) {
      found.push(entryPath)
      continue
    }
    found.push(...findPhiFields(entry, entryPath))
  }
  return found
}

/**
 * Assert that a diagnostic payload carries no personal or medical field.
 *
 * Args:
 *   value: Payload about to be logged, downloaded or persisted.
 *
 * Raises:
 *   PhiLeakError: When at least one forbidden field is present.
 */
export function assertNoPhiFields(value: unknown): void {
  const fields = findPhiFields(value)
  if (fields.length > 0) {
    throw new PhiLeakError(fields)
  }
}

/**
 * Return a copy of a payload with every forbidden field removed.
 *
 * Arrays and plain objects are copied recursively; other values are returned
 * as-is. The input is never mutated.
 *
 * Args:
 *   value: Payload to sanitize.
 *
 * Returns:
 *   A deep copy of the payload without any {@link PHI_FIELD_NAMES} field.
 */
export function stripPhiFields<T>(value: T): T {
  if (Array.isArray(value)) {
    const items = value as unknown[]
    return items.map((item) => stripPhiFields(item)) as T
  }

  if (!isPlainRecord(value)) {
    return value
  }

  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (isPhiFieldName(key)) {
      continue
    }
    result[key] = stripPhiFields(entry)
  }
  return result as unknown as T
}
