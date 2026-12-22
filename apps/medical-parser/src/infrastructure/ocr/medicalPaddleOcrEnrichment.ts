/**
 * Medical Parser enrichment of a recognized PaddleOCR text block.
 *
 * The neutral PaddleOCR mapping turns each recognized line into a neutral text
 * block and never interprets the opaque additional-recognition evidence the
 * engine attached to the line. The Medical Parser is the only consumer that
 * gives that evidence a meaning: it narrows it back to the bounded
 * diagnosis-prefix retry result and copies the evidence onto the block. The
 * enricher is injected into the Paddle engine by the worker composition, so the
 * neutral mapping and the engine stay free of any medical decision.
 */

import type { PaddleOcrTextLine } from '@confidentscan/ocr-core'

import { isMedicalPrefixRetryEnrichment } from '@/domain/ocr/DiagnosisPrefixRetryStrategy.ts'

/**
 * Attach the medical prefix-retry evidence to a recognized block.
 *
 * Args:
 *   line: Recognized line whose opaque evidence may be a medical enrichment.
 *
 * Returns:
 *   The extra block fields to merge, or `undefined` when the line carries no
 *   medical evidence. The raw recognition and the block text are never
 *   rewritten; only the bounded alternatives and the skip reason are attached.
 */
export function enrichMedicalPaddleOcrBlock(
  line: PaddleOcrTextLine,
): Record<string, unknown> | undefined {
  if (!isMedicalPrefixRetryEnrichment(line.additionalRecognition)) {
    return undefined
  }

  const enrichment = line.additionalRecognition
  return {
    ...(enrichment.prefixRetry === undefined ? {} : { prefixRetry: enrichment.prefixRetry }),
    ...(enrichment.prefixRetrySkippedReason === undefined
      ? {}
      : { prefixRetrySkippedReason: enrichment.prefixRetrySkippedReason }),
  }
}
