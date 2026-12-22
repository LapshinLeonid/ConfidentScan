/**
 * Static pipeline diagnostics of the PaddleOCR engine.
 *
 * The static diagnostics describe the run-level inputs that do not depend on
 * the image: the identity and hash of the two models, the description and hash
 * of the recognition dictionary, and the run-level warnings raised while they
 * were resolved. Collecting them is deliberately separate from the ONNX
 * session lifecycle and the recognition pipeline: the model bytes are only read
 * when a pipeline diagnostic sink is configured, so a production run never
 * reads or hashes a model a second time.
 */

import type {
  PipelineDictionaryInfo,
  PipelineModelIdentity,
  PipelineModelRole,
} from './PipelineDiagnostics.ts'
import {
  PADDLE_OCR_RECOGNIZER_USE_SPACE_CHAR,
  parsePaddleOcrDictionary,
  type PaddleOcrAssetPaths,
} from './paddleOcrAssets.ts'
import { sha256Hex } from './paddleOcrImageDiagnostics.ts'
import { describeError, type PaddleOcrModelAssetLoader } from './paddleOcrSessionLifecycle.ts'

/** Static, run-level diagnostics of a PaddleOCR pipeline. */
export interface PaddleOcrStaticDiagnostics {
  /** Identity and hash of the detector and the recognizer, in that order. */
  readonly modelIdentities: readonly PipelineModelIdentity[]

  /** Description and hash of the recognition dictionary. */
  readonly dictionaryInfo: PipelineDictionaryInfo

  /** Run-level warnings raised while resolving the identities. */
  readonly warnings: readonly string[]
}

/** Inputs needed to resolve the static PaddleOCR diagnostics. */
export interface PaddleOcrStaticDiagnosticsOptions {
  /** Raw text of the recognition dictionary, as read by the lifecycle. */
  readonly dictionaryText: string

  /** Local asset paths of the two models. */
  readonly paths: PaddleOcrAssetPaths

  /** Reads the bytes of a model asset so its identity can be hashed. */
  readonly modelAssetLoader: PaddleOcrModelAssetLoader
}

/**
 * Resolve the identity of the models and the dictionary for diagnostics.
 *
 * Called once, after a successful initialization, when a pipeline diagnostic
 * sink is configured. The dictionary hash is computed from the text the
 * lifecycle already read; the model hashes are read through the injected asset
 * loader. A model that cannot be read is reported with a `null` hash and a
 * run-level warning instead of failing the recognition, so a report can still
 * describe the run.
 *
 * Args:
 *   options: The dictionary text, the model asset paths and the asset loader.
 *
 * Returns:
 *   The model identities, the dictionary description and the warnings raised
 *   while resolving them.
 */
export async function collectPaddleOcrStaticDiagnostics(
  options: PaddleOcrStaticDiagnosticsOptions,
): Promise<PaddleOcrStaticDiagnostics> {
  const warnings: string[] = []

  const dictionaryInfo: PipelineDictionaryInfo = {
    size: parsePaddleOcrDictionary(options.dictionaryText).length,
    useSpaceChar: PADDLE_OCR_RECOGNIZER_USE_SPACE_CHAR,
    sha256: await hashText(options.dictionaryText, 'the dictionary', warnings),
  }

  const modelIdentities = [
    await loadModelIdentity(
      'detector',
      options.paths.detectorModelPath,
      options.modelAssetLoader,
      warnings,
    ),
    await loadModelIdentity(
      'recognizer',
      options.paths.recognizerModelPath,
      options.modelAssetLoader,
      warnings,
    ),
  ]

  return { modelIdentities, dictionaryInfo, warnings }
}

/**
 * Read and hash a single model asset.
 *
 * Args:
 *   role: Role the model plays in the pipeline.
 *   path: Local asset path of the model.
 *   loader: Loader that reads the model bytes.
 *   warnings: Collector receiving a warning when the model cannot be read.
 *
 * Returns:
 *   The model identity with its SHA-256 and size, or with a `null` hash and
 *   size when the bytes could not be read.
 */
async function loadModelIdentity(
  role: PipelineModelRole,
  path: string,
  loader: PaddleOcrModelAssetLoader,
  warnings: string[],
): Promise<PipelineModelIdentity> {
  try {
    const bytes = await loader(path)
    return { role, id: path, sha256: await sha256Hex(bytes), byteLength: bytes.byteLength }
  } catch (error) {
    warnings.push(`Cannot read the ${role} model '${path}': ${describeError(error)}`)
    return { role, id: path, sha256: null, byteLength: null }
  }
}

/**
 * Hash a UTF-8 text payload, tolerating a missing Web Crypto implementation.
 *
 * Args:
 *   text: Text to hash.
 *   description: Human-readable description used in the warning.
 *   warnings: Collector receiving a warning when the hash cannot be computed.
 *
 * Returns:
 *   The lowercase hexadecimal SHA-256, or `null` when it could not be
 *   computed.
 */
async function hashText(
  text: string,
  description: string,
  warnings: string[],
): Promise<string | null> {
  try {
    return await sha256Hex(new TextEncoder().encode(text))
  } catch (error) {
    warnings.push(`Cannot hash ${description}: ${describeError(error)}`)
    return null
  }
}
