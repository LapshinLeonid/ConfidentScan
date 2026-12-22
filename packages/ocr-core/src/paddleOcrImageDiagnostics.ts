/**
 * Image-level diagnostics for the PaddleOCR ONNX prototype.
 *
 * The preprocessing stage can silently degrade to "return the original image"
 * whenever a canvas API or a decoder is unavailable, so it is impossible to
 * tell from the recognized text alone whether the engine actually received a
 * preprocessed image. This module turns an image into a small, canonical and
 * hashable description so the pipeline can be inspected at every stage:
 *
 * * the original uploaded bytes;
 * * the image produced by preprocessing;
 * * the pixels actually drawn for the detector;
 * * the crops actually drawn for the recognizer.
 *
 * The hash is computed over an unambiguously defined representation: a fixed
 * magic prefix followed by the pixel dimensions, the channel count and the raw
 * sample bytes. Two images therefore compare equal only when their dimensions,
 * channel layout and pixel data all match, and two different rasterizations of
 * the same content never collide by accident. The module performs no I/O: it
 * hashes in memory and hands the description (optionally with its bytes) to a
 * caller-provided sink, which may log it or save it locally.
 */

import {
  assertNoPhiFields,
  type PipelineDictionaryInfo,
  type PipelineDiagnosticsReport,
  type PipelineModelIdentity,
  type PipelineStageDiagnostics,
  type TensorStatistics,
} from './PipelineDiagnostics.ts'

/** Stage of the pipeline at which an image snapshot was captured. */
export type PaddleOcrImageStage =
  'original' | 'preprocessed' | 'detector-input' | 'recognizer-input'

/**
 * Canonical description of an image at one stage of the pipeline.
 *
 * `format` names the pixel layout (`rgba8`, `float32-nchw`, or the MIME type of
 * an encoded image), `channels` is the number of interleaved channels, and
 * `byteLength` is the size of the hashed sample buffer. `scale` is the ratio
 * between the described image and the original upload (`1` when unchanged), and
 * `transformations` lists the human-readable steps that produced it.
 */
export interface PaddleOcrImageSnapshot {
  /** Pipeline stage the image was captured at. */
  readonly stage: PaddleOcrImageStage

  /** Width of the described image in pixels. */
  readonly width: number

  /** Height of the described image in pixels. */
  readonly height: number

  /** Pixel layout or MIME type of the described image. */
  readonly format: string

  /**
   * Number of interleaved channels of the described image.
   *
   * Absent for an encoded image, whose channel layout is not known without
   * decoding it; a raw raster always reports its real channel count.
   */
  readonly channels?: number

  /** Size of the hashed sample buffer in bytes. */
  readonly byteLength: number

  /** SHA-256 of the canonical representation of the image. */
  readonly sha256: string

  /** Ratio between the described image and the original upload. */
  readonly scale: number

  /** Human-readable description of the applied transformations. */
  readonly transformations: readonly string[]

  /** Raw bytes of the described image, so a caller can save it locally. */
  readonly bytes: Uint8Array
}

/** Receives the image snapshots captured while the engine runs. */
export type PaddleOcrDiagnosticsSink = (snapshot: PaddleOcrImageSnapshot) => void

/** Receives the per-stage pipeline report captured while the engine runs. */
export type PaddleOcrPipelineDiagnosticsSink = (report: PipelineDiagnosticsReport) => void

/** Fixed prefix that makes the hash input self-describing. */
const HASH_MAGIC = 'PADDLEOCR-IMAGE-v1'

/** Encoded magic prefix of the hash input. */
const HASH_MAGIC_BYTES = new TextEncoder().encode(HASH_MAGIC)

/** Length of the header (magic plus three 32-bit fields) in bytes. */
const HASH_HEADER_LENGTH = HASH_MAGIC_BYTES.length + 12

/**
 * Build the canonical byte representation hashed for an image.
 *
 * The representation is `magic || width || height || channels || samples`,
 * with the three numeric fields stored as little-endian 32-bit integers. The
 * dimensions and the channel count are part of the input so that two buffers
 * that happen to share their sample bytes but differ in shape or layout hash
 * differently.
 *
 * Args:
 *   samples: Raw sample bytes of the image.
 *   width: Width of the image in pixels.
 *   height: Height of the image in pixels.
 *   channels: Number of interleaved channels.
 *
 * Returns:
 *   A fresh buffer ready to be hashed.
 */
export function encodeImageHashInput(
  samples: Uint8Array,
  width: number,
  height: number,
  channels: number,
): Uint8Array {
  const output = new Uint8Array(HASH_HEADER_LENGTH + samples.length)
  output.set(HASH_MAGIC_BYTES, 0)

  const view = new DataView(output.buffer)
  view.setUint32(HASH_MAGIC_BYTES.length, width, true)
  view.setUint32(HASH_MAGIC_BYTES.length + 4, height, true)
  view.setUint32(HASH_MAGIC_BYTES.length + 8, channels, true)
  output.set(samples, HASH_HEADER_LENGTH)

  return output
}

/**
 * Compute the lowercase hexadecimal SHA-256 of a buffer.
 *
 * Args:
 *   bytes: Bytes to hash.
 *
 * Returns:
 *   A promise resolving to the 64-character hexadecimal digest.
 *
 * Raises:
 *   Error: When the Web Crypto API is not available in the current realm.
 */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) {
    throw new Error('Cannot hash the image: crypto.subtle is not available')
  }

  // Copy into a plain `ArrayBuffer` so the buffer is never a `SharedArrayBuffer`,
  // which `crypto.subtle.digest` does not accept.
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  const digest = await subtle.digest('SHA-256', buffer)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Options that describe an encoded image snapshot. */
export interface EncodedImageSnapshotOptions {
  /** Pipeline stage the image was captured at. */
  readonly stage: PaddleOcrImageStage

  /** Encoded bytes of the image. */
  readonly blob: Blob

  /** Width of the image in pixels. */
  readonly width: number

  /** Height of the image in pixels. */
  readonly height: number

  /** Ratio between the image and the original upload. Defaults to `1`. */
  readonly scale?: number

  /** Human-readable description of the applied transformations. */
  readonly transformations?: readonly string[]

  /** Overrides the reported format; defaults to the blob MIME type. */
  readonly format?: string
}

/**
 * Describe an encoded image (for example the original upload or a PNG).
 *
 * Args:
 *   options: Encoded bytes together with their metadata.
 *
 * Returns:
 *   A promise resolving to the image snapshot with its SHA-256.
 */
export async function snapshotEncodedImage(
  options: EncodedImageSnapshotOptions,
): Promise<PaddleOcrImageSnapshot> {
  const bytes = new Uint8Array(await options.blob.arrayBuffer())
  // An encoded image has no known channel layout, so the hash uses `0` as its
  // channel discriminator (distinct from the `4` of an RGBA raster).
  const sha256 = await sha256Hex(encodeImageHashInput(bytes, options.width, options.height, 0))

  return {
    stage: options.stage,
    width: options.width,
    height: options.height,
    format: options.format ?? (options.blob.type || 'application/octet-stream'),
    byteLength: bytes.length,
    sha256,
    scale: options.scale ?? 1,
    transformations: options.transformations ?? [],
    bytes,
  }
}

/** Options that describe a raw RGBA raster snapshot. */
export interface RgbaImageSnapshotOptions {
  /** Pipeline stage the image was captured at. */
  readonly stage: PaddleOcrImageStage

  /** RGBA pixels in row-major order. */
  readonly rgba: Uint8ClampedArray

  /** Width of the raster in pixels. */
  readonly width: number

  /** Height of the raster in pixels. */
  readonly height: number

  /** Ratio between the raster and the original upload. Defaults to `1`. */
  readonly scale?: number

  /** Human-readable description of the applied transformations. */
  readonly transformations?: readonly string[]
}

/**
 * Describe a raw RGBA raster, the pixel format fed to the detector and the
 * recognizer.
 *
 * Args:
 *   options: RGBA pixels together with their metadata.
 *
 * Returns:
 *   A promise resolving to the image snapshot with its SHA-256.
 */
export async function snapshotRgbaImage(
  options: RgbaImageSnapshotOptions,
): Promise<PaddleOcrImageSnapshot> {
  const bytes = new Uint8Array(
    options.rgba.buffer,
    options.rgba.byteOffset,
    options.rgba.byteLength,
  )
  const sha256 = await sha256Hex(encodeImageHashInput(bytes, options.width, options.height, 4))

  return {
    stage: options.stage,
    width: options.width,
    height: options.height,
    format: 'rgba8',
    channels: 4,
    byteLength: bytes.length,
    sha256,
    scale: options.scale ?? 1,
    transformations: options.transformations ?? [],
    bytes,
  }
}

/**
 * Aggregate the numeric characteristics of a tensor.
 *
 * A tensor is never recorded in full — the detector input alone can hold
 * millions of floats — so only its shape and the `min`, `max` and `mean` of its
 * finite samples are returned. Non-finite samples (for example `NaN` produced by
 * a degenerate normalization) are ignored so a single bad value does not turn
 * the whole summary into `NaN`. An empty or fully non-finite tensor reports
 * zeros for the three statistics.
 *
 * Args:
 *   data: Tensor samples in row-major order.
 *   shape: Dimensions of the tensor.
 *
 * Returns:
 *   The shape together with the minimum, maximum and mean of the samples.
 */
export function computeTensorStatistics(
  data: ArrayLike<number>,
  shape: readonly number[],
): TensorStatistics {
  let min = Number.POSITIVE_INFINITY
  let max = Number.NEGATIVE_INFINITY
  let sum = 0
  let count = 0

  for (let index = 0; index < data.length; index += 1) {
    const value = data[index]
    if (value === undefined || !Number.isFinite(value)) {
      continue
    }
    if (value < min) {
      min = value
    }
    if (value > max) {
      max = value
    }
    sum += value
    count += 1
  }

  if (count === 0) {
    return { shape: [...shape], min: 0, max: 0, mean: 0 }
  }

  return { shape: [...shape], min, max, mean: sum / count }
}

/** Inputs assembled into a {@link PipelineDiagnosticsReport}. */
export interface PipelineDiagnosticsReportInput {
  /** Version of the application that produced the report. */
  readonly applicationVersion: string

  /**
   * Commit (or build identifier) the application was built from, when known.
   *
   * Supplied by the composition root so the engine never reads the application
   * build metadata itself.
   */
  readonly applicationCommit?: string

  /** Moment the report was produced, as an ISO-8601 timestamp. */
  readonly processingDate: string

  /** Whether image preprocessing was applied before recognition. */
  readonly preprocessingEnabled: boolean

  /** Identity of every model the pipeline used. */
  readonly models: readonly PipelineModelIdentity[]

  /** Description of the recognition dictionary, when available. */
  readonly dictionary: PipelineDictionaryInfo | null

  /** Per-stage diagnostics, in pipeline order. */
  readonly stages: readonly PipelineStageDiagnostics[]

  /** Run-level warnings. */
  readonly warnings?: readonly string[]

  /** Run-level errors. */
  readonly errors?: readonly string[]
}

/**
 * Assemble a pipeline diagnostic report and guard it against PHI.
 *
 * The report is built from the already aggregated per-stage records and passed
 * through {@link assertNoPhiFields} before it is returned, so a report that
 * somehow acquired a personal or medical field is rejected instead of being
 * logged. The guard is the second line of defence after the model, which has no
 * free-text field by construction.
 *
 * Args:
 *   input: Aggregated run metadata, models, dictionary and stages.
 *
 * Returns:
 *   The PHI-free {@link PipelineDiagnosticsReport}.
 *
 * Raises:
 *   PhiLeakError: When the assembled report carries a forbidden field.
 */
export function buildPipelineDiagnosticsReport(
  input: PipelineDiagnosticsReportInput,
): PipelineDiagnosticsReport {
  const report: PipelineDiagnosticsReport = {
    applicationVersion: input.applicationVersion,
    ...(input.applicationCommit === undefined
      ? {}
      : { applicationCommit: input.applicationCommit }),
    processingDate: input.processingDate,
    preprocessingEnabled: input.preprocessingEnabled,
    models: input.models,
    dictionary: input.dictionary,
    stages: input.stages,
    warnings: input.warnings ?? [],
    errors: input.errors ?? [],
  }

  assertNoPhiFields(report)
  return report
}

/** Format a number for the human-readable report with a fixed precision. */
function formatStatistic(value: number): string {
  return Number.isFinite(value) ? value.toFixed(6) : String(value)
}

/** Format the shape of a tensor as `[a, b, c]`. */
function formatShape(shape: readonly number[]): string {
  return `[${shape.join(', ')}]`
}

/** Format one tensor summary as a single line. */
function formatTensorStatistics(statistics: TensorStatistics): string {
  return `shape=${formatShape(statistics.shape)} min=${formatStatistic(
    statistics.min,
  )} max=${formatStatistic(statistics.max)} mean=${formatStatistic(statistics.mean)}`
}

/**
 * Render a pipeline diagnostic report as human-readable text.
 *
 * The text is built entirely from the report, which never carries recognized
 * text, so it is safe to log or download. It is meant for a diagnostic run on
 * an anonymized or synthetic image and lists the models, the dictionary, every
 * stage with its timing, tensors, regions and crops, and the run-level warnings
 * and errors.
 *
 * Args:
 *   report: Report to render.
 *
 * Returns:
 *   The UTF-8 text of the report.
 */
export function renderPipelineDiagnostics(report: PipelineDiagnosticsReport): string {
  const lines: string[] = [
    'PADDLEOCR PIPELINE DIAGNOSTICS',
    `Application version: ${report.applicationVersion}`,
  ]

  if (report.applicationCommit !== undefined) {
    lines.push(`Commit: ${report.applicationCommit}`)
  }

  lines.push(
    `Processing date: ${report.processingDate}`,
    `Preprocessing: ${report.preprocessingEnabled ? 'enabled' : 'disabled'}`,
    '',
    'MODELS',
  )

  if (report.models.length === 0) {
    lines.push('  (нет данных о моделях)')
  } else {
    for (const model of report.models) {
      lines.push(
        `  ${model.role}: ${model.id}`,
        `    sha256=${model.sha256 ?? '—'} byteLength=${model.byteLength ?? '—'}`,
      )
    }
  }

  lines.push('', 'DICTIONARY')
  if (report.dictionary === null) {
    lines.push('  (недоступен)')
  } else {
    lines.push(
      `  size=${report.dictionary.size} useSpaceChar=${report.dictionary.useSpaceChar}`,
      `  sha256=${report.dictionary.sha256 ?? '—'}`,
    )
  }

  for (const stage of report.stages) {
    lines.push('', `STAGE: ${stage.stage}`, `  Duration: ${stage.durationMs.toFixed(3)} ms`)
    lines.push(`  Regions: ${stage.regionCount}`)

    for (const [index, region] of stage.regions.entries()) {
      lines.push(
        `    Region ${index + 1}: x=${region.x} y=${region.y} width=${region.width} height=${region.height}`,
      )
    }

    for (const [index, input] of stage.inputs.entries()) {
      lines.push(`    Input ${index + 1}: ${formatTensorStatistics(input)}`)
    }
    for (const [index, output] of stage.outputs.entries()) {
      lines.push(`    Output ${index + 1}: ${formatTensorStatistics(output)}`)
    }

    for (const crop of stage.crops) {
      const role = crop.role === undefined ? '' : ` [${crop.role}]`
      lines.push(
        `    Crop ${crop.index + 1}${role}: box x=${crop.box.x} y=${crop.box.y} width=${crop.box.width} height=${crop.box.height}`,
        `      input ${formatTensorStatistics(crop.input)}`,
        `      output ${formatTensorStatistics(crop.output)}`,
      )
    }

    for (const warning of stage.warnings) {
      lines.push(`    Warning: ${warning}`)
    }
    for (const error of stage.errors) {
      lines.push(`    Error: ${error}`)
    }
  }

  if (report.warnings.length > 0) {
    lines.push('', 'WARNINGS')
    for (const warning of report.warnings) {
      lines.push(`  ${warning}`)
    }
  }

  if (report.errors.length > 0) {
    lines.push('', 'ERRORS')
    for (const error of report.errors) {
      lines.push(`  ${error}`)
    }
  }

  return `${lines.join('\n')}\n`
}
