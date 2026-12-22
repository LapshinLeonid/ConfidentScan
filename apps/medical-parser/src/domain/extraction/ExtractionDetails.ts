import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'

/**
 * Medical extraction detail types shared by the extraction domain and the
 * diagnostic report.
 *
 * The records describe how a field value was obtained — the recognized
 * signature, the source fragment, the full-name and medical-history cleanup and
 * the diagnosis candidates with their ICD-10 prefix restoration — without
 * repeating the final value or copying the whole OCR document. They belong to
 * the extraction domain and are re-exported from the diagnostic model so the
 * report and the extraction keep a single source of truth.
 */

/**
 * A token removed from a recognized full name together with the reason.
 *
 * The pair makes a cleanup decision explainable: the token is the recognized
 * word that was dropped, and the reason is why the cleanup dropped it. Keeping
 * the reason per token lets a report tell two different cleanup rules apart even
 * when they fire on the same value.
 */
export interface RemovedFullNameToken {
  /** Recognized token that was removed from the value. */
  readonly token: string

  /** Reason the cleanup removed the token. */
  readonly reason: string
}

/**
 * Detail of the full-name cleanup.
 *
 * The cleanup never rewrites a recognized letter inside a name component; it
 * only drops whole stray tokens. Recording the recognized value next to the
 * removed tokens lets a report show exactly which characters were dropped and
 * why, so a value that looks wrong can be traced to either the recognition or
 * the cleanup. The cleaned value is not repeated here: it is the field-level
 * value.
 */
export interface FullNameCleanupDiagnostics {
  /** Value as it was recognized, before the cleanup. */
  readonly recognizedValue: string

  /** Tokens the cleanup removed, in the order they appeared in the value. */
  readonly removedTokens: readonly RemovedFullNameToken[]
}

/**
 * One fragment the medical-history cleanup dropped from the tail of a section.
 *
 * The record keeps the whole decision: which rule fired, the reading order of
 * the source line, the identifiers of the source blocks, the removed fragment
 * itself and the geometric evidence the rule was based on. A report can
 * therefore show exactly what was removed and why, without the recognized
 * section text being shortened.
 */
export interface RemovedMedicalHistoryFragment {
  /** Which cleanup rule removed the fragment. */
  readonly type: 'clock-line' | 'detached-ui-run'

  /** Reading-order position of the source line, or `null` when unknown. */
  readonly lineOrder: number | null

  /** Identifiers of the source blocks the fragment was taken from. */
  readonly blockIds: readonly string[]

  /** Removed fragment text, exactly as recognized. */
  readonly text: string

  /**
   * Fraction of each source block's area that fell under the fitted band.
   *
   * One value per block of {@link RemovedMedicalHistoryFragment.blockIds}, in
   * the same order, so the geometric evidence of the removal is reproducible.
   */
  readonly coverage: readonly number[]

  /** Lowest recognition confidence of the fragment blocks, or `null`. */
  readonly confidence: number | null

  /** Horizontal gap that separated the fragment, or `null`. */
  readonly gap: number | null

  /** Gap threshold the separation was measured against, or `null`. */
  readonly threshold: number | null

  /** Human-readable reason the fragment was removed. */
  readonly reason: string
}

/**
 * Detail of the medical-history tail cleanup.
 *
 * The cleanup only drops a fragment that the fitted bottom-interface band and
 * the source geometry together confirm; the full section text is left in the
 * field-level source fragment. Every removed fragment is recorded so a report
 * can explain why the value is shorter than the section.
 */
export interface MedicalHistoryCleanupDiagnostics {
  /** Fragments the cleanup removed, in the order they were dropped. */
  readonly removedFragments: readonly RemovedMedicalHistoryFragment[]

  /**
   * Candidates the cleanup inspected and rejected, with the reason.
   *
   * Recorded only when the cleanup ran against a usable band and considered a
   * concrete tail candidate that no rule accepted, so a reader can tell an
   * untouched value apart from a candidate that was examined and turned down.
   */
  readonly rejectedFragments: readonly RejectedMedicalHistoryFragment[]
}

/**
 * A tail candidate the medical-history cleanup inspected and rejected.
 *
 * The record keeps which rule inspected the candidate and why the candidate was
 * turned down, so a value that was left untouched can be explained without the
 * report claiming a removal happened. No recognized section text is repeated
 * here: the removed-fragment record carries the text of an actual removal.
 */
export interface RejectedMedicalHistoryFragment {
  /** Which cleanup rule inspected the candidate. */
  readonly type: 'clock-line' | 'detached-ui-run'

  /** Reading-order position of the inspected line, or `null` when unknown. */
  readonly lineOrder: number | null

  /** Human-readable reason the candidate was rejected. */
  readonly reason: string
}

/** Actual outcome of the diagnosis extractor; error is reserved for a thrown extractor. */
export type DiagnosisExtractionOutcome =
  'extracted' | 'missing-section' | 'no-term' | 'negated' | 'ambiguous' | 'error'

/**
 * Detail of the diagnosis (atrial fibrillation) extraction.
 *
 * The payload walks the extraction stage by stage, so a lost or wrong wording
 * can be attributed to a concrete step: the text after folding physical line
 * breaks into logical diagnostic lines, the candidate wordings that were
 * formed and the candidate chosen before normalization. When no value could be
 * produced, `selectedCandidate` stays `null` and the reason is the field-level
 * missing reason. The raw section text and the final value are not repeated
 * here: they are the field-level source fragment and value.
 */
export interface DiagnosisExtractionDiagnostics {
  readonly outcome: DiagnosisExtractionOutcome

  /** Text after folding physical line breaks into logical diagnostic lines. */
  readonly mergedText: string | null

  /** Candidate wordings formed from the merged text, before normalization. */
  readonly candidates: readonly string[]

  /** Candidate chosen before normalization, or `null` when none was chosen. */
  readonly selectedCandidate: string | null

  /**
   * Outcome of normalizing the leading ICD-10 code of the chosen candidate, or
   * `null` when no candidate was chosen.
   *
   * A detected but not normalized prefix (for example `48 2`) means the code
   * could not be restored without guessing, which the report surfaces as a
   * warning instead of silently completing the code.
   */
  readonly codeRestoration: DiagnosisCodeRestorationDiagnostics | null
}

/**
 * Detail of the leading ICD-10 code normalization of a diagnosis.
 *
 * `detected` tells whether the chosen candidate opened with a code-like prefix
 * and `normalized` whether that prefix is in its canonical `I48.x` form after
 * normalization (either it was already canonical or it was rewritten from a
 * damaged glyph such as `148 2`). A detected but not normalized prefix means
 * the leading letter could not be recovered from the recognized glyphs.
 */
export interface DiagnosisCodeRestorationDiagnostics {
  /** Whether the chosen candidate opened with a code-like prefix. */
  readonly detected: boolean

  /** Whether that prefix is in its canonical ICD-10 form after normalization. */
  readonly normalized: boolean

  /**
   * How the canonical code was obtained, when it was restored.
   *
   * Absent for the regular normalization; set to `ocr-prefix-retry` when the
   * leading glyph was recovered only by re-reading the prefix from bounded
   * crops of the same working image.
   */
  readonly origin?: 'ocr-prefix-retry'

  /**
   * Bounded prefix re-recognition evidence backing an `ocr-prefix-retry`
   * restoration, or absent for the regular normalization.
   */
  readonly evidence?: DiagnosisPrefixRetryEvidence
}
