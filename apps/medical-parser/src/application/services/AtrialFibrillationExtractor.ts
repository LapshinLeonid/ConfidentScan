import type { DiagnosisExtractionOutcome } from '@/domain/diagnostics/DiagnosticReport.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import { isTextLine, type TextLine } from '@/domain/document/TextLine.ts'
import { normalizeCaption } from '@/domain/document/sectionCaptions.ts'
import { lineEvidence, sectionEvidence } from '@/application/services/FieldExtractionShared.ts'
import type { FieldEvidence, FieldWarning } from '@/domain/extraction/index.ts'
import {
  assessDiagnosisPrefixRetry,
  type DiagnosisPrefixRetryEvidence,
} from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'

/** Section that holds the atrial fibrillation wording in a discharge. */
export const ATRIAL_FIBRILLATION_SECTION_TYPE = 'diagnosis'

/**
 * Word stems that identify an atrial arrhythmia mention.
 *
 * Each entry is a sequence of consecutive word stems. A stem is compared as a
 * prefix of a normalized word, so a single entry matches every inflected form
 * of the phrase (`фибрилляция`, `фибрилляции`, `фибрилляцией`, …) without
 * enumerating them. Both words of a phrase must be present, which keeps a
 * `фибрилляция` or `трепетание` of another chamber (for example ventricular
 * fibrillation or flutter) from being accepted.
 */
export const ATRIAL_FIBRILLATION_TERMS: readonly (readonly string[])[] = [
  ['фибрилляц', 'предсерд'],
  ['мерцательн', 'аритми'],
  ['мерцани', 'предсерд'],
  ['трепетан', 'предсерд'],
]

/**
 * Abbreviations that, as standalone words, denote atrial fibrillation.
 *
 * `ФП` stands for fibrillation of the atria and `МА` for the historical
 * Russian synonym «мерцательная аритмия». They are matched only as whole
 * words so that a short abbreviation is not found inside a longer term.
 */
export const ATRIAL_FIBRILLATION_ABBREVIATIONS: readonly string[] = ['фп', 'ма']

/**
 * Leading diagnostic labels that introduce a diagnosis but are not part of it.
 *
 * A discharge often prefixes the wording with a service caption such as
 * `Основное заболевание:` or `Клинический диагноз:`. The caption carries no
 * clinical content, so it is removed from the returned value to keep the field
 * free of a service prefix. Each entry is compared after
 * {@link normalizeCaption}, which folds OCR homoglyphs and punctuation, so a
 * slightly misrecognized caption is still recognized.
 */
const DIAGNOSTIC_LABELS: readonly string[] = [
  'основное заболевание',
  'основной диагноз',
  'основное',
  'основной',
  'клинический диагноз',
  'заключительный клинический диагноз',
  'заключительный диагноз',
  'диагноз',
  'сопутствующее заболевание',
  'сопутствующий диагноз',
  'сопутствующий',
]

/** Characters that separate a leading diagnostic label from its value. */
const LABEL_SEPARATOR = /[:：]/u

/**
 * Delimiters that split the diagnosis into independent formulations.
 *
 * Line breaks and semicolons always separate formulations. A period separates
 * them only when it ends a sentence (followed by whitespace or the end of the
 * text) and is not part of a dotted abbreviation such as `Ф. П.`, so both the
 * period inside an ICD-10 code like `I48.0` and the periods of an abbreviation
 * are preserved.
 */
const DIAGNOSIS_SEGMENT_DELIMITERS = /[\n;]+|\.(?!\s*\p{L}(?=[.\s]|$))(?=\s|$)/u

/**
 * Matches a dotted abbreviation that closes the text, such as `Ф.П.` or
 * `Ф. П.`.
 *
 * The closing period is part of the abbreviation rather than a sentence
 * boundary, so the sentence delimiter consumes it and {@link buildClauses}
 * restores it on the last clause. A period that is followed by more text is a
 * genuine sentence boundary and is left consumed, so an abbreviation in the
 * middle of a text is never merged with the next sentence.
 */
const CLOSING_ABBREVIATION = /\p{L}\.\s*\p{L}\.\s*$/u

/** Words that negate the arrhythmia when they precede it. */
const LEADING_NEGATION_WORDS = new Set(['не', 'нет', 'без'])

/**
 * Words that negate the arrhythmia when they follow it.
 *
 * `без` is deliberately absent: `без фибрилляции предсердий` means the
 * arrhythmia is absent, whereas `фибрилляция предсердий без тахисистолии`
 * describes a present arrhythmia that merely lacks tachycardia.
 */
const TRAILING_NEGATION_WORDS = new Set(['не', 'нет'])

/** Word stems that negate the presence of the arrhythmia. */
const NEGATION_STEMS: readonly string[] = ['отсутств', 'отриц', 'исключ']

/** How many neighbouring words on each side are inspected for a negation. */
const NEGATION_WINDOW = 2

/**
 * Word stems that introduce a modifier of the arrhythmia formulation.
 *
 * A clause that follows the mention is only appended when every one of its
 * words is one of these stems (for example `пароксизмальная форма`,
 * `тахисистолический вариант` or `впервые выявленная`). Requiring the whole
 * clause to be modifier vocabulary — rather than merely containing a stem —
 * keeps an unrelated diagnosis placed next to the mention, such as
 * `гипертоническая болезнь` or `впервые выявленная анемия`, from being
 * appended.
 */
const MODIFIER_STEMS: readonly string[] = [
  'форма',
  'вариант',
  'пароксизм',
  'тахисистол',
  'нормосистол',
  'брадисистол',
  'приступообразн',
  'непрерывн',
  'персистир',
  'впервые',
  'выявлен',
  'постоянн',
]

/**
 * Function words that may appear inside a modifier clause.
 *
 * They carry no clinical meaning on their own, so they are allowed in a
 * continuation (`пароксизмальная форма с тахисистолией`) without being
 * treated as the modifier itself.
 */
const MODIFIER_STOP_WORDS = new Set(['с', 'со', 'и', 'или', 'а', 'но'])

/** A comma-separated clause of a diagnosis together with its source segment. */
interface DiagnosisClause {
  /** Index of the segment (line, sentence) the clause belongs to. */
  readonly segment: number

  /** Text of the clause with collapsed whitespace and trimmed edges. */
  readonly text: string
}

/** A normalized word of the diagnosis together with its source clause. */
interface DiagnosisToken {
  /** Normalized word used for matching. */
  readonly normalized: string

  /** Index of the clause the word came from. */
  readonly clause: number
}

/** A detected atrial fibrillation mention, expressed as a token range. */
interface TermMatch {
  /** Index of the first token of the mention. */
  readonly start: number

  /** Index of the last token of the mention. */
  readonly end: number
}

/**
 * A formed diagnosis candidate in both its raw and normalized form.
 *
 * `raw` is the wording after a leading diagnostic label is stripped but before
 * the ICD-10 code is normalized, so it is the candidate a reader would compare
 * with the document; `normalized` is the same wording with a canonical
 * leading ICD-10 code, which is what the extractor returns.
 */
interface DiagnosisCandidate {
  /** Candidate wording before normalization. */
  readonly raw: string

  /** Candidate wording after normalization. */
  readonly normalized: string

  /** Whether the wording opened with a code-like prefix such as `48 2`. */
  readonly codeDetected: boolean

  /** Whether that prefix is in its canonical ICD-10 form after normalization. */
  readonly codeNormalized: boolean
}

/**
 * Outcome of normalizing the leading ICD-10 code of a chosen candidate.
 *
 * `detected` tells whether the candidate opened with a code-like prefix (a
 * proper code such as `I48.2` or a damaged one such as `48 2`) and `normalized`
 * whether that prefix is in its canonical `I48.x` form after normalization
 * (either it was already canonical or it was rewritten from a damaged glyph
 * such as `148 2`). A detected but not normalized prefix means the leading
 * letter could not be recovered from the recognized glyphs, so the code is
 * reported as not restored rather than guessed.
 */
export interface AtrialFibrillationCodeRestoration {
  /** Whether the chosen candidate opened with a code-like prefix. */
  readonly detected: boolean

  /** Whether that prefix is in its canonical ICD-10 form after normalization. */
  readonly normalized: boolean

  /**
   * How the canonical code was obtained, when it was restored.
   *
   * Absent for the regular normalization (an already canonical code or a
   * damaged one whose leading glyph the text alone could fix); set to
   * `ocr-prefix-retry` when the leading glyph was recovered only by re-reading
   * the prefix from bounded crops of the same working image.
   */
  readonly origin?: AtrialFibrillationCodeRestorationOrigin

  /**
   * Bounded prefix re-recognition evidence backing an `ocr-prefix-retry`
   * restoration, or absent for the regular normalization.
   */
  readonly evidence?: DiagnosisPrefixRetryEvidence
}

/** Source of a canonical ICD-10 code in an atrial-fibrillation diagnosis. */
export type AtrialFibrillationCodeRestorationOrigin = 'ocr-prefix-retry'

/**
 * Extract the atrial fibrillation wording from a diagnosis section text.
 *
 * Physical OCR line breaks are first folded into logical diagnostic lines, so a
 * formulation wrapped over several lines (for example a leading ICD-10 code and
 * a form name on the previous line) is kept whole. The folded text is then
 * split into independent formulations (on line breaks, semicolons and
 * sentence-ending periods) and into clauses (on commas). Every clause is
 * normalized with the same OCR-tolerant folding used for section captions and
 * scanned for an atrial fibrillation term.
 *
 * The returned value covers only the clause that mentions the arrhythmia plus
 * the modifier clauses that follow it (for example `, пароксизмальная форма`),
 * so an unrelated diagnosis placed next to it on the same line is not
 * included. When no clause mentions the arrhythmia, or when every mention is
 * negated (for example `фибрилляция предсердий не выявлена`), the result is
 * `null`. When several distinct formulations compete, the result is also
 * `null`, so an ambiguous diagnosis never produces a guessed value.
 *
 * The wording is returned as it appears in the document with whitespace
 * collapsed and the trailing sentence period trimmed, since that period is
 * used as a formulation delimiter. The only exception is a leading ICD-10
 * code, which is normalized to its canonical `I48.x` form so that OCR
 * substitutions in the code (for example `148 2` for `I48.2`) do not leak into
 * the value; the rest of the wording is never replaced by a medical classifier.
 *
 * Args:
 *   diagnosisText: Body text of the «Заключительный клинический диагноз»
 *     section.
 *
 * Returns:
 *   The atrial fibrillation wording, or `null` when it is absent, negated or
 *   ambiguous.
 */
export function extractAtrialFibrillationTypeFromText(diagnosisText: string): string | null {
  return analyzeAtrialFibrillationType(diagnosisText).value
}

/**
 * Stage-by-stage trace of an atrial fibrillation extraction.
 *
 * The record exposes the intermediate products of
 * {@link extractAtrialFibrillationTypeFromText}, so a diagnostic report can
 * attribute a lost or wrong wording to a concrete step without re-running the
 * extraction: the text after folding physical line breaks, the candidate
 * wordings that were formed, the candidate chosen before normalization and the
 * final value after normalization.
 */
interface AtrialFibrillationExtractionTrace {
  readonly outcome: Exclude<DiagnosisExtractionOutcome, 'missing-section' | 'error'>

  /**
   * Diagnosis text after folding physical line breaks into logical lines.
   *
   * Logical lines are still separated by `\n`, so the merge result can be
   * compared with the raw section text.
   */
  readonly mergedText: string

  /** Candidate wordings formed from the merged text, before normalization. */
  readonly candidates: readonly string[]

  /** Candidate chosen before normalization, or `null` when none was chosen. */
  readonly selectedCandidate: string | null

  /** Final value after normalization, or `null` when none was produced. */
  readonly value: string | null

  /** Outcome of normalizing the leading ICD-10 code, or `null` when none was chosen. */
  readonly codeRestoration: AtrialFibrillationCodeRestoration | null
}

/**
 * Run the atrial fibrillation extraction and return its intermediate products.
 *
 * The function is the single extraction path: it produces exactly the value of
 * {@link extractAtrialFibrillationTypeFromText} and additionally records the
 * merged text, the formed candidates and the chosen candidate, so the trace can
 * never drift from the value.
 *
 * Args:
 *   diagnosisText: Body text of the diagnosis section.
 *
 * Returns:
 *   The extraction trace of the diagnosis text.
 */
function analyzeAtrialFibrillationType(diagnosisText: string): AtrialFibrillationExtractionTrace {
  const mergedText = mergeContinuationLines(diagnosisText)
  const clauses = buildClauses(mergedText)
  if (clauses.length === 0) {
    return {
      outcome: 'no-term',
      mergedText,
      candidates: [],
      selectedCandidate: null,
      value: null,
      codeRestoration: null,
    }
  }

  const tokens = tokenizeClauses(clauses)
  const matches = findTermMatches(tokens)
  if (matches.length === 0) {
    return {
      outcome: 'no-term',
      mergedText,
      candidates: [],
      selectedCandidate: null,
      value: null,
      codeRestoration: null,
    }
  }

  const candidates = new Map<string, DiagnosisCandidate>()
  let positiveMatches = 0
  for (const match of matches) {
    if (isNegated(tokens, match)) {
      continue
    }

    positiveMatches += 1
    const candidate = buildCandidate(clauses, tokens, match)
    if (candidate !== null) {
      candidates.set(normalizeCaption(candidate.normalized), candidate)
    }
  }

  const formed = [...candidates.values()]
  const candidateTexts = formed.map((candidate) => candidate.raw)

  if (formed.length !== 1) {
    return {
      outcome: positiveMatches === 0 ? 'negated' : 'ambiguous',
      mergedText,
      candidates: candidateTexts,
      selectedCandidate: null,
      value: null,
      codeRestoration: null,
    }
  }

  const only = formed[0]
  if (only === undefined) {
    return {
      outcome: positiveMatches === 0 ? 'negated' : 'ambiguous',
      mergedText,
      candidates: candidateTexts,
      selectedCandidate: null,
      value: null,
      codeRestoration: null,
    }
  }

  return {
    outcome: 'extracted',
    mergedText,
    candidates: candidateTexts,
    selectedCandidate: only.raw,
    value: only.normalized,
    codeRestoration: { detected: only.codeDetected, normalized: only.codeNormalized },
  }
}

/**
 * Extract the atrial fibrillation wording from analyzed document sections.
 *
 * The section that holds the «Заключительный клинический диагноз» is located
 * by its type and its body is delegated to
 * {@link extractAtrialFibrillationTypeFromText}. A document without that
 * section yields `null`; the wording is never reconstructed from neighbouring
 * sections.
 *
 * Args:
 *   sections: Sections produced by the document-structure analysis.
 *
 * Returns:
 *   The atrial fibrillation wording, or `null` when it is absent, negated or
 *   ambiguous.
 */
export function extractAtrialFibrillationType(sections: readonly DocumentSection[]): string | null {
  const section = sections.find((candidate) => candidate.type === ATRIAL_FIBRILLATION_SECTION_TYPE)
  if (section === undefined) {
    return null
  }

  return extractAtrialFibrillationTypeFromText(section.text)
}

/**
 * Detailed outcome of extracting the atrial fibrillation wording.
 *
 * The record pairs the produced value with the diagnosis section text it was
 * read from and a reason when no value could be produced, so a diagnostic
 * report can explain an absent or ambiguous wording.
 */
export interface AtrialFibrillationExtractionDetail {
  readonly outcome: DiagnosisExtractionOutcome

  /** Extracted wording, or `null` when it could not be extracted. */
  readonly value: string | null

  /** Text of the diagnosis section the value was read from, or `null`. */
  readonly sourceText: string | null

  /** Reason no value was produced, or `null` when a value was extracted. */
  readonly missingReason: string | null

  /** Diagnosis text after folding physical line breaks, or `null`. */
  readonly mergedText: string | null

  /** Candidate wordings formed from the merged text, before normalization. */
  readonly candidates: readonly string[]

  /** Candidate chosen before normalization, or `null` when none was chosen. */
  readonly selectedCandidate: string | null

  /** Outcome of normalizing the leading ICD-10 code, or `null` when none was chosen. */
  readonly codeRestoration: AtrialFibrillationCodeRestoration | null

  /** Typed warnings attached to the extraction; empty when there are none. */
  readonly warnings: readonly FieldWarning[]

  /** Real source references backing the extraction; empty when none exist. */
  readonly evidence: readonly FieldEvidence[]
}

/**
 * Describe how the atrial fibrillation wording is extracted from the sections.
 *
 * The function produces the same value as
 * {@link extractAtrialFibrillationType} together with the diagnosis section text
 * and a reason for a missing value, so a diagnostic report can tell a missing
 * diagnosis section apart from a section without an unambiguous mention.
 *
 * Args:
 *   sections: Sections produced by the document-structure analysis.
 *   lines: Layout lines reconstructed from the OCR blocks. When provided, a
 *     chosen candidate whose leading ICD-10 letter could not be recovered from
 *     the text alone may be restored from the bounded prefix-retry evidence of
 *     the single matching line; when omitted, only the recognized text is used.
 *
 * Returns:
 *   An {@link AtrialFibrillationExtractionDetail} describing the extraction.
 */
export function describeAtrialFibrillationExtraction(
  sections: readonly DocumentSection[],
  lines: readonly TextLine[] = [],
): AtrialFibrillationExtractionDetail {
  const section = sections.find((candidate) => candidate.type === ATRIAL_FIBRILLATION_SECTION_TYPE)

  if (section === undefined) {
    return {
      outcome: 'missing-section',
      value: null,
      sourceText: null,
      missingReason: 'Раздел «Заключительный клинический диагноз» не найден',
      mergedText: null,
      candidates: [],
      selectedCandidate: null,
      codeRestoration: null,
      warnings: [],
      evidence: [],
    }
  }

  const trace = analyzeAtrialFibrillationType(section.text)
  const sourceText = section.text.trim().length > 0 ? section.text : null
  const warnings = codeRestorationWarnings(trace.codeRestoration)

  if (trace.value === null) {
    return {
      outcome: trace.outcome,
      value: null,
      sourceText,
      missingReason: 'В разделе диагноза не найдено однозначного упоминания фибрилляции предсердий',
      mergedText: trace.mergedText,
      candidates: trace.candidates,
      selectedCandidate: trace.selectedCandidate,
      codeRestoration: trace.codeRestoration,
      warnings,
      evidence: [sectionEvidence(section)],
    }
  }

  const restored = restorePrefixFromEvidence(sections, lines, trace)
  if (restored !== null) {
    return {
      outcome: trace.outcome,
      value: restored.value,
      sourceText,
      missingReason: null,
      mergedText: trace.mergedText,
      candidates: trace.candidates,
      selectedCandidate: trace.selectedCandidate,
      codeRestoration: restored.codeRestoration,
      warnings: codeRestorationWarnings(restored.codeRestoration),
      evidence: [
        sectionEvidence(section),
        ...(restored.line ? [lineEvidence(restored.line, ATRIAL_FIBRILLATION_SECTION_TYPE)] : []),
      ],
    }
  }

  return {
    outcome: trace.outcome,
    value: trace.value,
    sourceText,
    missingReason: null,
    mergedText: trace.mergedText,
    candidates: trace.candidates,
    selectedCandidate: trace.selectedCandidate,
    codeRestoration: trace.codeRestoration,
    warnings,
    evidence: [sectionEvidence(section)],
  }
}

/**
 * Build the warning of a detected but unrestored ICD-10 prefix.
 *
 * A prefix that opened the chosen candidate but could not be brought to its
 * canonical `I48.x` form is reported as a warning rather than silently
 * completed or dropped, so a consumer knows the code was not fully recognized
 * even though the wording itself was accepted.
 */
function codeRestorationWarnings(
  restoration: AtrialFibrillationCodeRestoration | null,
): FieldWarning[] {
  if (restoration !== null && restoration.detected && !restoration.normalized) {
    return [
      {
        code: 'icd-prefix-not-restored',
        message: 'Ведущий код МКБ-10 распознан не полностью и не восстановлен',
      },
    ]
  }

  return []
}

/** Status of the diagnostic-only atrial fibrillation recovery probe. */
export type RecoveryStatus =
  'not-applicable' | 'no-candidate' | 'blocked' | 'ambiguous' | 'candidate-only'

/**
 * Stable reason codes for a {@link DiagnosisRecoveryProbeResult}.
 *
 * The union is fixed so a report can branch on the reason without parsing the
 * free-form text. `candidate-formed` is the only reason that accompanies a
 * non-null `candidate`; every other reason leaves the candidate unset.
 */
export type RecoveryReason =
  | 'missing-diagnosis-section'
  | 'multiple-diagnosis-sections'
  | 'empty-diagnosis-section'
  | 'untitled-diagnosis-section'
  | 'strict-outcome-not-no-term'
  | 'no-fuzzy-pair'
  | 'negated'
  | 'uncertain'
  | 'competing-spans'
  | 'candidate-formed'

/**
 * How far the leading ICD-10 code of a recovery candidate could be read.
 *
 * `observed-i48` means the wording already opened with a canonical `I48.x`
 * code; `normalizable-i48` means the existing {@link normalizeLeadingIcdCode}
 * step (without any added repair) rewrote a damaged prefix into that canonical
 * form; `other-complete-code` means the wording opened with a complete code of
 * another category, which contradicts an atrial fibrillation diagnosis;
 * `unresolved` means a code-like prefix was present but its glyphs or subtype
 * could not be read. Only a feature of the recognized text is reported, never
 * a reconstructed code.
 */
export type RecoveryCodeEvidence =
  'observed-i48' | 'normalizable-i48' | 'other-complete-code' | 'unresolved'

/** Diagnostic evidence for one fuzzily matched term pair. */
export interface RecoveryMatch {
  /** Normalized words of the clause that formed the pair. */
  readonly tokens: readonly [string, string]

  /** Dictionary stem pair the words were compared against. */
  readonly stems: readonly [string, string]

  /** Per-word edit distances of the matched pair. */
  readonly distances: readonly [number, number]

  /** Index of the clause the pair was found in. */
  readonly clauseIndex: number
}

/**
 * Result of the diagnostic-only fuzzy recovery probe.
 *
 * The record is a local Medical Parser contract, not a domain
 * {@link DiagnosisExtractionOutcome} extension. It never carries a confirmed
 * medical value: a `candidate-only` result is a potentially related OCR
 * fragment of a dictionary term, not a diagnosis and not a probability. The
 * strict extraction keeps priority, so `strictOutcome` always reports what the
 * production analyzer produced and the recovery only runs on `no-term`.
 */
export interface DiagnosisRecoveryProbeResult {
  readonly status: RecoveryStatus
  readonly reason: RecoveryReason
  readonly strictOutcome: DiagnosisExtractionOutcome
  readonly candidate: string | null
  readonly matches: readonly RecoveryMatch[]
  readonly codeEvidence: RecoveryCodeEvidence | null
}

/** Minimum length a dictionary stem must reach to take part in fuzzy recovery. */
const RECOVERY_MIN_STEM_LENGTH = 6

/** Largest per-word edit budget any recovery stem may use. */
const RECOVERY_MAX_WORD_BUDGET = 2

/** Largest combined edit budget a matched pair may use. */
const RECOVERY_TOTAL_BUDGET = 3

/**
 * Fixed distance policy of the diagnostic-only fuzzy recovery.
 *
 * The frozen object holds the single configuration the recovery uses: the
 * comparison metric, the comparison scope, the minimum stem length and the
 * per-word and combined edit budgets. It is exposed so a diagnostic report can
 * state the exact policy a candidate was produced under instead of repeating
 * loose prose, and so a control test can assert the probe reports the very
 * policy the recovery applies.
 */
export const ATRIAL_FIBRILLATION_RECOVERY_DISTANCE_POLICY = Object.freeze({
  metric: 'levenshtein',
  scope: 'adjacent-token-pair',
  minStemLength: RECOVERY_MIN_STEM_LENGTH,
  maxWordBudget: RECOVERY_MAX_WORD_BUDGET,
  totalBudget: RECOVERY_TOTAL_BUDGET,
})

/**
 * Word stems that mark a suspicion or an unresolved formulation.
 *
 * The diagnostic recovery is deliberately more conservative than the
 * production negation: `возможно`, `подозрение` and `не исключается` leave the
 * finding uncertain, so a fuzzy match inside such a clause never becomes an
 * unambiguous candidate even though the production double negative keeps the
 * arrhythmia present.
 */
const RECOVERY_UNCERTAINTY_STEMS: readonly string[] = ['подозрен', 'возможн', 'исключ']

/** A fuzzy term pair before it is exposed as diagnostic evidence. */
interface RecoverySpan {
  /** Index of the first token of the pair. */
  readonly start: number

  /** Index of the last token of the pair. */
  readonly end: number

  /** Index of the clause the pair was found in. */
  readonly clauseIndex: number

  /** Normalized words of the pair. */
  readonly tokens: readonly [string, string]

  /** Dictionary stems the pair was compared against. */
  readonly stems: readonly [string, string]

  /** Per-word edit distances of the pair. */
  readonly distances: readonly [number, number]
}

/**
 * Probe a document for a damaged atrial fibrillation mention.
 *
 * The function is a diagnostic-only companion to the strict extractor: it runs
 * the fuzzy fallback that the production matcher deliberately lacks, so a
 * reader can see whether a `no-term` diagnosis section carries a damaged
 * mention of one of the existing dictionary terms. It never produces a medical
 * value, never feeds the batch or Excel pipeline and never changes the strict
 * extraction: a `candidate-only` result is a potentially related OCR fragment,
 * not a diagnosis.
 *
 * The probe only runs when the document holds exactly one non-empty diagnosis
 * section with a non-empty title and the strict analyzer returned `no-term`.
 * Any other strict outcome, an absent or ambiguous diagnosis section, keeps the
 * strict result and yields `not-applicable`. Inside the single section the
 * probe reuses the existing line folding, clause splitting, tokenization and
 * candidate building and only adds an edit-distance comparison of two directly
 * adjacent words of one clause against the existing long stem pairs. Explicit
 * negation, a suspicion or uncertainty marker, or several competing spans
 * block the candidate, and the leading code is only reported as a feature of
 * the recognized text rather than reconstructed.
 *
 * Args:
 *   sections: Sections produced by the document-structure analysis.
 *
 * Returns:
 *   A {@link DiagnosisRecoveryProbeResult} describing the probe.
 */
export function describeAtrialFibrillationRecoveryCandidate(
  sections: readonly DocumentSection[],
): DiagnosisRecoveryProbeResult {
  const diagnosisSections = sections.filter(
    (section) => section.type === ATRIAL_FIBRILLATION_SECTION_TYPE,
  )
  const primary = diagnosisSections[0]
  const strictOutcome: DiagnosisExtractionOutcome =
    primary === undefined ? 'missing-section' : analyzeAtrialFibrillationType(primary.text).outcome

  if (primary === undefined) {
    return recoveryResult('not-applicable', 'missing-diagnosis-section', strictOutcome)
  }

  if (diagnosisSections.length > 1) {
    return recoveryResult('not-applicable', 'multiple-diagnosis-sections', strictOutcome)
  }

  if (primary.text.trim().length === 0) {
    return recoveryResult('not-applicable', 'empty-diagnosis-section', strictOutcome)
  }

  if ((primary.title ?? '').trim().length === 0) {
    return recoveryResult('not-applicable', 'untitled-diagnosis-section', strictOutcome)
  }

  if (strictOutcome !== 'no-term') {
    return recoveryResult('not-applicable', 'strict-outcome-not-no-term', strictOutcome)
  }

  const mergedText = mergeContinuationLines(primary.text)
  const clauses = buildClauses(mergedText)
  const tokens = tokenizeClauses(clauses)
  const spans = findRecoverySpans(tokens)

  if (spans.length === 0) {
    return recoveryResult('no-candidate', 'no-fuzzy-pair', strictOutcome)
  }

  const matches: readonly RecoveryMatch[] = spans.map((span) => ({
    tokens: span.tokens,
    stems: span.stems,
    distances: span.distances,
    clauseIndex: span.clauseIndex,
  }))

  if (spans.length > 1) {
    return {
      status: 'ambiguous',
      reason: 'competing-spans',
      strictOutcome,
      candidate: null,
      matches,
      codeEvidence: null,
    }
  }

  const span = spans[0]
  if (span === undefined) {
    return recoveryResult('no-candidate', 'no-fuzzy-pair', strictOutcome)
  }

  const match: TermMatch = { start: span.start, end: span.end }
  if (isNegated(tokens, match)) {
    return {
      status: 'blocked',
      reason: 'negated',
      strictOutcome,
      candidate: null,
      matches,
      codeEvidence: null,
    }
  }

  if (isRecoveryUncertain(clauses, tokens, span)) {
    return {
      status: 'blocked',
      reason: 'uncertain',
      strictOutcome,
      candidate: null,
      matches,
      codeEvidence: null,
    }
  }

  const candidate = buildCandidate(clauses, tokens, match)
  if (candidate === null) {
    return {
      status: 'no-candidate',
      reason: 'no-fuzzy-pair',
      strictOutcome,
      candidate: null,
      matches,
      codeEvidence: null,
    }
  }

  return {
    status: 'candidate-only',
    reason: 'candidate-formed',
    strictOutcome,
    candidate: candidate.raw,
    matches,
    codeEvidence: assessRecoveryCodeEvidence(candidate),
  }
}

/** Build a result with no candidate and no diagnostic evidence. */
function recoveryResult(
  status: RecoveryStatus,
  reason: RecoveryReason,
  strictOutcome: DiagnosisExtractionOutcome,
): DiagnosisRecoveryProbeResult {
  return { status, reason, strictOutcome, candidate: null, matches: [], codeEvidence: null }
}

/**
 * Find every fuzzy term pair in the token stream.
 *
 * Only two directly adjacent normalized words of the same clause are compared,
 * and only against the existing long stem pairs of
 * {@link ATRIAL_FIBRILLATION_TERMS}. Words that are not pure Unicode letters are
 * skipped, so short abbreviations, digits and code glyphs never take part. A
 * pair is accepted only when both words stay within their own stem budget, the
 * combined distance stays within {@link RECOVERY_TOTAL_BUDGET} and at least one
 * of the two distances is non-zero (a pair without any error would already have
 * been found by the strict matcher).
 *
 * Args:
 *   tokens: Normalized tokens of the diagnosis section.
 *
 * Returns:
 *   The matched spans, in reading order, without duplicates.
 */
function findRecoverySpans(tokens: readonly DiagnosisToken[]): RecoverySpan[] {
  const spans: RecoverySpan[] = []
  const seen = new Set<string>()

  for (let index = 0; index < tokens.length - 1; index += 1) {
    const first = tokens[index]
    const second = tokens[index + 1]
    if (first === undefined || second === undefined) {
      continue
    }

    if (first.clause !== second.clause) {
      continue
    }

    if (!isLetterWord(first.normalized) || !isLetterWord(second.normalized)) {
      continue
    }

    for (const stems of ATRIAL_FIBRILLATION_TERMS) {
      const firstStem = stems[0]
      const secondStem = stems[1]
      if (firstStem === undefined || secondStem === undefined) {
        continue
      }

      const firstDistance = recoveryStemDistance(firstStem, first.normalized)
      const secondDistance = recoveryStemDistance(secondStem, second.normalized)
      if (firstDistance > recoveryWordBudget(firstStem.length)) {
        continue
      }
      if (secondDistance > recoveryWordBudget(secondStem.length)) {
        continue
      }

      const total = firstDistance + secondDistance
      if (total > RECOVERY_TOTAL_BUDGET || total === 0) {
        continue
      }

      const key = `${index}:${firstStem}:${secondStem}`
      if (seen.has(key)) {
        continue
      }
      seen.add(key)

      spans.push({
        start: index,
        end: index + 1,
        clauseIndex: first.clause,
        tokens: [first.normalized, second.normalized],
        stems: [firstStem, secondStem],
        distances: [firstDistance, secondDistance],
      })
    }
  }

  return spans
}

/**
 * Check whether a clause carries a suspicion or uncertainty marker.
 *
 * The check is limited to the clause of the matched span, mirroring the
 * clause-local negation. A question mark is read from the clause text because
 * punctuation is dropped during tokenization, while `подозрение`, `возможно`
 * and `не исключается` are recognized from their stems.
 *
 * Args:
 *   clauses: Clauses of the diagnosis section.
 *   tokens: Normalized tokens of the diagnosis section.
 *   span: Matched fuzzy span.
 *
 * Returns:
 *   `true` when the clause of the span is uncertain.
 */
function isRecoveryUncertain(
  clauses: readonly DiagnosisClause[],
  tokens: readonly DiagnosisToken[],
  span: RecoverySpan,
): boolean {
  const clause = clauses[span.clauseIndex]
  if (clause !== undefined && clause.text.includes('?')) {
    return true
  }

  for (const token of tokens) {
    if (token.clause !== span.clauseIndex) {
      continue
    }
    if (RECOVERY_UNCERTAINTY_STEMS.some((stem) => token.normalized.startsWith(stem))) {
      return true
    }
  }

  return false
}

/** Largest edit budget a stem of the given length may use. */
function recoveryWordBudget(stemLength: number): number {
  return Math.min(RECOVERY_MAX_WORD_BUDGET, Math.floor(stemLength / 4))
}

/**
 * Minimum edit distance from a stem to the prefixes of a word.
 *
 * A stem is compared against the prefixes of the word whose length lies within
 * `L - budget` … `L + budget` (bounded by the word length), so a damaged stem
 * inside the word and an inflected ending after it are both tolerated while the
 * word still has to be long enough to carry the stem. The distance is computed
 * with the pure {@link recoveryEditDistance}; stems shorter than
 * {@link RECOVERY_MIN_STEM_LENGTH} take no part in the recovery.
 *
 * Args:
 *   stem: Dictionary stem to compare against.
 *   word: Normalized word of the diagnosis section.
 *
 * Returns:
 *   The smallest prefix distance, or `Infinity` when no prefix length is valid.
 */
function recoveryStemDistance(stem: string, word: string): number {
  const stemLength = stem.length
  if (stemLength < RECOVERY_MIN_STEM_LENGTH) {
    return Number.POSITIVE_INFINITY
  }

  const budget = recoveryWordBudget(stemLength)
  let best = Number.POSITIVE_INFINITY

  for (
    let prefixLength = stemLength - budget;
    prefixLength <= stemLength + budget;
    prefixLength += 1
  ) {
    if (prefixLength < 1 || prefixLength > word.length) {
      continue
    }

    const distance = recoveryEditDistance(stem, word.slice(0, prefixLength))
    if (distance < best) {
      best = distance
    }
  }

  return best
}

/** Check whether a normalized word is made of Unicode letters only. */
function isLetterWord(word: string): boolean {
  return /^\p{L}+$/u.test(word)
}

/**
 * Report how far the leading ICD-10 code of a recovery candidate was read.
 *
 * The assessment reuses the leading-code checks of the strict extractor and
 * only classifies what the recognized text already shows: a canonical `I48.x`
 * code is `observed-i48`, a damaged prefix that the existing
 * {@link normalizeLeadingIcdCode} step rewrote without any added repair is
 * `normalizable-i48`, a complete code of another category is
 * `other-complete-code` and a code-like prefix whose glyphs or subtype are
 * missing is `unresolved`. A candidate without a code-like prefix yields
 * `null`.
 *
 * Args:
 *   candidate: Candidate formed by {@link buildCandidate}.
 *
 * Returns:
 *   The code feature, or `null` when the wording carries no code.
 */
function assessRecoveryCodeEvidence(candidate: DiagnosisCandidate): RecoveryCodeEvidence | null {
  if (candidate.codeNormalized) {
    const match = /^I(\d{2})\.\d/u.exec(candidate.normalized)
    if (match !== null && match[1] === '48') {
      return startsWithCanonicalIcdCode(candidate.raw) ? 'observed-i48' : 'normalizable-i48'
    }
    return 'other-complete-code'
  }

  return candidate.codeDetected ? 'unresolved' : null
}

/**
 * How far the leading ICD-10 code of a read fragment was observed.
 *
 * The union reuses the {@link RecoveryCodeEvidence} vocabulary but additionally
 * has `absent` for a fragment that carries no code-like prefix at all, so a
 * caller can tell "no code" apart from a damaged or foreign one without
 * reconstructing anything.
 */
export type AtrialFibrillationObservedCode =
  'observed-i48' | 'normalizable-i48' | 'other-complete-code' | 'unresolved' | 'absent'

/** Observed leading ICD-10 code of a read fragment. */
export interface AtrialFibrillationObservedCodeResult {
  /** How far the leading code could be read. */
  readonly status: AtrialFibrillationObservedCode

  /** Canonical `I\d{2}.\d` code when one is fully observed, else `null`. */
  readonly code: string | null
}

/**
 * Report the leading ICD-10 code a read fragment already shows.
 *
 * The helper applies only the existing point normalization of the allowed
 * homoglyphs and separators ({@link normalizeLeadingIcdCode}); it never
 * reconstructs a missing glyph, never consults the surrounding context and
 * never guesses a code. A leading service label that
 * {@link stripLeadingDiagnosticLabel} recognizes is dropped before the code is
 * read, but a damaged label is never repaired. The code itself must be fully
 * observed through the strict {@link startsWithCanonicalIcdCode} matcher, so a
 * longer erroneous sequence is not truncated into a code. A canonical `I48.x`
 * prefix is `observed-i48`, a damaged prefix that the existing normalization
 * rewrote without any added repair is `normalizable-i48`, a complete code of
 * another category is `other-complete-code`, a code-like prefix whose glyphs or
 * subtype are missing is `unresolved` and a fragment without a code-like prefix
 * is `absent`.
 *
 * Args:
 *   text: Raw text read from a fragment.
 *
 * Returns:
 *   The observed code classification together with the canonical code value
 *   when one is fully observed.
 */
export function observeLeadingIcdCode(text: string): AtrialFibrillationObservedCodeResult {
  const trimmed = text.trim()
  if (trimmed.length === 0) {
    return { status: 'absent', code: null }
  }

  const body = stripLeadingDiagnosticLabel(trimmed).trim()
  if (body.length === 0) {
    return { status: 'absent', code: null }
  }

  const normalized = normalizeLeadingIcdCode(body)
  const code = completeLeadingIcdCode(normalized)
  if (code !== null) {
    const category = /^I(\d{2})\.\d/u.exec(normalized)
    if (category !== null && category[1] === '48') {
      return {
        status: completeLeadingIcdCode(body) !== null ? 'observed-i48' : 'normalizable-i48',
        code,
      }
    }
    return { status: 'other-complete-code', code }
  }

  return { status: startsWithCodeLike(body) ? 'unresolved' : 'absent', code: null }
}

/**
 * Full canonical `I\d{2}.\d` code at the start of a value, or `null`.
 *
 * The check reuses the strict {@link startsWithCanonicalIcdCode} matcher, so a
 * prefix continued by a further digit or a dot (`I48.21`, `I48.2.0`) is not
 * accepted as a full code. Because the strict matcher only guards ASCII
 * continuations, the character right after the code is additionally folded
 * with {@link foldCodeDigit}, so a digit-like homoglyph cannot stand in for a
 * real continuation either.
 */
function completeLeadingIcdCode(value: string): string | null {
  if (!startsWithCanonicalIcdCode(value)) {
    return null
  }

  const match = /^I\d{2}\.\d/u.exec(value)
  if (match === null) {
    return null
  }

  const following = value[match[0].length]
  if (following !== undefined && foldCodeDigit(following) !== null) {
    return null
  }

  return match[0]
}

/**
 * Normalize one raw diagnosis word with the extraction matcher's rules.
 *
 * The helper exposes the very normalization the strict extractor and the fuzzy
 * recovery apply to a clause (`removeInnerDots` followed by
 * {@link normalizeCaption}), so a caller can compare a raw word with the
 * normalized tokens of a {@link DiagnosisRecoveryProbeResult} without
 * duplicating the folding rules.
 *
 * Args:
 *   rawWord: Raw word taken from a diagnosis fragment.
 *
 * Returns:
 *   The normalized word used by the extraction matcher.
 */
export function normalizeDiagnosisWord(rawWord: string): string {
  return normalizeCaption(removeInnerDots(rawWord))
}

/**
 * Compute the Levenshtein edit distance between two strings.
 *
 * The pure helper backs the recovery comparison; it is a plain
 * insertion/deletion/substitution distance without any weighting, so it cannot
 * smuggle a similarity score or a dictionary correction into the probe.
 *
 * Args:
 *   left: First string.
 *   right: Second string.
 *
 * Returns:
 *   The minimum number of single-character edits that turn `left` into `right`.
 */
function recoveryEditDistance(left: string, right: string): number {
  if (left === right) {
    return 0
  }

  if (left.length === 0) {
    return right.length
  }

  if (right.length === 0) {
    return left.length
  }

  let previousRow: number[] = Array.from({ length: right.length + 1 }, (_, index) => index)

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
    const currentRow: number[] = [leftIndex]
    const leftCharacter = left[leftIndex - 1]

    for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
      const substitutionCost = leftCharacter === right[rightIndex - 1] ? 0 : 1
      const deletion = (previousRow[rightIndex] ?? 0) + 1
      const insertion = (currentRow[rightIndex - 1] ?? 0) + 1
      const substitution = (previousRow[rightIndex - 1] ?? 0) + substitutionCost

      currentRow.push(Math.min(deletion, insertion, substitution))
    }

    previousRow = currentRow
  }

  return previousRow[right.length] ?? 0
}

/**
 * Restore the leading ICD-10 code of a chosen candidate from retry evidence.
 *
 * The step applies only to a single chosen raw candidate that opened with a
 * code-like prefix whose leading letter could not be recovered from the text
 * alone. The candidate is tied to exactly one layout line of the diagnosis
 * section: the line must carry a single block, open with the exact
 * main-diagnosis label, reproduce the raw candidate and carry bounded
 * prefix-retry evidence. The evidence is re-assessed by the pure policy and the
 * resulting code is normalized with {@link normalizeLeadingIcdCode}; only a
 * confirmed code whose subtype digit matches the candidate is accepted, so the
 * body of the diagnosis is never altered and no subtype is invented.
 *
 * Args:
 *   sections: Sections recognized by the structural analysis.
 *   lines: Layout lines reconstructed from the OCR blocks.
 *   trace: Extraction trace of the diagnosis text.
 *
 * Returns:
 *   The restored value and code restoration, or `null` when the evidence does
 *   not confirm a code for this candidate.
 */
function restorePrefixFromEvidence(
  sections: readonly DocumentSection[],
  lines: readonly TextLine[],
  trace: AtrialFibrillationExtractionTrace,
): {
  readonly value: string
  readonly codeRestoration: AtrialFibrillationCodeRestoration
  readonly line: TextLine
} | null {
  const selected = trace.selectedCandidate
  const restoration = trace.codeRestoration

  if (
    selected === null ||
    restoration === null ||
    !restoration.detected ||
    restoration.normalized ||
    lines.length === 0
  ) {
    return null
  }

  const candidateMatch = /^48[.\s](\d)/u.exec(selected)
  if (candidateMatch === null) {
    return null
  }

  const section = sections.find((candidate) => candidate.type === ATRIAL_FIBRILLATION_SECTION_TYPE)
  if (section === undefined) {
    return null
  }

  const line = findPrefixEvidenceLine(section, selected, lines)
  if (line === null) {
    return null
  }

  const evidence = line.blocks[0]?.prefixRetry
  if (evidence === undefined) {
    return null
  }

  const assessment = assessDiagnosisPrefixRetry(evidence)
  if (!assessment.confirmed || assessment.code === null) {
    return null
  }

  const codeMatch = /^[Il1|іІi]48[.\s](\d)/u.exec(assessment.code)
  if (codeMatch === null || codeMatch[1] !== candidateMatch[1]) {
    return null
  }

  const normalized = normalizeLeadingIcdCode(assessment.code)
  if (!startsWithCanonicalIcdCode(normalized)) {
    return null
  }

  const rest = selected.slice(candidateMatch[0].length)

  return {
    value: `${normalized}${rest}`,
    codeRestoration: {
      detected: true,
      normalized: true,
      origin: 'ocr-prefix-retry',
      evidence,
    },
    line,
  }
}

/**
 * Find the unique layout line the chosen candidate came from.
 *
 * A candidate line must sit inside the section, carry exactly one block, open
 * with the exact main-diagnosis label and reproduce the raw candidate after the
 * label. The line is accepted only when exactly one candidate matches and its
 * block carries prefix-retry evidence, so an ambiguous or evidence-less line
 * leaves the result untouched.
 *
 * Args:
 *   section: Diagnosis section.
 *   candidateRaw: Chosen candidate wording before normalization.
 *   lines: Layout lines reconstructed from the OCR blocks.
 *
 * Returns:
 *   The matching line, or `null` when the match is missing or ambiguous.
 */
function findPrefixEvidenceLine(
  section: DocumentSection,
  candidateRaw: string,
  lines: readonly TextLine[],
): TextLine | null {
  const target = collapseWhitespace(candidateRaw)
  if (target.length === 0) {
    return null
  }

  const matches = lines.filter((line) => {
    if (!isTextLine(line) || !isLineInsideSection(line, section)) {
      return false
    }

    if (line.blocks.length !== 1 || line.blocks[0]?.prefixRetry === undefined) {
      return false
    }

    if (!startsWithDiagnosticLabel(line.text)) {
      return false
    }

    const body = stripLeadingDiagnosticLabel(line.text)
    return collapseWhitespace(body).startsWith(target)
  })

  return matches.length === 1 ? (matches[0] ?? null) : null
}

/** Check whether a layout line's center lies inside the section bounds. */
function isLineInsideSection(line: TextLine, section: DocumentSection): boolean {
  const centerX = line.bounds.x + line.bounds.width / 2
  const centerY = line.bounds.y + line.bounds.height / 2
  const { x, y, width, height } = section.bounds

  return centerX >= x && centerX <= x + width && centerY >= y && centerY <= y + height
}

/** Collapse every whitespace run into a single space and trim the edges. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/**
 * Fold the physical OCR line breaks into logical diagnostic lines.
 *
 * A small or blurry fragment is frequently recognized with a formulation
 * wrapped over several physical lines, so a line break is not necessarily a
 * semantic boundary: the leading ICD-10 code and the form of the disease may
 * sit on the line before the disease name. Unconditional replacement of every
 * line break with a space is wrong, because it would glue independent diagnoses
 * and document sections together.
 *
 * A line is therefore only appended to the previous one when the previous line
 * cannot end a formulation on its own (see {@link isUnfinishedFormulation}) and
 * the line does not open a new diagnostic statement. The decision is driven by
 * the previous line rather than by the case of the next one, so an independent
 * diagnosis that happens to start with a lowercase letter is never pulled into
 * the value. A line opens a new statement when it carries a diagnostic label
 * (see {@link DIAGNOSTIC_LABELS}) or an ICD-10 code, and a blank physical line
 * always ends the current formulation.
 *
 * Args:
 *   diagnosisText: Body text of the diagnosis section, with physical line
 *     breaks preserved.
 *
 * Returns:
 *   The text with continuation lines joined by a single space and independent
 *   formulations still separated by a line break.
 */
function mergeContinuationLines(diagnosisText: string): string {
  const logicalLines: string[] = []
  let boundaryBeforeNext = false

  for (const physicalLine of diagnosisText.split('\n')) {
    const line = physicalLine.replace(/\s+/gu, ' ').trim()

    if (line.length === 0) {
      boundaryBeforeNext = true
      continue
    }

    const previous = logicalLines[logicalLines.length - 1]
    if (previous !== undefined && !boundaryBeforeNext && isContinuation(previous, line)) {
      logicalLines[logicalLines.length - 1] = `${previous} ${line}`
    } else {
      logicalLines.push(line)
    }

    boundaryBeforeNext = false
  }

  return logicalLines.join('\n')
}

/**
 * Check whether a physical line continues the previous logical line.
 *
 * A line continues the previous one when the previous formulation is unfinished
 * and the line does not open a new diagnostic statement. The next line's case is
 * deliberately ignored: a wrapped continuation may be capitalized and an
 * independent diagnosis may be lowercase, so only the previous line decides
 * whether a formulation can stand on its own.
 */
function isContinuation(previous: string, line: string): boolean {
  return (
    isUnfinishedFormulation(previous) &&
    !startsWithDiagnosticLabel(line) &&
    !startsWithIcdCode(line)
  )
}

/**
 * Check whether a line cannot end a formulation on its own.
 *
 * A formulation is unfinished when it does not end a sentence and none of its
 * trailing parts can close it. A line that ends a sentence, or that already
 * carries a complete arrhythmia mention, is finished and therefore starts a new
 * statement. A line that ends with the arrhythmia word of a term but not its
 * completion (for example `атипичного трепетания` or a bare `фибрилляция`
 * without `предсердий`) is unfinished.
 *
 * A trailing part is only accepted as unfinished when it belongs to the
 * arrhythmia formulation rather than to an unrelated diagnosis: a trailing
 * ICD-10 code counts only when it is the line's leading token (a bare code
 * line), and a trailing modifier such as `форма` or `вариант` counts only when
 * the line opens with a code, so a foreign diagnosis such as
 * `Гепатит C, хроническая форма` or `Эссенциальная гипертензия I10` is not
 * mistaken for the head of the wording.
 */
function isUnfinishedFormulation(text: string): boolean {
  if (endsWithSentenceTerminator(text)) {
    return false
  }

  if (mentionsArrhythmia(text)) {
    return false
  }

  if (endsWithArrhythmiaWordStem(text)) {
    return true
  }

  const body = stripLeadingDiagnosticLabel(text).trim()

  if (endsWithBareIcdCode(text) && startsWithIcdCode(body)) {
    return true
  }

  return endsWithModifierStem(text) && startsWithCodeLike(body)
}

/**
 * Check whether a line opens with a diagnostic label.
 *
 * The text before the first colon is compared against
 * {@link DIAGNOSTIC_LABELS} after {@link normalizeCaption}, so a line such as
 * `Сопутствующее заболевание: …` is recognized as the start of a new statement
 * even when it carries OCR noise.
 */
function startsWithDiagnosticLabel(line: string): boolean {
  const separatorIndex = line.search(LABEL_SEPARATOR)
  if (separatorIndex === -1) {
    return false
  }

  return DIAGNOSTIC_LABELS.includes(normalizeCaption(line.slice(0, separatorIndex)))
}

/** Check whether a line opens with an ICD-10 code such as `I48` or `148`. */
function startsWithIcdCode(line: string): boolean {
  const leading = line[0]
  if (leading === undefined || !ICD_CODE_LEADING_LETTERS.has(leading)) {
    return false
  }

  const index = skipCodeSpaces(line, 1)
  return foldCodeDigit(line[index] ?? '') !== null && foldCodeDigit(line[index + 1] ?? '') !== null
}

/** Canonical ICD-10 code at the start of a wording: `I` and two digits, dot, digit. */
const CANONICAL_ICD_CODE = /^I\d{2}\.\d(?![.\d])/u

/**
 * Check whether a wording opens with a canonical ICD-10 code such as `I48.2`.
 *
 * The check is applied to the normalized wording, so it is `true` both for a
 * code that was already canonical and for a damaged one that normalization
 * rewrote (for example `148 2` into `I48.2`). A damaged prefix that could not
 * be restored (for example `48 2`, whose leading letter is absent) fails the
 * check and is reported as not restored.
 */
function startsWithCanonicalIcdCode(value: string): boolean {
  return CANONICAL_ICD_CODE.test(value)
}

/** Check whether the last word of a text is an ICD-10 code such as `I48.2`. */
function endsWithBareIcdCode(text: string): boolean {
  const words = text.trimEnd().split(/\s+/u)
  const last = words[words.length - 1]
  return last !== undefined && startsWithIcdCode(last)
}

/**
 * Check whether a text opens with an ICD-10 code or a code-like number.
 *
 * A damaged code may lose its leading letter, so `48 2` stands in for `I48.2`
 * as readily as `148 2` does. A two- or three-digit number is therefore treated
 * as a code head, while a single digit (a severity marker such as `2 типа`) is
 * not. The code has to open the text, so an unrelated diagnosis that merely
 * mentions a number (for example `диабет 12 типа`) is not mistaken for the head
 * of the wording.
 */
function startsWithCodeLike(text: string): boolean {
  const first = text.split(/\s+/u)[0]
  if (first === undefined || first.length === 0) {
    return false
  }

  return startsWithIcdCode(first) || /^\d{2,3}$/u.test(first)
}

/**
 * Check whether the last word of a text is a modifier that expects a complement.
 *
 * A formulation such as `Персистирующая форма` names a form but not the disease
 * it belongs to, so it cannot end the formulation and still accepts its
 * continuation.
 */
function endsWithModifierStem(text: string): boolean {
  const words = normalizeCaption(removeInnerDots(text))
    .split(' ')
    .filter((word) => word.length > 0)
  const last = words[words.length - 1]
  return last !== undefined && MODIFIER_STEMS.some((stem) => last.startsWith(stem))
}

/** Arrhythmia-word stems, the first component of every {@link ATRIAL_FIBRILLATION_TERMS} entry. */
const ARRHYTHMIA_WORD_STEMS: readonly string[] = ATRIAL_FIBRILLATION_TERMS.map(
  (stems) => stems[0],
).filter((stem): stem is string => stem !== undefined)

/**
 * Check whether a text ends with the arrhythmia word of a term.
 *
 * A term such as `фибрилляция предсердий` is complete only with both of its
 * words, so a line that ends on the arrhythmia word (`фибрилляция`,
 * `атипичного трепетания`) still expects its completion. The check looks only
 * at the arrhythmia word, not at the atrial completion, so a complete diagnosis
 * of another structure that ends on `предсердий` or `аритмия`
 * (`гипертрофия левого предсердия`, `синусовая аритмия`) is not mistaken for a
 * fragment, and a complete arrhythmia of another chamber
 * (`фибрилляция желудочков`) is not either.
 */
function endsWithArrhythmiaWordStem(text: string): boolean {
  const words = normalizeCaption(removeInnerDots(text))
    .split(' ')
    .filter((word) => word.length > 0)
  const last = words[words.length - 1]
  return last !== undefined && ARRHYTHMIA_WORD_STEMS.some((stem) => last.startsWith(stem))
}

/**
 * Check whether a text already carries a complete arrhythmia mention.
 *
 * A text that contains one of {@link ATRIAL_FIBRILLATION_TERMS} (or a standalone
 * {@link ATRIAL_FIBRILLATION_ABBREVIATIONS}) states a formulation that can end
 * on its own. A fragment that holds only part of a term (for example
 * `фибрилляция` without `предсердий`, or a trailing `атипичного трепетания`)
 * is not complete and still accepts its continuation.
 */
function mentionsArrhythmia(text: string): boolean {
  const tokens: DiagnosisToken[] = []
  for (const word of normalizeCaption(removeInnerDots(text)).split(' ')) {
    if (word.length > 0) {
      tokens.push({ normalized: word, clause: 0 })
    }
  }

  return findTermMatches(tokens).length > 0
}

/**
 * Check whether a formulation is completed by a trailing sentence terminator.
 *
 * A period, a semicolon, an exclamation mark or a question mark ends the
 * sentence. A trailing period is only a sentence end when it does not close a
 * dotted abbreviation such as `Ф. П.`, so a wrapped abbreviation does not cut
 * its continuation off.
 */
function endsWithSentenceTerminator(text: string): boolean {
  const trimmed = text.trimEnd()
  const last = trimmed[trimmed.length - 1]
  if (last === undefined) {
    return false
  }

  if (last === ';' || last === '!' || last === '?') {
    return true
  }

  if (last !== '.') {
    return false
  }

  return !/\p{L}\.\s*\p{L}\.$/u.test(trimmed)
}

/** Split the diagnosis into segments and then into comma-separated clauses. */
function buildClauses(diagnosisText: string): DiagnosisClause[] {
  const clauses: DiagnosisClause[] = []

  diagnosisText.split(DIAGNOSIS_SEGMENT_DELIMITERS).forEach((segment, segmentIndex) => {
    for (const raw of segment.split(',')) {
      const text = raw.replace(/\s+/gu, ' ').trim()
      if (text.length > 0) {
        clauses.push({ segment: segmentIndex, text })
      }
    }
  })

  // A dotted abbreviation that ends the text keeps its closing period. The
  // sentence delimiter consumes that period along with the sentence boundary,
  // so it is restored on the last clause, which carries the abbreviation. The
  // `endsWith` guard keeps a value that already ends with a period (for example
  // an abbreviation followed by a stray period) from gaining a second one.
  const last = clauses[clauses.length - 1]
  if (last !== undefined && CLOSING_ABBREVIATION.test(diagnosisText) && !last.text.endsWith('.')) {
    clauses[clauses.length - 1] = { ...last, text: `${last.text}.` }
  }

  return clauses
}

/** Normalize every clause into words that carry their source clause index. */
function tokenizeClauses(clauses: readonly DiagnosisClause[]): DiagnosisToken[] {
  const tokens: DiagnosisToken[] = []

  clauses.forEach((clause, clauseIndex) => {
    for (const token of normalizeCaption(removeInnerDots(clause.text)).split(' ')) {
      if (token.length > 0) {
        tokens.push({ normalized: token, clause: clauseIndex })
      }
    }
  })

  return tokens
}

/**
 * Remove the periods that separate the letters of an abbreviation.
 *
 * OCR often renders `ФП` as `Ф.П.` or `Ф. П.`; the periods (and the optional
 * spaces between the letters) would otherwise split the abbreviation into
 * single letters. A period is only dropped when it introduces a single-letter
 * abbreviation component, so sentence boundaries, multi-letter words and
 * ICD-10 codes are left untouched.
 */
function removeInnerDots(text: string): string {
  return text.replace(/(\p{L})\.\s*(?=\p{L}(?=[.\s]|$))/gu, '$1')
}

/** Find every atrial fibrillation mention in the token stream. */
function findTermMatches(tokens: readonly DiagnosisToken[]): TermMatch[] {
  const matches: TermMatch[] = []

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined) {
      continue
    }

    if (ATRIAL_FIBRILLATION_ABBREVIATIONS.includes(token.normalized)) {
      matches.push({ start: index, end: index })
      continue
    }

    for (const stems of ATRIAL_FIBRILLATION_TERMS) {
      if (matchesStemSequence(tokens, index, stems)) {
        matches.push({ start: index, end: index + stems.length - 1 })
      }
    }
  }

  return matches
}

/** Check whether the tokens starting at `start` begin with every given stem. */
function matchesStemSequence(
  tokens: readonly DiagnosisToken[],
  start: number,
  stems: readonly string[],
): boolean {
  for (let offset = 0; offset < stems.length; offset += 1) {
    const token = tokens[start + offset]
    const stem = stems[offset]
    if (token === undefined || stem === undefined || !token.normalized.startsWith(stem)) {
      return false
    }
  }

  return true
}

/**
 * Check whether a mention is negated by a neighbouring word.
 *
 * A negation is only recognized inside the clause that carries the mention, so
 * a `не` from an unrelated diagnosis cannot negate a positive finding. Leading
 * and trailing words are checked against different sets: `без` negates only
 * before the term.
 *
 * The whole clause is scanned before the mention, because a Russian negation
 * may sit several words away (`не выявлено признаков фибрилляции предсердий`).
 * After the mention a short window is enough, since the negating verb directly
 * follows the term. A negation that is itself negated (`не исключается`,
 * `не исключена`) is a double negative and leaves the arrhythmia present.
 */
function isNegated(tokens: readonly DiagnosisToken[], match: TermMatch): boolean {
  const startClause = tokens[match.start]?.clause
  const endClause = tokens[match.end]?.clause

  for (let index = match.start - 1; index >= 0; index -= 1) {
    const before = tokens[index]
    if (before === undefined || before.clause !== startClause) {
      break
    }
    if (isNegationStem(before.normalized)) {
      const previous = tokens[index - 1]
      if (
        previous !== undefined &&
        previous.clause === startClause &&
        previous.normalized === 'не'
      ) {
        index -= 1
        continue
      }
      return true
    }
    if (LEADING_NEGATION_WORDS.has(before.normalized)) {
      return true
    }
  }

  for (let offset = 1; offset <= NEGATION_WINDOW; offset += 1) {
    const index = match.end + offset
    const after = tokens[index]
    if (after === undefined || after.clause !== endClause) {
      break
    }
    if (TRAILING_NEGATION_WORDS.has(after.normalized)) {
      const next = tokens[index + 1]
      if (next !== undefined && next.clause === endClause && isNegationStem(next.normalized)) {
        offset += 1
        continue
      }
      return true
    }
    if (isNegationStem(after.normalized)) {
      return true
    }
  }

  return false
}

/** Check whether a normalized word carries a negating stem. */
function isNegationStem(token: string): boolean {
  return NEGATION_STEMS.some((stem) => token.startsWith(stem))
}

/**
 * Build the document fragment that covers a detected mention.
 *
 * The fragment starts at the clause that mentions the arrhythmia and continues
 * through at most one modifier clause that follows it, so a wrapped phrase and
 * its trailing form (`пароксизмальная форма`) are returned whole while an
 * unrelated diagnosis on the same line is left out.
 */
function buildCandidate(
  clauses: readonly DiagnosisClause[],
  tokens: readonly DiagnosisToken[],
  match: TermMatch,
): DiagnosisCandidate | null {
  const startClause = tokens[match.start]?.clause
  const endClause = tokens[match.end]?.clause
  if (startClause === undefined || endClause === undefined) {
    return null
  }

  let lastClause = Math.max(startClause, endClause)
  const current = clauses[lastClause]
  const next = clauses[lastClause + 1]
  if (
    current !== undefined &&
    next !== undefined &&
    next.segment === current.segment &&
    isModifierClause(next.text)
  ) {
    lastClause += 1
  }

  let candidate = clauses[startClause]?.text ?? ''
  for (let index = startClause + 1; index <= lastClause; index += 1) {
    const clause = clauses[index]
    const previous = clauses[index - 1]
    if (clause === undefined || previous === undefined) {
      continue
    }
    candidate += clause.segment === previous.segment ? `, ${clause.text}` : ` ${clause.text}`
  }

  const trimmed = stripLeadingDiagnosticLabel(candidate.trim()).trim()
  if (trimmed.length === 0) {
    return null
  }

  const normalized = normalizeLeadingIcdCode(trimmed)
  return {
    raw: trimmed,
    normalized,
    codeDetected: startsWithCodeLike(trimmed),
    codeNormalized: startsWithCanonicalIcdCode(normalized),
  }
}

/**
 * Remove a leading diagnostic label from a candidate wording.
 *
 * A candidate may start with a service caption such as
 * `Основное заболевание:` or `Клинический диагноз:`, followed by the actual
 * diagnosis. When the text before the first colon matches one of
 * {@link DIAGNOSTIC_LABELS}, the caption and the colon are dropped, so the
 * returned value holds only the diagnosis. A colon that introduces anything
 * else (for example an unrelated abbreviation) is left untouched, and a label
 * with no diagnosis after it collapses to an empty string, which the caller
 * treats as `null`.
 */
function stripLeadingDiagnosticLabel(candidate: string): string {
  const separatorIndex = candidate.search(LABEL_SEPARATOR)
  if (separatorIndex === -1) {
    return candidate
  }

  const label = normalizeCaption(candidate.slice(0, separatorIndex))
  if (!DIAGNOSTIC_LABELS.includes(label)) {
    return candidate
  }

  return candidate.slice(separatorIndex + 1).trim()
}

/**
 * Characters that may stand for the leading Latin `I` of an ICD-10 code.
 *
 * On a small or blurry fragment the letter `I` is frequently recognized as the
 * digit `1`, the lowercase `l`, a vertical bar or the Cyrillic `І`. Every such
 * variant is accepted so that a damaged code is still recognized as a code.
 */
const ICD_CODE_LEADING_LETTERS = new Set(['I', 'i', 'l', 'L', '1', '|', 'і', 'І'])

/**
 * Look-alike glyphs that OCR may substitute for a digit inside a code.
 *
 * The map only carries glyphs that are visually close to a digit (for example a
 * Cyrillic `О` for `0` or a Cyrillic `З` for `3`), so folding it cannot turn an
 * unrelated word into a code.
 */
const ICD_CODE_DIGIT_HOMOGLYPHS: Readonly<Record<string, string>> = {
  O: '0',
  o: '0',
  О: '0',
  о: '0',
  I: '1',
  i: '1',
  l: '1',
  L: '1',
  '|': '1',
  і: '1',
  І: '1',
  З: '3',
  з: '3',
  S: '5',
  s: '5',
  б: '6',
  B: '8',
  В: '8',
}

/**
 * Normalize a leading ICD-10 code to its canonical `I\d{2}\.\d` form.
 *
 * A small or blurry code is often recognized with substituted glyphs and a lost
 * separator, so `I48.2` may arrive as `148 2`. The leading token is rewritten
 * to `I` followed by two digits, a period and one digit, while everything after
 * the code is returned verbatim, so the diagnosis wording is never altered.
 *
 * A value that does not open with a code is returned unchanged, as is a code
 * that is missing its separator or its sub-digit, because guessing a code from
 * an incomplete token would invent clinical content.
 *
 * Args:
 *   value: Candidate wording, starting with the diagnosis text.
 *
 * Returns:
 *   The wording with a canonical leading ICD-10 code, or the original wording.
 */
function normalizeLeadingIcdCode(value: string): string {
  const leading = value[0]
  if (leading === undefined || !ICD_CODE_LEADING_LETTERS.has(leading)) {
    return value
  }

  let index = skipCodeSpaces(value, 1)
  const first = foldCodeDigit(value[index] ?? '')
  const second = foldCodeDigit(value[index + 1] ?? '')
  if (first === null || second === null) {
    return value
  }
  index += 2

  const afterSeparator = skipCodeSeparator(value, index)
  if (afterSeparator === index) {
    return value
  }
  index = afterSeparator

  const third = foldCodeDigit(value[index] ?? '')
  if (third === null) {
    return value
  }
  index += 1

  const following = value[index]
  if (following !== undefined && (following === '.' || foldCodeDigit(following) !== null)) {
    return value
  }

  return `I${first}${second}.${third}${value.slice(index)}`
}

/** Advance past the spaces that OCR may leave around a code component. */
function skipCodeSpaces(value: string, start: number): number {
  let index = start
  while (index < value.length && /\s/u.test(value[index] ?? '')) {
    index += 1
  }

  return index
}

/**
 * Advance past the separator between the code block and its sub-digit.

 * The separator is a period, a space, or a period surrounded by spaces. When
 * none is present the start index is returned unchanged, so the caller can tell
 * a merged token apart from a properly separated code.
 */
function skipCodeSeparator(value: string, start: number): number {
  let index = skipCodeSpaces(value, start)
  if (value[index] === '.') {
    index = skipCodeSpaces(value, index + 1)
  }

  return index
}

/** Fold a single glyph onto the digit it stands for, or `null` when it is not one. */
function foldCodeDigit(character: string): string | null {
  if (character >= '0' && character <= '9') {
    return character
  }

  return ICD_CODE_DIGIT_HOMOGLYPHS[character] ?? null
}

/**
 * Check whether a clause continues the formulation rather than opening a new
 * diagnosis.
 *
 * A continuation carries one of {@link MODIFIER_STEMS} (a modifier such as
 * `пароксизмальная форма`) and no diagnosis code, whereas a new diagnosis
 * starts with a capital letter or an ICD-10 code such as `I48` and carries no
 * modifier stem. A clause that carries a severity marker (a digit or a roman
 * numeral, as in `сахарный диабет 2 типа` or `ХБП III стадии`) is treated as a
 * separate diagnosis and never appended.
 */
function isModifierClause(text: string): boolean {
  const normalizedTokens = normalizeCaption(removeInnerDots(text))
    .split(' ')
    .filter((token) => token.length > 0)

  if (normalizedTokens.length === 0) {
    return false
  }

  if (hasSeverityMarker(text)) {
    return false
  }

  let hasModifier = false
  for (const token of normalizedTokens) {
    if (MODIFIER_STOP_WORDS.has(token)) {
      continue
    }
    if (MODIFIER_STEMS.some((stem) => token.startsWith(stem))) {
      hasModifier = true
      continue
    }
    return false
  }

  return hasModifier
}

/**
 * Check whether a clause carries a severity marker.

 * A digit or a roman numeral usually marks the stage or degree of a separate
 * diagnosis (`диабет 2 типа`, `ХБП III`), so such a clause is not a modifier of
 * the arrhythmia. Digits are checked on the raw text because normalization
 * folds some of them (`3`, `6`, `0`) onto letters.
 */
function hasSeverityMarker(text: string): boolean {
  if (/\d/u.test(text)) {
    return true
  }

  return /(?:^|\s)[ivx]+(?=\s|$)/iu.test(text.trim())
}
