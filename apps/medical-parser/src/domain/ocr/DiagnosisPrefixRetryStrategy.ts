/**
 * Medical policy that drives the bounded additional recognition of a diagnosis
 * prefix.
 *
 * The OCR engine is application-neutral: it recognizes every detected region
 * once and exposes a single technical operation that re-reads bounded crops of
 * the same working image (see `@confidentscan/ocr-core`'s additional-recognition
 * contract). This module is the medical side of that mechanism. It is the only
 * place that decides whether a bounded diagnosis-prefix retry is worth it, which
 * crops to re-read and how to interpret the re-read text, and it builds the
 * evidence the discharge parser consumes.
 *
 * The strategy is injected into the engine by the worker composition root, so
 * the default engine — one without a strategy — performs no additional
 * recognition at all. The decision logic itself stays in the pure
 * {@link DiagnosisPrefixRetryPolicy}; this module only wires that policy to the
 * engine's technical crop operation and reproduces the previous evidence and
 * skip-reason semantics.
 */

import type {
  OCRAdditionalCropReader,
  OCRAdditionalCropResult,
  OCRAdditionalRecognitionContext,
  OCRAdditionalRecognitionResult,
  OCRAdditionalRecognitionStrategy,
  OCRRecognitionAlignmentStep,
  OCRRecognitionLine,
} from '@confidentscan/ocr-core'

import {
  assessDiagnosisPrefixRetry,
  isDiagnosisPrefixRetryCandidate,
  planDiagnosisPrefixRetry,
  prefixLeadingGlyphOffset,
  type DiagnosisPrefixRetryCrop,
  type DiagnosisPrefixRetryEvidence,
  type DiagnosisPrefixRetryPlan,
} from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'

/**
 * Medical evidence the strategy attaches to a first-pass line.
 *
 * Exactly one of the two fields is set for an enriched line: a block that was
 * re-read carries its {@link DiagnosisPrefixRetryEvidence}, while a
 * diagnosis-like block that was not re-read carries the actual skip reason. The
 * payload is serializable, because the recognized document crosses a
 * `postMessage` boundary on its way back to the main thread.
 */
export interface MedicalPrefixRetryEnrichment {
  /** Bounded prefix re-recognition evidence, or absent. */
  readonly prefixRetry?: DiagnosisPrefixRetryEvidence

  /** Actual skip reason for a diagnosis-like block, or absent. */
  readonly prefixRetrySkippedReason?: string
}

/** Reason a qualifying block was not attributed when several qualified. */
const MULTIPLE_QUALIFYING_REASON = 'multiple qualifying diagnosis blocks; retry not attributed'

/** Reason a crop request produced no matching result. */
const MISSING_CROP_RESULT_REASON = 'the retry crop produced no result'

/** Skip reason a retry candidate keeps when the retry failed unexpectedly. */
const UNEXPECTED_RETRY_FAILURE_REASON = 'unexpected retry failure; first pass retained'

/**
 * Fixed diagnostic warning reported when the retry failed unexpectedly, so an
 * arbitrary exception text is never surfaced in a report.
 */
const UNEXPECTED_RETRY_FAILURE_WARNING =
  'Additional recognition failed: unexpected retry failure; first pass retained'

/**
 * Create the medical diagnosis-prefix retry strategy.
 *
 * Returns:
 *   A neutral additional-recognition strategy that implements the bounded
 *   diagnosis-prefix retry on top of the engine's crop operation.
 */
export function createDiagnosisPrefixRetryStrategy(): OCRAdditionalRecognitionStrategy {
  return { apply: applyDiagnosisPrefixRetryStrategy }
}

/**
 * Run the bounded diagnosis-prefix retry without failing the recognition.
 *
 * The retry is best-effort: an unexpected failure of the engine's crop
 * operation keeps the first-pass result, restores the skip reason on every
 * retry candidate and leaves a diagnostic warning. A failure of a single crop
 * is contained by the engine as a normal `recognized: false` result, so the
 * strategy exception is never mixed with an ordinary crop rejection.
 *
 * Args:
 *   context: First-pass lines and the technical crop re-reader.
 *
 * Returns:
 *   One evidence payload per enriched line.
 */
async function applyDiagnosisPrefixRetryStrategy(
  context: OCRAdditionalRecognitionContext,
): Promise<readonly OCRAdditionalRecognitionResult[]> {
  try {
    return await planAndRunDiagnosisPrefixRetry(context)
  } catch {
    context.reportWarning?.(UNEXPECTED_RETRY_FAILURE_WARNING)
    return unexpectedRetryFailureResults(context.lines)
  }
}

/**
 * Mark every diagnosis-prefix retry candidate with the restored skip reason.
 *
 * The candidate determination stays on the medical side; an unrelated line is
 * left untouched and keeps its raw recognition.
 *
 * Args:
 *   lines: First-pass lines offered to the strategy, in reading order.
 *
 * Returns:
 *   One skip-reason payload per diagnosis candidate.
 */
function unexpectedRetryFailureResults(
  lines: readonly OCRRecognitionLine[],
): OCRAdditionalRecognitionResult[] {
  const results: OCRAdditionalRecognitionResult[] = []
  for (const line of lines) {
    if (isDiagnosisPrefixRetryCandidate(line.text)) {
      results.push({
        lineIndex: line.index,
        evidence: {
          prefixRetrySkippedReason: UNEXPECTED_RETRY_FAILURE_REASON,
        } satisfies MedicalPrefixRetryEnrichment,
      })
    }
  }
  return results
}

/**
 * Plan and interpret the bounded diagnosis-prefix retry of one recognition.
 *
 * Every first-pass line is offered to the pure policy. A diagnosis-like line
 * that does not qualify keeps its actual skip reason, so a report can tell why
 * no retry happened. When exactly one line qualifies, its two bounded crops are
 * re-read through the engine's technical operation and assessed; when several
 * qualify, none is attributed, because the evidence of one block must not be
 * attached to another.
 *
 * Args:
 *   context: First-pass lines and the technical crop re-reader.
 *
 * Returns:
 *   One evidence payload per enriched line. Lines that are not returned keep
 *   their first-pass result untouched.
 */
async function planAndRunDiagnosisPrefixRetry(
  context: OCRAdditionalRecognitionContext,
): Promise<readonly OCRAdditionalRecognitionResult[]> {
  const plans = new Map<
    number,
    { readonly line: OCRRecognitionLine; readonly plan: DiagnosisPrefixRetryPlan }
  >()
  const results: OCRAdditionalRecognitionResult[] = []

  for (const line of context.lines) {
    const decision = planDiagnosisPrefixRetry({
      text: line.text,
      alignment: line.alignment,
      timeSteps: line.timeSteps,
      geometry: line.geometry,
    })

    if (decision.applicable) {
      plans.set(line.index, { line, plan: decision.plan })
    } else if (isDiagnosisPrefixRetryCandidate(line.text)) {
      results.push({
        lineIndex: line.index,
        evidence: {
          prefixRetrySkippedReason: decision.reason,
        } satisfies MedicalPrefixRetryEnrichment,
      })
    }
  }

  if (plans.size !== 1) {
    for (const { line } of plans.values()) {
      results.push({
        lineIndex: line.index,
        evidence: {
          prefixRetrySkippedReason: MULTIPLE_QUALIFYING_REASON,
        } satisfies MedicalPrefixRetryEnrichment,
      })
    }
    return results
  }

  const entry = [...plans.values()][0]
  if (entry === undefined) {
    return results
  }

  const evidence = await runPrefixRetryCrops(context.recognizeCrops, entry.plan)
  results.push({
    lineIndex: entry.line.index,
    evidence: { prefixRetry: evidence } satisfies MedicalPrefixRetryEnrichment,
  })
  return results
}

/**
 * Re-read the two bounded prefix crops and assess their evidence.
 *
 * A crop that the engine could not recognize is recorded with its local reason
 * instead of failing the whole document. The two crop records are then assessed
 * by the pure policy; the verdict and its reason are stored on the evidence.
 *
 * Args:
 *   recognizeCrops: Technical crop re-reader offered by the engine.
 *   plan: Bounded prefix crop plan.
 *
 * Returns:
 *   The retry evidence of the block.
 */
async function runPrefixRetryCrops(
  recognizeCrops: OCRAdditionalCropReader,
  plan: DiagnosisPrefixRetryPlan,
): Promise<DiagnosisPrefixRetryEvidence> {
  const results = await recognizeCrops(
    plan.crops.map((crop) => ({ id: crop.variant, bounds: crop.bounds })),
  )
  const byId = new Map(results.map((result) => [result.id, result]))

  const records: DiagnosisPrefixRetryCrop[] = plan.crops.map((cropPlan) =>
    toPrefixRetryCrop(cropPlan.variant, cropPlan.bounds, byId.get(cropPlan.variant)),
  )

  const evidence: DiagnosisPrefixRetryEvidence = {
    status: 'skipped',
    reason: null,
    firstAnchorWord: plan.firstAnchorWord,
    secondAnchorWord: plan.secondAnchorWord,
    confirmedCode: null,
    crops: records,
  }

  const assessment = assessDiagnosisPrefixRetry(evidence)

  return assessment.confirmed
    ? { ...evidence, status: 'confirmed', reason: null, confirmedCode: assessment.code }
    : { ...evidence, status: 'rejected', reason: assessment.reason }
}

/**
 * Turn one re-read crop result into a policy crop record.
 *
 * Args:
 *   variant: Anchor-word variant the crop reached past.
 *   plannedBounds: Bounds of the crop in working-image pixels.
 *   result: Re-read outcome, or `undefined` when the engine returned none.
 *
 * Returns:
 *   The crop record consumed by {@link assessDiagnosisPrefixRetry}.
 */
function toPrefixRetryCrop(
  variant: DiagnosisPrefixRetryCrop['variant'],
  plannedBounds: DiagnosisPrefixRetryCrop['bounds'],
  result: OCRAdditionalCropResult | undefined,
): DiagnosisPrefixRetryCrop {
  if (result === undefined) {
    return {
      variant,
      bounds: plannedBounds,
      inputWidth: 0,
      inputHeight: 0,
      text: null,
      leadingGlyphConfidence: null,
      recognized: false,
      reason: MISSING_CROP_RESULT_REASON,
    }
  }

  const text = result.recognized ? result.text : null

  return {
    variant,
    bounds: result.bounds,
    inputWidth: result.inputWidth,
    inputHeight: result.inputHeight,
    text,
    leadingGlyphConfidence:
      text === null ? null : leadingGlyphConfidenceFor(text, result.alignment),
    recognized: result.recognized,
    reason: result.reason,
  }
}

/**
 * Read the confidence of the recovered ICD-10 leading glyph of a retry crop.
 *
 * The crop opens with the main-diagnosis label, so the first emitted glyph is
 * the label's first character and not the code's leading letter. The offset of
 * the leading glyph is resolved by the pure policy and mapped back onto the CTC
 * alignment, so the acceptance gate checks the confidence of the recovered
 * glyph itself rather than of the label.
 *
 * Args:
 *   text: Decoded text of the retry crop.
 *   alignment: CTC alignment of the crop decode.
 *
 * Returns:
 *   The probability of the leading glyph's emission step, or `null` when the
 *   crop does not expose a code prefix or the decoder reported no probability.
 */
function leadingGlyphConfidenceFor(
  text: string,
  alignment: readonly OCRRecognitionAlignmentStep[],
): number | null {
  const offset = prefixLeadingGlyphOffset(text)
  if (offset === null) {
    return null
  }

  for (const step of alignment) {
    if (offset >= step.offset && offset < step.offset + step.length) {
      return step.confidence ?? null
    }
  }

  return null
}

/**
 * Check whether a value is the medical prefix-retry enrichment.
 *
 * The payload is produced by this module and read by the page mapping, so the
 * guard only needs to distinguish it from an unrelated payload: it accepts an
 * object that carries a structurally valid evidence or a string skip reason.
 *
 * Args:
 *   value: Arbitrary value attached to a recognized line.
 *
 * Returns:
 *   `true` when `value` is a {@link MedicalPrefixRetryEnrichment}.
 */
export function isMedicalPrefixRetryEnrichment(
  value: unknown,
): value is MedicalPrefixRetryEnrichment {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as { prefixRetry?: unknown; prefixRetrySkippedReason?: unknown }
  const hasEvidence =
    candidate.prefixRetry === undefined || isDiagnosisPrefixRetryEvidence(candidate.prefixRetry)
  const hasReason =
    candidate.prefixRetrySkippedReason === undefined ||
    typeof candidate.prefixRetrySkippedReason === 'string'

  return (
    hasEvidence &&
    hasReason &&
    (candidate.prefixRetry !== undefined || candidate.prefixRetrySkippedReason !== undefined)
  )
}

/**
 * Check whether a value is a structurally valid prefix-retry evidence payload.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when the value carries a known status and a crop list.
 */
function isDiagnosisPrefixRetryEvidence(value: unknown): value is DiagnosisPrefixRetryEvidence {
  if (typeof value !== 'object' || value === null) {
    return false
  }

  const candidate = value as { status?: unknown; crops?: unknown }
  return (
    (candidate.status === 'confirmed' ||
      candidate.status === 'rejected' ||
      candidate.status === 'skipped') &&
    Array.isArray(candidate.crops)
  )
}
