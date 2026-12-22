import { extractFieldValueDetail } from '@/application/services/FieldCaptionMatcher.ts'
import {
  PATIENT_INFO_SECTION,
  isLineInsideSection,
  missingExtraction,
  runOr,
  sectionEvidence,
  type FieldCaptionMatchOptions,
  type FieldExtractionDetail,
  type RemovedFullNameToken,
} from '@/application/services/FieldExtractionShared.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import {
  FIELD_CAPTIONS,
  normalizeCaption,
  type DocumentFieldKey,
} from '@/domain/document/sectionCaptions.ts'
import { isTextLine, type TextLine } from '@/domain/document/TextLine.ts'
import { splitNativeLineRuns, type NativeLineRun } from '@confidentscan/text-layout'

/** Field extracted by this service. */
const FULL_NAME_KEY: DocumentFieldKey = 'fullName'

/**
 * Extract the patient full name from the "Сведения о пациенте" section.
 *
 * The section is located by its {@link DocumentSection.type}; a document that
 * does not contain that section yields `null` rather than a value guessed from
 * another part of the discharge.
 *
 * Args:
 *   sections: Sections produced by the document structure analysis.
 *   options: Optional caption-matching overrides.
 *
 * Returns:
 *   The extracted full name, or `null` when the section or the value is
 *   missing.
 */
export function extractPatientFullName(
  sections: readonly DocumentSection[],
  options: FieldCaptionMatchOptions = {},
): string | null {
  const section = sections.find((candidate) => candidate.type === PATIENT_INFO_SECTION)
  return extractFullName(section, options)
}

/**
 * Extract the patient full name from a "Сведения о пациенте" section.
 *
 * The function looks for the signature «Фамилия, имя, отчество (при наличии)»
 * (and its known aliases) inside the section body, takes the text that follows
 * it and stops before the next field signature such as «Дата рождения». A value
 * that is split over several lines is joined into a single string, and extra
 * whitespace and technical symbols are removed.
 *
 * A missing signature yields `null`. When only part of the name was recognized
 * the recognized part is returned as is: the extractor never reconstructs a
 * name that the OCR did not produce, so a value that is entirely missing or
 * unreadable stays `null` instead of being invented.
 *
 * Args:
 *   section: The "Сведения о пациенте" section, or `null`/`undefined` when the
 *     document has no such section.
 *   options: Optional caption-matching overrides.
 *
 * Returns:
 *   The cleaned full name, or `null` when it could not be extracted.
 */
export function extractFullName(
  section: DocumentSection | null | undefined,
  options: FieldCaptionMatchOptions = {},
): string | null {
  return describeFullNameExtraction(section, options).value
}

/**
 * Describe how the patient full name is extracted from a section.
 *
 * The function produces the same value as {@link extractFullName} together with
 * the recognized signature, the matched caption and the source fragment, so a
 * diagnostic report can explain a missing name. A missing section or an empty
 * body yields `null` with a reason instead of a guessed value.
 *
 * When the reconstructed layout lines are provided, the cleanup may additionally
 * drop a detached low-confidence Latin fragment that the OCR recognized far to
 * the right of the name on the very line the signature and value came from. The
 * geometry is used only as extra evidence: a value that cannot be tied to a
 * single native line, or whose detached tail is not a short, low-confidence
 * Latin fragment, keeps the previous result.
 *
 * Args:
 *   section: The "Сведения о пациенте" section, or `null`/`undefined`.
 *   options: Optional caption-matching overrides.
 *   lines: Layout lines reconstructed from the OCR blocks. When provided, they
 *     are used to recognize a detached tail through its geometry; when omitted,
 *     only the recognized text is used.
 *
 * Returns:
 *   A {@link FieldExtractionDetail} describing the extraction.
 */
export function describeFullNameExtraction(
  section: DocumentSection | null | undefined,
  options: FieldCaptionMatchOptions = {},
  lines: readonly TextLine[] = [],
): FieldExtractionDetail {
  if (!section) {
    return missingExtraction('Раздел «Сведения о пациенте» не найден', 'section-not-found')
  }

  if (section.text.trim().length === 0) {
    return missingExtraction(
      'Раздел «Сведения о пациенте» найден, но его текст пуст',
      'section-empty',
    )
  }

  const detail = extractFieldValueDetail(section.text, FULL_NAME_KEY, options)

  if (detail.value === null) {
    return detail
  }

  const cleaned = cleanFullNameValue(detail.value)

  if (!looksLikeFullName(cleaned.value)) {
    return {
      ...detail,
      value: null,
      missingReason: 'После подписи не распознано значение, похожее на ФИО',
      reasonCode: 'invalid-candidate',
    }
  }

  const detached = runOr(() => findDetachedLatinTail(section, detail, lines, options), null)

  if (detached !== null) {
    const value = stripSuffixTokens(cleaned.value, detached.removedTokens)

    if (value !== null) {
      return {
        ...detail,
        value,
        recognizedValue: detail.value,
        cleanupReason: combineCleanupReasons(cleaned.reason, detached.reason),
        removedTokens: [...cleaned.removedTokens, ...detached.removedTokens],
        reasonCode: null,
        evidence: [sectionEvidence(section)],
      }
    }
  }

  return {
    ...detail,
    value: cleaned.value,
    recognizedValue: cleaned.originalValue,
    cleanupReason: cleaned.reason,
    removedTokens: cleaned.removedTokens,
    reasonCode: null,
    evidence: [sectionEvidence(section)],
  }
}

/**
 * Normalized words of the full-name signature itself.
 *
 * The value is rejected when it reproduces one of these words, because that
 * means the signature leaked into the field (for example the `при наличии`
 * tail of «Фамилия, имя, отчество (при наличии)») instead of a name. The set is
 * deliberately limited to the signature of this very field, so a word that
 * happens to occur in an unrelated caption (for example `год` from «Дата
 * рождения (число, месяц, год)») never rejects a real name. Single-character
 * tokens (the initials of the `Ф. И. О.` signature) are excluded on purpose, so
 * a value written with initials such as `Иванов И. И.` is kept.
 */
const FULL_NAME_SIGNATURE_WORDS: ReadonlySet<string> = new Set(
  FIELD_CAPTIONS.fullName
    .flatMap((caption) => normalizeCaption(caption).split(' '))
    .filter((word) => word.length >= 2),
)

/**
 * Check whether a cleaned value plausibly is a person's full name.
 *
 * The check rejects the two shapes of OCR noise that the region around a
 * signature produces, so a value is never invented when the name itself was
 * not recognized:
 *
 * * a value with no word of two or more letters is a scattering of
 *   single-letter fragments rather than a name (for example `п I В`);
 * * a value that reproduces a word of the signature itself is the signature
 *   leaking into the field, not a name (for example `при наличии`).
 *
 * The check is otherwise permissive: it keeps any partially recognized name,
 * including a single-token name such as a surname recognized on its own.
 *
 * Args:
 *   value: Cleaned value extracted after the full-name signature.
 *
 * Returns:
 *   `true` when the value looks like a name.
 */
function looksLikeFullName(value: string): boolean {
  const words = normalizeCaption(value)
    .split(' ')
    .filter((word) => word.length > 0)

  if (!words.some((word) => word.length >= 2)) {
    return false
  }

  return !words.some((word) => FULL_NAME_SIGNATURE_WORDS.has(word))
}

/**
 * Match a token that is a full Cyrillic name component.
 *
 * A component is a run of Cyrillic letters that may carry inner hyphens, such
 * as `Иванова` or `Иванова-Петрова`. A single Cyrillic letter (an initial) is
 * not a full component, so a name written with initials is never treated as
 * three complete components.
 */
const FULL_NAME_COMPONENT_PATTERN = /^\p{Script=Cyrillic}[\p{Script=Cyrillic}\p{M}-]*$/u

/**
 * Match a stray token that is a single Latin character.
 *
 * The cursor of the photographed screen is often recognized as a lone Latin
 * `i`/`I`, which Tesseract attaches to a correctly recognized Cyrillic name.
 * A trailing period is tolerated because the value cleaning may keep it.
 */
const STRAY_LATIN_TOKEN_PATTERN = /^\p{Script=Latin}\.?$/u

/** Number of full name components a value must carry to be cleaned. */
const FULL_NAME_COMPONENT_COUNT = 3

/** Reason recorded when the full-name cleanup drops a stray token. */
const FULL_NAME_CLEANUP_REASON = 'Удалён посторонний одиночный латинский символ после ФИО'

/** Outcome of cleaning a recognized full-name value. */
interface FullNameCleanupResult {
  /** Cleaned value, equal to the input when nothing was removed. */
  readonly value: string

  /** Recognized value before the cleanup, or `null` when it was not changed. */
  readonly originalValue: string | null

  /** Reason the value was changed, or `null` when it was not changed. */
  readonly reason: string | null

  /** Tokens removed by the cleanup, in their order in the value. */
  readonly removedTokens: readonly RemovedFullNameToken[]
}

/**
 * Remove a stray single Latin character from a recognized full name.
 *
 * Tesseract occasionally appends the cursor of the photographed screen to a
 * correctly recognized name as a lone Latin `i`/`I`. The cleanup only touches
 * such a token when the value already carries three full Cyrillic name
 * components and the token sits after them, so a partially recognized name, a
 * name written with Cyrillic initials and a hyphenated name are never altered.
 * No name dictionary is used and no recognized letter is replaced inside a
 * component. The original value and the reason are returned so a caller can
 * record the change for diagnostics.
 *
 * Args:
 *   value: Cleaned value extracted after the full-name signature.
 *
 * Returns:
 *   A {@link FullNameCleanupResult} with the cleaned value and, when the value
 *   changed, the recognized value and the reason.
 */
function cleanFullNameValue(value: string): FullNameCleanupResult {
  const tokens = value.split(/\s+/u).filter((token) => token.length > 0)
  const lastComponent = nthFullNameComponent(tokens, FULL_NAME_COMPONENT_COUNT)

  if (lastComponent === null) {
    return { value, originalValue: null, reason: null, removedTokens: [] }
  }

  const kept: string[] = []
  const removedTokens: RemovedFullNameToken[] = []

  tokens.forEach((token, index) => {
    if (index > lastComponent && STRAY_LATIN_TOKEN_PATTERN.test(token)) {
      removedTokens.push({ token, reason: FULL_NAME_CLEANUP_REASON })
      return
    }

    kept.push(token)
  })

  if (removedTokens.length === 0) {
    return { value, originalValue: null, reason: null, removedTokens: [] }
  }

  return {
    value: kept.join(' '),
    originalValue: value,
    reason: FULL_NAME_CLEANUP_REASON,
    removedTokens,
  }
}

/**
 * Find the position of the n-th full Cyrillic name component.
 *
 * Args:
 *   tokens: Whitespace-separated tokens of a full-name value.
 *   position: One-based position of the component to locate.
 *
 * Returns:
 *   The zero-based index of the component, or `null` when the value carries
 *   fewer than `position` full components.
 */
function nthFullNameComponent(tokens: readonly string[], position: number): number | null {
  let seen = 0

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]

    if (token !== undefined && token.length >= 2 && FULL_NAME_COMPONENT_PATTERN.test(token)) {
      seen += 1

      if (seen === position) {
        return index
      }
    }
  }

  return null
}

/**
 * Match a short Latin fragment that may be a detached OCR tail.
 *
 * The fragment is one or two Latin letters, optionally wrapped in edge
 * punctuation, which is the shape the cursor of the photographed screen or a
 * stray glyph leaves next to a recognized name. Cyrillic letters and digits
 * are checked separately and disqualify the fragment, so a real name component
 * or a value is never matched.
 */
const DETACHED_LATIN_FRAGMENT_PATTERN = /^\p{Script=Latin}{1,2}$/u

/**
 * Highest confidence, on the `0..100` scale, a detached tail block may carry.
 *
 * A confidently recognized fragment is treated as real text, so it is never
 * dropped; only a fragment the OCR itself distrusts is a candidate.
 */
const DETACHED_TAIL_MAX_CONFIDENCE = 50

/** Reason recorded when the geometry cleanup drops a detached Latin tail. */
const DETACHED_TAIL_CLEANUP_REASON = 'Пространственно отделённый низкоуверенный фрагмент'

/** A detached low-confidence Latin tail recognized from the layout geometry. */
interface DetachedTailCleanup {
  /** Tokens the geometry cleanup removed from the recognized value. */
  readonly removedTokens: readonly RemovedFullNameToken[]

  /** Reason the recognized value was changed. */
  readonly reason: string
}

/**
 * Recognize a detached low-confidence Latin tail on the name's own line.
 *
 * The function ties the accepted signature and value to a single native line,
 * splits that line into spatial runs and treats the runs after the signature
 * run as a removable tail only when every condition holds at once: the
 * signature run carries the exact accepted signature and exactly three full
 * Cyrillic components, the tail is a short Latin fragment the OCR recognizes
 * with a known confidence below {@link DETACHED_TAIL_MAX_CONFIDENCE}, and the
 * tail tokens are exactly the suffix of the recognized value. Whenever the
 * evidence is incomplete — the value is spread over several lines, the line is
 * ambiguous, the signature is not reproduced exactly, or the tail is longer,
 * carries digits, another signature or a meaningful value — the function
 * returns `null` and the caller keeps the previous result.
 *
 * Args:
 *   section: The "Сведения о пациенте" section.
 *   detail: Detailed text-based full-name extraction.
 *   lines: Layout lines reconstructed from the OCR blocks.
 *   options: Optional caption-matching overrides.
 *
 * Returns:
 *   The recognized tail cleanup, or `null` when it does not apply.
 */
function findDetachedLatinTail(
  section: DocumentSection,
  detail: FieldExtractionDetail,
  lines: readonly TextLine[],
  options: FieldCaptionMatchOptions,
): DetachedTailCleanup | null {
  if (detail.value === null || detail.sourceText === null) {
    return null
  }

  const line = findSignatureSourceLine(section, detail, lines, options)

  if (line === null) {
    return null
  }

  const runs = splitNativeLineRuns(line)

  if (runs.length < 2) {
    return null
  }

  const head = runs[0]

  if (head === undefined || head.trailingGap <= head.threshold) {
    return null
  }

  const headDetail = extractFieldValueDetail(head.text, FULL_NAME_KEY, options)

  if (
    headDetail.value === null ||
    headDetail.matchedCaption !== detail.matchedCaption ||
    headDetail.matchScore !== 1 ||
    !hasExactlyThreeNameComponents(headDetail.value)
  ) {
    return null
  }

  const valueTokens = splitValueTokens(detail.value)
  const headTokens = splitValueTokens(headDetail.value)

  if (headTokens.length >= valueTokens.length) {
    return null
  }

  for (let index = 0; index < headTokens.length; index += 1) {
    if (valueTokens[index] !== headTokens[index]) {
      return null
    }
  }

  const tailTokens = valueTokens.slice(headTokens.length)
  const runTokens: string[] = []

  for (const run of runs.slice(1)) {
    if (!isDetachedLowConfidenceLatinRun(run)) {
      return null
    }

    runTokens.push(
      ...run.text
        .trim()
        .split(/\s+/u)
        .filter((token) => token.length > 0),
    )
  }

  if (!sameTokens(tailTokens, runTokens)) {
    return null
  }

  return {
    removedTokens: tailTokens.map((token) => ({ token, reason: DETACHED_TAIL_CLEANUP_REASON })),
    reason: DETACHED_TAIL_CLEANUP_REASON,
  }
}

/**
 * Find the unique native line the accepted signature and value came from.
 *
 * A candidate must carry a native-line identifier, sit inside the section
 * bounds, reproduce the recognized source fragment and the section body after
 * whitespace is collapsed, and yield the same accepted signature when the
 * value extractor runs on the line alone. The line is only accepted when
 * exactly one candidate matches, so a signature or value spread over several
 * lines, or a line recognized twice, leaves the previous result untouched.
 *
 * Args:
 *   section: The "Сведения о пациенте" section.
 *   detail: Detailed text-based full-name extraction.
 *   lines: Layout lines reconstructed from the OCR blocks.
 *   options: Optional caption-matching overrides.
 *
 * Returns:
 *   The matching line, or `null` when the match is missing or ambiguous.
 */
function findSignatureSourceLine(
  section: DocumentSection,
  detail: FieldExtractionDetail,
  lines: readonly TextLine[],
  options: FieldCaptionMatchOptions,
): TextLine | null {
  if (detail.sourceText === null) {
    return null
  }

  const source = collapseWhitespace(detail.sourceText)

  if (source.length === 0) {
    return null
  }

  const sectionText = collapseWhitespace(section.text)
  const candidates = lines.filter((line) =>
    isSignatureSourceLine(line, section, sectionText, source, detail, options),
  )

  return candidates.length === 1 ? candidates[0]! : null
}

/**
 * Check whether a single line carries the accepted signature and value.
 *
 * Args:
 *   line: Line to inspect.
 *   section: The "Сведения о пациенте" section.
 *   sectionText: Section body with whitespace collapsed.
 *   source: Recognized source fragment with whitespace collapsed.
 *   detail: Detailed text-based full-name extraction.
 *   options: Optional caption-matching overrides.
 *
 * Returns:
 *   `true` when the line reproduces the section body and the source fragment
 *   and yields the same accepted signature.
 */
function isSignatureSourceLine(
  line: TextLine,
  section: DocumentSection,
  sectionText: string,
  source: string,
  detail: FieldExtractionDetail,
  options: FieldCaptionMatchOptions,
): boolean {
  if (!isTextLine(line) || line.nativeLineId === undefined || !isLineInsideSection(line, section)) {
    return false
  }

  const lineText = collapseWhitespace(line.text)

  if (lineText.length === 0 || !sectionText.includes(lineText) || !lineText.includes(source)) {
    return false
  }

  const lineDetail = extractFieldValueDetail(line.text, FULL_NAME_KEY, options)

  return (
    lineDetail.matchedCaption === detail.matchedCaption &&
    lineDetail.recognizedCaption === detail.recognizedCaption
  )
}

/**
 * Check whether a spatial run is a removable detached Latin fragment.
 *
 * A run qualifies only when its confidence is known and below
 * {@link DETACHED_TAIL_MAX_CONFIDENCE}, it carries exactly one token, and that
 * token is a short Latin fragment without digits or a colon. A confidently
 * recognized run, a run with several words, a run with digits, a signature or
 * a meaningful value therefore never qualifies.
 */
function isDetachedLowConfidenceLatinRun(run: NativeLineRun): boolean {
  if (run.confidence === null || run.confidence >= DETACHED_TAIL_MAX_CONFIDENCE) {
    return false
  }

  const tokens = run.text
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length > 0)

  if (tokens.length !== 1) {
    return false
  }

  return isDetachedLatinFragment(tokens[0]!)
}

/**
 * Check whether a token is a short Latin fragment with optional edge punctuation.
 *
 * The token must not carry Cyrillic letters, digits or a colon; after its edge
 * punctuation is stripped it must be one or two Latin letters.
 */
function isDetachedLatinFragment(token: string): boolean {
  if (/[\p{Script=Cyrillic}\p{N}]/u.test(token) || token.includes(':')) {
    return false
  }

  const core = token.replace(/^[^\p{L}]+/u, '').replace(/[^\p{L}]+$/u, '')

  return DETACHED_LATIN_FRAGMENT_PATTERN.test(core)
}

/**
 * Check whether a value carries exactly three full Cyrillic name components.
 *
 * Every whitespace-separated token must be a full component of two or more
 * letters, so a name written with initials, a partially recognized name or a
 * value with an extra token is rejected.
 */
function hasExactlyThreeNameComponents(value: string): boolean {
  const tokens = splitValueTokens(value)

  if (tokens.length !== FULL_NAME_COMPONENT_COUNT) {
    return false
  }

  return tokens.every((token) => token.length >= 2 && FULL_NAME_COMPONENT_PATTERN.test(token))
}

/** Split a value into non-empty whitespace-separated tokens. */
function splitValueTokens(value: string): string[] {
  return value.split(/\s+/u).filter((token) => token.length > 0)
}

/** Check that two token lists are equal in order. */
function sameTokens(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((token, index) => token === right[index])
}

/**
 * Remove a confirmed tail from the cleaned value.
 *
 * The value is changed only when the removed tokens are exactly its suffix, so
 * the recognized letters of the name are never rewritten. When the suffix does
 * not match, `null` is returned and the caller keeps the previous result.
 */
function stripSuffixTokens(
  value: string,
  removedTokens: readonly RemovedFullNameToken[],
): string | null {
  const valueTokens = splitValueTokens(value)
  const suffix = removedTokens.map((removed) => removed.token)

  if (suffix.length === 0 || suffix.length >= valueTokens.length) {
    return null
  }

  const tail = valueTokens.slice(valueTokens.length - suffix.length)

  if (!sameTokens(tail, suffix)) {
    return null
  }

  return valueTokens.slice(0, valueTokens.length - suffix.length).join(' ')
}

/** Join the reasons of two cleanups, dropping the empty ones. */
function combineCleanupReasons(first: string | null, second: string | null): string | null {
  const reasons = [first, second].filter(
    (reason): reason is string => reason !== null && reason.length > 0,
  )

  return reasons.length === 0 ? null : reasons.join('; ')
}

/** Collapse every run of whitespace into a single space and trim the result. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}
