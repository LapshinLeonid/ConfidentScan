/**
 * Diagnostic-only policy for re-reading a damaged atrial-fibrillation line.
 *
 * The T38 fuzzy recovery can surface a `candidate-only` fragment of a damaged
 * atrial-fibrillation term that the strict extractor deliberately ignores. This
 * module turns such a candidate into a small, fixed plan of bounded re-reads of
 * the *very same* source line — through the neutral {@link OCRLineSliceReader}
 * the OCR engine already exposes — and reports what each fragment shows.
 *
 * The policy is strictly diagnostic and self-contained:
 *
 * - it never runs a model, never crops an image and never touches the ordinary
 *   extraction result, the prefix-retry evidence or the recognized document;
 * - it reuses the existing T38 tokenization and normalization to locate the
 *   matched pair inside exactly one source block;
 * - it plans at most three requests (`full-line`, `diagnosis-body`,
 *   `code-prefix`) whose boundaries are derived from the first-pass CTC
 *   alignment, not from the length of the text;
 * - it evaluates each actually-read fragment separately and reports partial
 *   evidence rather than gluing a code from one fragment to a phrase from
 *   another.
 *
 * The module lives in the diagnostic app code (the `ocr-dump` probe), not in
 * the OCR Core or a production factory, because the choice of which fragments
 * to re-read is an application policy.
 */

import type {
  OCRDocumentBlockBinding,
  OCRLineSliceReader,
  OCRLineSliceRequest,
  OCRLineSliceResult,
  OCRLineSliceRotation,
} from '@confidentscan/ocr-core'

import {
  extractAtrialFibrillationTypeFromText,
  normalizeDiagnosisWord,
  observeLeadingIcdCode,
  type AtrialFibrillationObservedCode,
  type DiagnosisRecoveryProbeResult,
} from '@/application/services/AtrialFibrillationExtractor.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { DiagnosisExtractionOutcome } from '@/domain/diagnostics/DiagnosticReport.ts'
import type { OCRDocument } from '@/domain/ocr/OCRDocument.ts'

/**
 * Version of the {@link DiagnosisLineRetryRecord} schema.
 *
 * The nested diagnosis-line retry record is the only diagnostic record that
 * moved to version 2: it now reports the recognizer-inference counter, the
 * `refused` variant status and an explicit original-image coordinate space. The
 * surrounding `detector-probe.json` and the T38 recovery record keep their
 * version so an archived dump is never reinterpreted with the new semantics.
 */
export const DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION = 2

/** Fixed margin, in source-line thicknesses, added on each side of a slice. */
export const DIAGNOSIS_LINE_RETRY_MARGIN_THICKNESS = 0.5

/** Number of whitespace-tokens of context a `code-prefix` slice reaches past. */
export const DIAGNOSIS_LINE_RETRY_PREFIX_TOKENS = 3

/** Overall outcome of one diagnosis-line retry experiment. */
export type DiagnosisLineRetryStatus = 'not-applicable' | 'skipped' | 'completed' | 'error'

/**
 * Stable reason of a {@link DiagnosisLineRetryRecord}.
 *
 * `not-applicable` reasons mean the experiment must not run at all, `skipped`
 * reasons mean the candidate was applicable but the source line could not be
 * resolved, `completed` means at least one fragment was requested and `error`
 * is a technical failure of the experiment alone.
 */
export type DiagnosisLineRetryReason =
  | 'strict-value-present'
  | 'missing-diagnosis-section'
  | 'multiple-diagnosis-sections'
  | 'empty-diagnosis-section'
  | 'untitled-diagnosis-section'
  | 'missing-provenance'
  | 'recovery-not-candidate-only'
  | 'recovery-not-no-term'
  | 'recovery-match-count'
  | 'no-source-block'
  | 'multiple-source-blocks'
  | 'ambiguous-source-line'
  | 'missing-line-binding'
  | 'no-runnable-variant'
  | 'completed'
  | 'error'

/** Identifier of one fixed retry variant. */
export type DiagnosisLineRetryVariantId = 'full-line' | 'diagnosis-body' | 'code-prefix'

/** Outcome of one retry variant. */
export type DiagnosisLineRetryVariantStatus =
  'recognized' | 'failed' | 'refused' | 'skipped' | 'duplicate'

/** Stable reason of one retry variant. */
export type DiagnosisLineRetryVariantReason =
  | 'recognized'
  | 'crop-failed'
  | 'crop-refused'
  | 'missing-alignment'
  | 'separator-absent'
  | 'separator-ambiguous'
  | 'insufficient-tokens'
  | 'duplicate-interval'

/** How complete the evidence a fragment produced is. */
export type DiagnosisLineRetryEvidenceStatus = 'complete' | 'partial' | 'none'

/** First-pass geometry of the selected source line. */
export interface DiagnosisLineRetrySourceGeometry {
  /**
   * Coordinate system the geometry is expressed in.
   *
   * The source geometry is taken from the mapped {@link OCRDocument} block, so
   * it is always in original-image pixels, independent of any working-image
   * preprocessing scale.
   */
  readonly coordinateSpace: 'original-image'

  /** Horizontal offset of the line in original-image pixels. */
  readonly x: number

  /** Vertical offset of the line in original-image pixels. */
  readonly y: number

  /** Axis-aligned width of the line in original-image pixels. */
  readonly width: number

  /** Axis-aligned height of the line in original-image pixels. */
  readonly height: number

  /** Whether the line carries a baseline rotation. */
  readonly rotated: boolean

  /** Oriented extents of a slanted line, or `null` for an axis-aligned one. */
  readonly rotation: OCRLineSliceRotation | null
}

/** Diagnostic evidence of one retry variant. */
export interface DiagnosisLineRetryVariant {
  /** Identifier of the variant. */
  readonly id: DiagnosisLineRetryVariantId

  /** Outcome of the variant. */
  readonly status: DiagnosisLineRetryVariantStatus

  /** Stable reason of the outcome. */
  readonly reason: DiagnosisLineRetryVariantReason

  /**
   * Coordinate system the slice bounds and rotation are expressed in.
   *
   * The re-read geometry is reported by the neutral reader in original-image
   * pixels, so it is directly comparable with {@link
   * DiagnosisLineRetrySourceGeometry} without applying the working-to-original
   * scale a second time.
   */
  readonly coordinateSpace: 'original-image'

  /**
   * Whether the engine actually attempted a recognizer inference for this
   * variant.
   *
   * `true` only when the neutral reader marked the slice as an attempted
   * inference (including a failed model call or an empty decode); `false` for a
   * refusal, a skip or a duplicate, which never spend a new inference.
   */
  readonly inferenceAttempted: boolean

  /** Start of the slice as a fraction of the baseline length, or `null`. */
  readonly start: number | null

  /** End of the slice as a fraction of the baseline length, or `null`. */
  readonly end: number | null

  /** Recognizer input width of the slice, or `0` when it was not read. */
  readonly inputWidth: number

  /** Recognizer input height of the slice, or `0` when it was not read. */
  readonly inputHeight: number

  /** Bounds of the slice in original-image pixels, or `null`. */
  readonly bounds: TextBounds | null

  /** Oriented geometry of the slice, or `null` when it was not read. */
  readonly rotation: OCRLineSliceRotation | null

  /** Raw text the fragment produced, or `null` when it was not read. */
  readonly rawText: string | null

  /** Strict extractor value of the read text, or `null` (never set for a prefix). */
  readonly strictDiagnosticValue: string | null

  /** Canonical `I\d{2}.\d` code the fragment fully shows, or `null`. */
  readonly observedCode: string | null

  /** How far the fragment's leading code could be read. */
  readonly observedCodeStatus: AtrialFibrillationObservedCode

  /** How complete the fragment's evidence is. */
  readonly evidence: DiagnosisLineRetryEvidenceStatus
}

/** Fixed-schema result of one diagnosis-line retry experiment. */
export interface DiagnosisLineRetryRecord {
  /** Version of this record. */
  readonly schemaVersion: number

  /** Overall outcome of the experiment. */
  readonly status: DiagnosisLineRetryStatus

  /** Stable reason of the outcome. */
  readonly reason: DiagnosisLineRetryReason

  /** Identifier of the selected source block, or `null`. */
  readonly selectedBlockId: string | null

  /** Raw first-pass text of the selected line, or `null`. */
  readonly firstPassText: string | null

  /** Strict outcome the recovery observed, or `null`. */
  readonly firstPassOutcome: DiagnosisExtractionOutcome | null

  /** First-pass geometry of the selected line, or `null`. */
  readonly sourceGeometry: DiagnosisLineRetrySourceGeometry | null

  /** Fixed margin applied to the split variants, in fractions of the length. */
  readonly margin: number | null

  /** The three fixed variants, in plan order. */
  readonly variants: readonly DiagnosisLineRetryVariant[]

  /**
   * Whether the available positive observations contradict each other.
   *
   * `false` means only that no contradiction was found between the codes and
   * phrases the fragments actually showed. It never means that the variants
   * agree, that a code and a phrase belong together or that a diagnosis is
   * confirmed; when no fragment shows a full code or a strict phrase the result
   * stays negative or incomplete.
   */
  readonly disagreement: boolean

  /** Number of slice requests sent to the reader. */
  readonly requestedCount: number

  /**
   * Number of recognizer inferences actually attempted, or `null` when it is
   * unknown.
   *
   * It is the count of the unique, executed variants the reader marked as an
   * attempted inference, so it can be smaller than {@link requestedCount} but
   * is never assumed to equal it. It is `0` for an ordinary non-applicability
   * and `null` when the reader failed in a way that leaves the inference fact
   * unknown.
   */
  readonly inferenceCount: number | null

  /** Number of variants that were skipped or deduplicated. */
  readonly skippedCount: number

  /** Experiment start time, recorded separately from the result. */
  readonly startedAt: string

  /** Experiment duration in milliseconds. */
  readonly durationMs: number
}

/** Inputs of {@link runDiagnosisLineRetry}. */
export interface DiagnosisLineRetryInput {
  /** Sections produced by the document-structure analysis. */
  readonly sections: readonly DocumentSection[]

  /** Recognized document the selected source block belongs to. */
  readonly document: OCRDocument

  /** Ordinary atrial-fibrillation value of the document, or `null`. */
  readonly standardValue: string | null

  /** Diagnostic T38 recovery result. */
  readonly recovery: DiagnosisRecoveryProbeResult

  /** First-pass line bindings of the surviving blocks (T39.1). */
  readonly bindings: readonly OCRDocumentBlockBinding[]
}

/** A raw word of a source block together with its UTF-16 offsets. */
interface WordSpan {
  readonly raw: string
  readonly normalized: string
  readonly start: number
  readonly end: number
}

/** One occurrence of the matched pair inside a source block. */
interface PairOccurrence {
  readonly start: number
  readonly end: number
}

/** A resolved retry variant before it is executed. */
interface VariantPlan {
  readonly id: DiagnosisLineRetryVariantId
  readonly kind: 'planned' | 'skipped' | 'duplicate'
  readonly start: number | null
  readonly end: number | null
  readonly reason: DiagnosisLineRetryVariantReason
  readonly duplicateOf: DiagnosisLineRetryVariantId | null
}

/** Result of resolving the source line and its separator. */
interface SourceLineResolution {
  readonly blockId: string
  readonly blockText: string
  readonly block: OCRDocument['blocks'][number]
  readonly binding: OCRDocumentBlockBinding
  readonly pairStart: number
  readonly pairEnd: number
  readonly colonIndex: number | null
  readonly separatorReason: DiagnosisLineRetryVariantReason | null
}

/**
 * Plan and run the bounded re-reads of a damaged atrial-fibrillation line.
 *
 * The function is a diagnostic-only companion to the strict extractor and the
 * T38 fuzzy recovery. It runs only for a single, unambiguous `candidate-only`
 * recovery over one diagnosis section, locates the matched pair inside exactly
 * one body block of that section, and then asks the supplied
 * {@link OCRLineSliceReader} to re-read at most three bounded fragments of that
 * line. Nothing it produces is written back to the extraction result, the
 * prefix-retry evidence or the recognized document.
 *
 * Args:
 *   input: Sections, document, ordinary value, recovery result and bindings.
 *   reader: Technical slice reader of the current working image.
 *
 * Returns:
 *   A fixed-schema {@link DiagnosisLineRetryRecord}.
 */
export async function runDiagnosisLineRetry(
  input: DiagnosisLineRetryInput,
  reader: OCRLineSliceReader,
): Promise<DiagnosisLineRetryRecord> {
  const startedAt = new Date().toISOString()
  const startMs = Date.now()

  try {
    return await executeDiagnosisLineRetry(input, reader, startedAt, startMs)
  } catch {
    // The reader threw, so the experiment cannot say how many inferences were
    // actually attempted: the fact is reported as unknown instead of a
    // fabricated `0`.
    return errorRecord(startedAt, Date.now() - startMs)
  }
}

/** Run the experiment, letting any exception propagate to the caller. */
async function executeDiagnosisLineRetry(
  input: DiagnosisLineRetryInput,
  reader: OCRLineSliceReader,
  startedAt: string,
  startMs: number,
): Promise<DiagnosisLineRetryRecord> {
  const guard = evaluateGuard(input)
  if (guard !== null) {
    return terminalRecord(guard.status, guard.reason, startedAt, Date.now() - startMs)
  }

  const resolution = resolveSourceLine(input)
  if ('status' in resolution) {
    return terminalRecord(resolution.status, resolution.reason, startedAt, Date.now() - startMs)
  }

  const durationMs = () => Date.now() - startMs
  const geometry = resolution.binding.line.geometry
  const margin = computeMargin(geometry)
  const plans = planVariants(resolution, margin)
  const requests: OCRLineSliceRequest[] = []
  for (const plan of plans) {
    if (plan.kind === 'planned' && plan.start !== null && plan.end !== null) {
      requests.push({ id: plan.id, blockId: resolution.blockId, start: plan.start, end: plan.end })
    }
  }

  if (requests.length === 0) {
    return terminalRecord('skipped', 'no-runnable-variant', startedAt, durationMs())
  }

  const results = await reader(requests)
  const resultById = matchReaderResults(requests, results)
  if (resultById === null) {
    // A missing, unknown, repeated or misattributed response means the reader
    // did not answer the exact requests; the experiment is a technical error,
    // never a successfully measured one.
    return errorRecord(startedAt, durationMs())
  }
  const variants = buildVariants(plans, resultById)
  const disagreement = detectDisagreement(variants)
  // `inferenceCount` is the number of unique executed variants the reader
  // actually marked as an attempted inference, so a refusal, a skip or a
  // duplicate never inflates it and it is not assumed to equal the number of
  // requests sent.
  const inferenceCount = variants.filter((variant) => variant.inferenceAttempted).length

  return {
    schemaVersion: DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
    status: 'completed',
    reason: 'completed',
    selectedBlockId: resolution.blockId,
    firstPassText: resolution.binding.line.text,
    firstPassOutcome: input.recovery.strictOutcome,
    sourceGeometry: toSourceGeometry(resolution.block),
    margin,
    variants,
    disagreement,
    requestedCount: requests.length,
    inferenceCount,
    skippedCount: variants.filter(
      (variant) => variant.status === 'skipped' || variant.status === 'duplicate',
    ).length,
    startedAt,
    durationMs: durationMs(),
  }
}

/**
 * Evaluate the applicability preconditions of the experiment.
 *
 * Returns the refusal when the experiment must not run and `null` when it may
 * proceed. Every precondition is a fixed reason so the caller never has to
 * parse free text.
 */
function evaluateGuard(
  input: DiagnosisLineRetryInput,
): { readonly status: 'not-applicable'; readonly reason: DiagnosisLineRetryReason } | null {
  if (input.standardValue !== null) {
    return { status: 'not-applicable', reason: 'strict-value-present' }
  }

  const diagnosisSections = input.sections.filter((section) => section.type === 'diagnosis')
  const primary = diagnosisSections[0]
  if (primary === undefined) {
    return { status: 'not-applicable', reason: 'missing-diagnosis-section' }
  }
  if (diagnosisSections.length > 1) {
    return { status: 'not-applicable', reason: 'multiple-diagnosis-sections' }
  }
  if (primary.text.trim().length === 0) {
    return { status: 'not-applicable', reason: 'empty-diagnosis-section' }
  }
  if ((primary.title ?? '').trim().length === 0) {
    return { status: 'not-applicable', reason: 'untitled-diagnosis-section' }
  }
  if (primary.provenance === undefined || primary.provenance.bodyBlockIds.length === 0) {
    return { status: 'not-applicable', reason: 'missing-provenance' }
  }

  if (input.recovery.status !== 'candidate-only') {
    return { status: 'not-applicable', reason: 'recovery-not-candidate-only' }
  }
  if (input.recovery.strictOutcome !== 'no-term') {
    return { status: 'not-applicable', reason: 'recovery-not-no-term' }
  }
  if (input.recovery.matches.length !== 1) {
    return { status: 'not-applicable', reason: 'recovery-match-count' }
  }

  return null
}

/** Resolve the single source block, its binding and its separator. */
function resolveSourceLine(
  input: DiagnosisLineRetryInput,
):
  SourceLineResolution | { readonly status: 'skipped'; readonly reason: DiagnosisLineRetryReason } {
  const section = input.sections.find((candidate) => candidate.type === 'diagnosis')
  const provenance = section?.provenance
  if (section === undefined || provenance === undefined) {
    return { status: 'skipped', reason: 'missing-provenance' }
  }

  const match = input.recovery.matches[0]
  if (match === undefined) {
    return { status: 'skipped', reason: 'recovery-match-count' }
  }
  const firstToken = match.tokens[0]
  const secondToken = match.tokens[1]

  const blockById = new Map(input.document.blocks.map((block) => [block.id, block]))
  const headingIds = new Set(provenance.headingBlockIds)
  const occurrences: Array<
    {
      readonly blockId: string
      readonly text: string
      readonly block: OCRDocument['blocks'][number]
    } & PairOccurrence
  > = []

  for (const blockId of provenance.bodyBlockIds) {
    if (headingIds.has(blockId)) {
      continue
    }
    const block = blockById.get(blockId)
    if (block === undefined) {
      continue
    }
    for (const occurrence of findPairOccurrences(block.text, firstToken, secondToken)) {
      occurrences.push({ blockId, text: block.text, block, ...occurrence })
    }
  }

  const distinctBlocks = new Set(occurrences.map((occurrence) => occurrence.blockId))
  if (distinctBlocks.size === 0) {
    return { status: 'skipped', reason: 'no-source-block' }
  }
  if (distinctBlocks.size > 1) {
    return { status: 'skipped', reason: 'multiple-source-blocks' }
  }
  if (occurrences.length > 1) {
    return { status: 'skipped', reason: 'ambiguous-source-line' }
  }

  const occurrence = occurrences[0]
  if (occurrence === undefined) {
    return { status: 'skipped', reason: 'no-source-block' }
  }

  const bindings = input.bindings.filter((binding) => binding.blockId === occurrence.blockId)
  const binding = bindings[0]
  if (bindings.length !== 1 || binding === undefined) {
    return { status: 'skipped', reason: 'missing-line-binding' }
  }
  if (binding.line.text !== occurrence.text) {
    return { status: 'skipped', reason: 'missing-line-binding' }
  }

  const separator = locateSeparator(occurrence.text, occurrence.start)

  return {
    blockId: occurrence.blockId,
    blockText: occurrence.text,
    block: occurrence.block,
    binding,
    pairStart: occurrence.start,
    pairEnd: occurrence.end,
    colonIndex: separator.colonIndex,
    separatorReason: separator.reason,
  }
}

/**
 * Locate the heading separator inside the prefix of the matched pair.
 *
 * The separator is the single colon that precedes the pair. When the prefix
 * carries no colon the separator is absent and the split variants are skipped;
 * when it carries more than one the boundary is ambiguous and is never guessed.
 */
function locateSeparator(
  text: string,
  pairStart: number,
): { readonly colonIndex: number | null; readonly reason: DiagnosisLineRetryVariantReason | null } {
  const prefix = text.slice(0, pairStart)
  const colons: number[] = []
  for (let index = 0; index < prefix.length; index += 1) {
    const character = prefix[index]
    if (character === ':' || character === '：') {
      colons.push(index)
    }
  }

  if (colons.length === 0) {
    return { colonIndex: null, reason: 'separator-absent' }
  }
  if (colons.length > 1) {
    return { colonIndex: null, reason: 'separator-ambiguous' }
  }

  return { colonIndex: colons[0] ?? null, reason: null }
}

/**
 * Plan the three fixed variants from the resolved line and its alignment.
 *
 * `full-line` is always planned. `diagnosis-body` and `code-prefix` need an
 * unambiguous separator and, for their boundaries, the CTC alignment of the
 * first pass; when the alignment is missing they are skipped and only the
 * control re-read of the whole line runs.
 */
function planVariants(resolution: SourceLineResolution, margin: number): readonly VariantPlan[] {
  const fullLine: VariantPlan = {
    id: 'full-line',
    kind: 'planned',
    start: 0,
    end: 1,
    reason: 'recognized',
    duplicateOf: null,
  }

  const line = resolution.binding.line
  const timeSteps = line.timeSteps
  const alignment = line.alignment
  const alignmentUsable = isAlignmentUsable(alignment, timeSteps)

  if (resolution.colonIndex === null) {
    const reason = resolution.separatorReason ?? 'separator-absent'
    return [fullLine, skippedPlan('diagnosis-body', reason), skippedPlan('code-prefix', reason)]
  }

  if (!alignmentUsable) {
    return [
      fullLine,
      skippedPlan('diagnosis-body', 'missing-alignment'),
      skippedPlan('code-prefix', 'missing-alignment'),
    ]
  }

  const colonIndex = resolution.colonIndex
  const startStep = firstGlyphStepAfter(resolution.blockText, alignment, colonIndex)
  const bodyEndStep = endStepForChar(alignment, resolution.pairEnd - 1)

  const body = buildPlannedInterval('diagnosis-body', startStep, bodyEndStep, timeSteps, margin)

  const prefixBoundary = codePrefixEndStep(resolution, alignment, timeSteps)
  const prefix =
    typeof prefixBoundary !== 'number'
      ? skippedPlan('code-prefix', prefixBoundary)
      : (buildPlannedInterval('code-prefix', startStep, prefixBoundary, timeSteps, margin) ??
        skippedPlan('code-prefix', 'missing-alignment'))

  const bodyPlan = dedupe([fullLine], body ?? skippedPlan('diagnosis-body', 'missing-alignment'))
  const prefixPlan = dedupe([fullLine, bodyPlan], prefix)

  return [fullLine, bodyPlan, prefixPlan]
}

/**
 * Check whether the first-pass CTC alignment is usable for a split.
 *
 * The alignment must be non-empty and its steps must be well-formed: every
 * offset and time step finite and non-negative, the step's time range inside
 * the line's `timeSteps`, and the offsets non-decreasing. A damaged alignment
 * is refused here rather than replaced by a proportion-of-length guess.
 */
function isAlignmentUsable(
  alignment: OCRDocumentBlockBinding['line']['alignment'],
  timeSteps: number,
): boolean {
  if (!Number.isFinite(timeSteps) || timeSteps <= 0 || alignment.length === 0) {
    return false
  }

  let previousOffset = -1
  for (const step of alignment) {
    if (!Number.isFinite(step.offset) || step.offset < 0) {
      return false
    }
    if (!Number.isFinite(step.length) || step.length < 0) {
      return false
    }
    if (!Number.isFinite(step.startStep) || !Number.isFinite(step.endStepExclusive)) {
      return false
    }
    if (step.startStep < 0 || step.endStepExclusive > timeSteps) {
      return false
    }
    if (step.endStepExclusive < step.startStep) {
      return false
    }
    if (step.offset < previousOffset) {
      return false
    }
    previousOffset = step.offset
  }

  return true
}

/** Build a planned interval from two alignment steps, or `null` when invalid. */
function buildPlannedInterval(
  id: DiagnosisLineRetryVariantId,
  startStep: number | null,
  endStep: number | null,
  timeSteps: number,
  margin: number,
): VariantPlan | null {
  if (startStep === null || endStep === null) {
    return null
  }
  if (startStep < 0 || endStep > timeSteps || endStep <= startStep) {
    return null
  }

  const start = clampFraction(startStep / timeSteps - margin)
  const end = clampFraction(endStep / timeSteps + margin)
  if (!(start < end)) {
    return null
  }

  return { id, kind: 'planned', start, end, reason: 'recognized', duplicateOf: null }
}

/** Mark a variant as a duplicate of an earlier interval, or keep it planned. */
function dedupe(existing: readonly VariantPlan[], candidate: VariantPlan): VariantPlan {
  if (candidate.kind !== 'planned') {
    return candidate
  }
  for (const plan of existing) {
    if (plan.kind !== 'planned' || plan.start === null || plan.end === null) {
      continue
    }
    if (plan.start === candidate.start && plan.end === candidate.end) {
      return {
        id: candidate.id,
        kind: 'duplicate',
        start: candidate.start,
        end: candidate.end,
        reason: 'duplicate-interval',
        duplicateOf: plan.id,
      }
    }
  }

  return candidate
}

/** Build a skipped plan. */
function skippedPlan(
  id: DiagnosisLineRetryVariantId,
  reason: DiagnosisLineRetryVariantReason,
): VariantPlan {
  return { id, kind: 'skipped', start: null, end: null, reason, duplicateOf: null }
}

/**
 * Exclusive end step of the `code-prefix` variant.
 *
 * The prefix reaches from the separator to the end of the third whitespace
 * token after it, or to the end of the matched pair when the pair ends earlier.
 * When there are not enough tokens the boundary is insufficient and the variant
 * is skipped instead of guessed.
 */
function codePrefixEndStep(
  resolution: SourceLineResolution,
  alignment: OCRDocumentBlockBinding['line']['alignment'],
  timeSteps: number,
): number | 'insufficient-tokens' | 'missing-alignment' {
  const colonIndex = resolution.colonIndex
  if (colonIndex === null) {
    return 'missing-alignment'
  }

  const tokens = whitespaceTokens(resolution.blockText, colonIndex + 1)
  const third = tokens[DIAGNOSIS_LINE_RETRY_PREFIX_TOKENS - 1]
  if (tokens.length < DIAGNOSIS_LINE_RETRY_PREFIX_TOKENS || third === undefined) {
    return 'insufficient-tokens'
  }

  const boundary = Math.min(third.end, resolution.pairEnd)
  const endStep = endStepForChar(alignment, boundary - 1)
  if (endStep === null || endStep < 0 || endStep > timeSteps) {
    return 'missing-alignment'
  }

  return endStep
}

/** Execute the plan against the reader results and shape the variant records. */
function buildVariants(
  plans: readonly VariantPlan[],
  resultById: ReadonlyMap<string, OCRLineSliceResult>,
): DiagnosisLineRetryVariant[] {
  const byId = new Map<DiagnosisLineRetryVariantId, DiagnosisLineRetryVariant>()

  for (const plan of plans) {
    if (plan.kind === 'skipped') {
      byId.set(plan.id, skippedVariant(plan))
      continue
    }

    if (plan.kind === 'duplicate') {
      const source = plan.duplicateOf === null ? undefined : byId.get(plan.duplicateOf)
      byId.set(plan.id, duplicateVariant(plan, source))
      continue
    }

    byId.set(plan.id, readVariant(plan, resultById.get(plan.id)))
  }

  return plans.map((plan) => {
    const variant = byId.get(plan.id)
    return variant ?? skippedVariant(plan)
  })
}

/** Shape a skipped variant. */
function skippedVariant(plan: VariantPlan): DiagnosisLineRetryVariant {
  return {
    id: plan.id,
    status: 'skipped',
    reason: plan.reason,
    coordinateSpace: 'original-image',
    inferenceAttempted: false,
    start: null,
    end: null,
    inputWidth: 0,
    inputHeight: 0,
    bounds: null,
    rotation: null,
    rawText: null,
    strictDiagnosticValue: null,
    observedCode: null,
    observedCodeStatus: 'absent',
    evidence: 'none',
  }
}

/** Shape a duplicate variant by copying the evidence of its source. */
function duplicateVariant(
  plan: VariantPlan,
  source: DiagnosisLineRetryVariant | undefined,
): DiagnosisLineRetryVariant {
  if (source === undefined) {
    return skippedVariant(plan)
  }

  // A duplicate reuses the evidence of an earlier variant but never runs a
  // second inference, so its own inference flag stays false.
  return {
    ...source,
    id: plan.id,
    status: 'duplicate',
    reason: 'duplicate-interval',
    inferenceAttempted: false,
  }
}

/** Evaluate one actually-read fragment. */
function readVariant(
  plan: VariantPlan,
  result: OCRLineSliceResult | undefined,
): DiagnosisLineRetryVariant {
  if (result === undefined) {
    return {
      id: plan.id,
      status: 'failed',
      reason: 'crop-failed',
      coordinateSpace: 'original-image',
      inferenceAttempted: false,
      start: plan.start,
      end: plan.end,
      inputWidth: 0,
      inputHeight: 0,
      bounds: null,
      rotation: null,
      rawText: null,
      strictDiagnosticValue: null,
      observedCode: null,
      observedCodeStatus: 'absent',
      evidence: 'none',
    }
  }

  if (result.refused) {
    return {
      id: plan.id,
      status: 'refused',
      reason: 'crop-refused',
      coordinateSpace: 'original-image',
      inferenceAttempted: false,
      start: plan.start,
      end: plan.end,
      inputWidth: result.inputWidth,
      inputHeight: result.inputHeight,
      bounds: result.bounds,
      rotation: result.rotation,
      rawText: null,
      strictDiagnosticValue: null,
      observedCode: null,
      observedCodeStatus: 'absent',
      evidence: 'none',
    }
  }

  if (!result.recognized || result.text === null) {
    return {
      id: plan.id,
      status: 'failed',
      reason: 'crop-failed',
      coordinateSpace: 'original-image',
      inferenceAttempted: result.inferenceAttempted,
      start: plan.start,
      end: plan.end,
      inputWidth: result.inputWidth,
      inputHeight: result.inputHeight,
      bounds: result.bounds,
      rotation: result.rotation,
      rawText: null,
      strictDiagnosticValue: null,
      observedCode: null,
      observedCodeStatus: 'absent',
      evidence: 'none',
    }
  }

  const observed = observeLeadingIcdCode(result.text)
  const strictDiagnosticValue =
    plan.id === 'code-prefix' ? null : extractAtrialFibrillationTypeFromText(result.text)
  const evidence = classifyEvidence(strictDiagnosticValue, observed.status, observed.code)

  return {
    id: plan.id,
    status: 'recognized',
    reason: 'recognized',
    coordinateSpace: 'original-image',
    inferenceAttempted: result.inferenceAttempted,
    start: plan.start,
    end: plan.end,
    inputWidth: result.inputWidth,
    inputHeight: result.inputHeight,
    bounds: result.bounds,
    rotation: result.rotation,
    rawText: result.text,
    strictDiagnosticValue,
    observedCode: observed.code,
    observedCodeStatus: observed.status,
    evidence,
  }
}

/**
 * Classify the completeness of one fragment's evidence.
 *
 * A fragment is `complete` only when its strictly extracted phrase itself opens
 * with a full canonical `I48.x` code that is exactly the code the fragment was
 * independently observed to show. A phrase without such a code, a phrase whose
 * own code differs from the observed one, a code without a phrase, or any
 * damaged or foreign code is `partial`; a fragment that shows neither is
 * `none`. The label describes the completeness of the observed evidence, not a
 * confirmed medical diagnosis.
 */
function classifyEvidence(
  strictDiagnosticValue: string | null,
  observedCodeStatus: AtrialFibrillationObservedCode,
  observedCode: string | null,
): DiagnosisLineRetryEvidenceStatus {
  if (
    strictDiagnosticValue !== null &&
    strictValueCarriesObservedI48Code(strictDiagnosticValue, observedCode)
  ) {
    return 'complete'
  }
  if (strictDiagnosticValue !== null || observedCodeStatus !== 'absent') {
    return 'partial'
  }
  return 'none'
}

/**
 * Check whether a strict phrase itself opens with the observed `I48.x` code.
 *
 * The phrase is read with the same {@link observeLeadingIcdCode} helper, so the
 * code it carries is normalized exactly like the fragment's own leading code. A
 * phrase that opens with no code, with a foreign code, or with a different
 * `I48.x` subtype does not match.
 */
function strictValueCarriesObservedI48Code(
  strictDiagnosticValue: string,
  observedCode: string | null,
): boolean {
  if (observedCode === null) {
    return false
  }

  const strict = observeLeadingIcdCode(strictDiagnosticValue)
  if (strict.status !== 'observed-i48' && strict.status !== 'normalizable-i48') {
    return false
  }

  return strict.code === observedCode
}

/**
 * Report whether the available positive observations contradict each other.
 *
 * The check only compares the codes and phrases the fragments actually showed,
 * so `false` means "no contradiction among the available positive
 * observations" rather than "the variants agree" or "the diagnosis is
 * confirmed". An experiment in which no fragment shows a full code or a strict
 * phrase is not a confirmation and stays `false` by construction.
 */
function detectDisagreement(variants: readonly DiagnosisLineRetryVariant[]): boolean {
  const phrases = new Set<string>()
  const codes = new Set<string>()
  for (const variant of variants) {
    if (variant.status !== 'recognized') {
      continue
    }
    if (variant.strictDiagnosticValue !== null) {
      phrases.add(variant.strictDiagnosticValue)
    }
    if (variant.observedCode !== null) {
      codes.add(variant.observedCode)
    }
  }

  return phrases.size > 1 || codes.size > 1
}

/** Find every direct occurrence of the pair inside one block's text. */
function findPairOccurrences(
  text: string,
  firstToken: string,
  secondToken: string,
): PairOccurrence[] {
  const spans = tokenizeWithOffsets(text)
  const occurrences: PairOccurrence[] = []

  for (let index = 0; index < spans.length - 1; index += 1) {
    const first = spans[index]
    const second = spans[index + 1]
    if (first === undefined || second === undefined) {
      continue
    }
    if (first.normalized !== firstToken || second.normalized !== secondToken) {
      continue
    }
    if (!/^\s*$/u.test(text.slice(first.end, second.start))) {
      continue
    }
    occurrences.push({ start: first.start, end: second.end })
  }

  return occurrences
}

/** Tokenize a block's raw text into normalized words with their UTF-16 offsets. */
function tokenizeWithOffsets(text: string): WordSpan[] {
  const spans: WordSpan[] = []
  let index = 0

  while (index < text.length) {
    const character = text[index]
    if (character === undefined || !/[\p{L}\p{N}]/u.test(character)) {
      index += 1
      continue
    }

    const start = index
    while (index < text.length) {
      const next = text[index]
      if (next === undefined || !/[\p{L}\p{N}]/u.test(next)) {
        break
      }
      index += 1
    }

    const raw = text.slice(start, index)
    spans.push({ raw, normalized: normalizeDiagnosisWord(raw), start, end: index })
  }

  return spans
}

/** Return the whitespace-delimited tokens at or after an offset. */
function whitespaceTokens(text: string, fromOffset: number): PairOccurrence[] {
  const tokens: PairOccurrence[] = []
  let index = fromOffset

  while (index < text.length) {
    while (index < text.length && /\s/u.test(text[index] ?? '')) {
      index += 1
    }
    if (index >= text.length) {
      break
    }
    const start = index
    while (index < text.length && !/\s/u.test(text[index] ?? '')) {
      index += 1
    }
    tokens.push({ start, end: index })
  }

  return tokens
}

/**
 * Start step of the first glyph after the separator.
 *
 * The separator colon itself may or may not be an emitted glyph. The start of
 * the body is the first non-whitespace raw UTF-16 offset after the colon, and
 * the function only returns a step when the alignment actually covers that
 * offset. When the first observed glyph has no alignment step the split is
 * refused (`null`) instead of silently starting at a later glyph and cutting
 * part of the code off.
 */
function firstGlyphStepAfter(
  text: string,
  alignment: OCRDocumentBlockBinding['line']['alignment'],
  colonIndex: number,
): number | null {
  let offset = colonIndex + 1
  while (offset < text.length && /\s/u.test(text[offset] ?? '')) {
    offset += 1
  }
  if (offset >= text.length) {
    return null
  }

  for (const step of alignment) {
    if (offset >= step.offset && offset < step.offset + step.length) {
      return step.startStep
    }
  }

  return null
}

/** Exclusive end step of the alignment glyph covering a character. */
function endStepForChar(
  alignment: OCRDocumentBlockBinding['line']['alignment'],
  charIndex: number,
): number | null {
  for (const step of alignment) {
    if (charIndex >= step.offset && charIndex < step.offset + step.length) {
      return step.endStepExclusive
    }
  }

  return null
}

/** Fixed margin of a split variant, in fractions of the line's baseline length. */
function computeMargin(geometry: OCRDocumentBlockBinding['line']['geometry']): number {
  const rotated = geometry.rotated === true && geometry.rotation !== undefined
  const length = rotated ? geometry.rotation.length : geometry.width
  const thickness = rotated ? geometry.rotation.thickness : geometry.height

  if (!Number.isFinite(length) || length <= 0 || !Number.isFinite(thickness) || thickness < 0) {
    return 0
  }

  return (DIAGNOSIS_LINE_RETRY_MARGIN_THICKNESS * thickness) / length
}

/** Clamp a fraction into the `[0, 1]` range. */
function clampFraction(value: number): number {
  return Math.min(1, Math.max(0, value))
}

/**
 * Map the mapped document block onto the diagnostic source-geometry shape.
 *
 * The geometry is taken from the block the binding already points at, so it is
 * reported in original-image pixels — the same coordinate system as the slice
 * geometry the reader returns — and never from the working-image binding, whose
 * extents are used only for the interval and margin fractions. A block without
 * coordinates yields `null` rather than a fabricated box.
 */
function toSourceGeometry(
  block: OCRDocument['blocks'][number],
): DiagnosisLineRetrySourceGeometry | null {
  const bounds = block.bounds
  if (bounds === undefined) {
    return null
  }
  const rotation = block.rotation
  return {
    coordinateSpace: 'original-image',
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    rotated: rotation !== undefined,
    rotation: rotation
      ? {
          angle: rotation.angle,
          length: rotation.length,
          thickness: rotation.thickness,
        }
      : null,
  }
}

/**
 * Match the reader results to the requests, or report an inconsistent response.
 *
 * Every request must be answered exactly once by a result carrying the same
 * identifier and the same block. A result for an unknown or repeated identifier,
 * a missing result or a result attributed to another block makes the whole
 * response unusable, so the experiment is reported as a technical error instead
 * of a successfully measured one.
 */
function matchReaderResults(
  requests: readonly OCRLineSliceRequest[],
  results: readonly OCRLineSliceResult[],
): ReadonlyMap<string, OCRLineSliceResult> | null {
  const requestIds = new Set(requests.map((request) => request.id))
  const byId = new Map<string, OCRLineSliceResult>()

  for (const result of results) {
    if (!requestIds.has(result.id) || byId.has(result.id)) {
      return null
    }
    byId.set(result.id, result)
  }

  for (const request of requests) {
    const result = byId.get(request.id)
    if (result === undefined || result.blockId !== request.blockId) {
      return null
    }
  }

  return byId
}

/** Build an error record whose inference count is unknown. */
function errorRecord(startedAt: string, durationMs: number): DiagnosisLineRetryRecord {
  return { ...terminalRecord('error', 'error', startedAt, durationMs), inferenceCount: null }
}

/** Build a record that carries no plan and no evidence. */
function terminalRecord(
  status: DiagnosisLineRetryStatus,
  reason: DiagnosisLineRetryReason,
  startedAt: string,
  durationMs: number,
): DiagnosisLineRetryRecord {
  return {
    schemaVersion: DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
    status,
    reason,
    selectedBlockId: null,
    firstPassText: null,
    firstPassOutcome: null,
    sourceGeometry: null,
    margin: null,
    variants: [],
    disagreement: false,
    requestedCount: 0,
    inferenceCount: 0,
    skippedCount: 0,
    startedAt,
    durationMs,
  }
}
