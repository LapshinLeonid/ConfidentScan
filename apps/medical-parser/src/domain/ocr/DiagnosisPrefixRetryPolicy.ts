import type { TextBounds } from '@/domain/document/TextBounds.ts'

/**
 * Pure policy for a bounded re-recognition of an ICD-10 diagnosis prefix.
 *
 * A small or blurry diagnosis line is frequently recognized without the
 * leading letter of its ICD-10 code (`48 2 …` instead of `I48.2 …`), because a
 * single full-line crop compresses the code too much for the recognizer. The
 * policy re-reads only the left part of the very same working image, at the
 * recognizer's native height, so the leading glyph is seen at a higher
 * resolution. The module stays free of any ONNX Runtime, canvas or application
 * dependency: it turns a decoded first-pass text plus its CTC alignment into a
 * bounded crop plan, and later turns the recognized crops into a verdict.
 *
 * Nothing here fabricates a code. When the evidence is incomplete the policy
 * reports a skip or a rejection with a reason, and the caller keeps the raw
 * recognition untouched.
 */

/** Exact label a supported diagnosis line must open with, after normalization. */
export const DIAGNOSIS_PREFIX_LABEL = 'основное заболевание'

/**
 * Characters that may stand for the leading Latin `I` of an ICD-10 code.
 *
 * On a small or blurry fragment the letter `I` is frequently recognized as the
 * digit `1`, the lowercase `l`, a vertical bar or the Cyrillic `І`. Every such
 * variant is accepted so a damaged code is still recognized as a code, while
 * the acceptance rule still requires at least one crop to carry a literal `I`.
 */
export const ICD_CODE_LEADING_GLYPHS: ReadonlySet<string> = new Set([
  'I',
  'i',
  'l',
  'L',
  '1',
  '|',
  'і',
  'І',
])

/**
 * Minimum confidence, in the `0..1` range, of the recovered code's leading glyph.
 *
 * The gate is applied to the glyph that carries the ICD-10 leading letter (the
 * character right after the main-diagnosis label), never to the first glyph of
 * the crop, which is the label's own first character.
 */
export const PREFIX_RETRY_MIN_LEADING_GLYPH_CONFIDENCE = 0.8

/** Horizontal margin, in line heights, added after the first anchor word. */
export const PREFIX_RETRY_FIRST_WORD_MARGIN = 1

/** Horizontal margin, in line heights, added after the second anchor word. */
export const PREFIX_RETRY_SECOND_WORD_MARGIN = 1.5

/** Which of the two bounded prefix crops produced an alternative. */
export type DiagnosisPrefixRetryVariant = 'first-word' | 'second-word'

/**
 * Geometry of the first-pass block, in working-image pixels.
 *
 * `rotated` marks a slanted line, whose prefix cannot be re-read from an
 * axis-aligned crop, so the policy skips it.
 */
export interface DiagnosisPrefixRetryGeometry {
  /** Horizontal offset of the block. */
  readonly x: number

  /** Vertical offset of the block. */
  readonly y: number

  /** Width of the block. */
  readonly width: number

  /** Height of the block. */
  readonly height: number

  /** Whether the block carries a baseline rotation. */
  readonly rotated?: boolean
}

/**
 * One bounded prefix crop the recognizer should re-read.
 *
 * The crop always starts at the left edge of the first-pass block and reaches
 * just past an anchor word, so it never shifts the original block and never
 * spans the whole line.
 */
export interface DiagnosisPrefixRetryCropPlan {
  /** Which anchor word the crop reaches past. */
  readonly variant: DiagnosisPrefixRetryVariant

  /** Bounds of the crop in working-image pixels. */
  readonly bounds: TextBounds
}

/** Plan of the two bounded prefix crops of a supported diagnosis line. */
export interface DiagnosisPrefixRetryPlan {
  /** First word after the code, used as the primary anchor. */
  readonly firstAnchorWord: string

  /** Second word after the code, used as the secondary anchor. */
  readonly secondAnchorWord: string

  /** The two crops, in reading order. */
  readonly crops: readonly [DiagnosisPrefixRetryCropPlan, DiagnosisPrefixRetryCropPlan]
}

/** Outcome of planning a bounded prefix retry for one block. */
export type DiagnosisPrefixRetryDecision =
  | { readonly applicable: true; readonly plan: DiagnosisPrefixRetryPlan }
  | { readonly applicable: false; readonly reason: string }

/**
 * Minimal CTC alignment step the policy consumes.
 *
 * The recognizer's decoder reports, for every emitted glyph, the character
 * range it covers and the time steps it spans. The policy only needs the end
 * step of a glyph to map it to a horizontal position; the interface is kept
 * structural so the infrastructure decoder can satisfy it without a dependency
 * on this module.
 */
export interface DiagnosisPrefixRetryAlignmentStep {
  /** UTF-16 offset of the glyph inside the decoded text. */
  readonly offset: number

  /** UTF-16 length of the glyph inside the decoded text. */
  readonly length: number

  /** First time step of the glyph's consecutive class run. */
  readonly startStep: number

  /** Exclusive end time step of the glyph's consecutive class run. */
  readonly endStepExclusive: number
}

/** Inputs the policy needs to plan a bounded prefix retry. */
export interface DiagnosisPrefixRetryPlanningInput {
  /** Decoded first-pass text of the block. */
  readonly text: string

  /** CTC alignment of the first-pass decode, in reading order. */
  readonly alignment: readonly DiagnosisPrefixRetryAlignmentStep[]

  /** Number of time steps the recognizer produced for the block. */
  readonly timeSteps: number

  /** Axis-aligned geometry of the first-pass block. */
  readonly geometry: DiagnosisPrefixRetryGeometry
}

/**
 * One additional prefix crop and its recognition outcome.
 *
 * `recognized` is `false` when the recognizer produced no usable text for the
 * crop, in which case `reason` explains why and `text` is `null`.
 */
export interface DiagnosisPrefixRetryCrop {
  /** Which anchor word the crop reached past. */
  readonly variant: DiagnosisPrefixRetryVariant

  /** Bounds of the crop in original-image pixels. */
  readonly bounds: TextBounds

  /** Recognizer input width in pixels. */
  readonly inputWidth: number

  /** Recognizer input height in pixels. */
  readonly inputHeight: number

  /** Decoded text of the crop, or `null` when recognition failed. */
  readonly text: string | null

  /**
   * Confidence of the recovered code's leading glyph in the `0..1` range, or
   * `null` when it is unavailable.
   *
   * The crop opens with the main-diagnosis label, so this is the confidence of
   * the glyph right after the label (the ICD-10 leading letter), not of the
   * crop's first emitted character.
   */
  readonly leadingGlyphConfidence: number | null

  /** Whether the crop produced usable text. */
  readonly recognized: boolean

  /** Reason the crop was skipped or failed, or `null` when it succeeded. */
  readonly reason: string | null
}

/** Overall status of the additional prefix recognition of one block. */
export type DiagnosisPrefixRetryStatus = 'confirmed' | 'rejected' | 'skipped'

/**
 * Evidence gathered by the additional prefix recognition of one block.
 *
 * The payload is deliberately small: the two crop records, the anchor words
 * the crops had to reproduce and, when the evidence is consistent, the
 * recognized code prefix. Crops, tensors and full CTC logits are never kept.
 */
export interface DiagnosisPrefixRetryEvidence {
  /** Overall status of the retry. */
  readonly status: DiagnosisPrefixRetryStatus

  /** Reason the retry was skipped or rejected, or `null` when confirmed. */
  readonly reason: string | null

  /** First word after the code the crops had to reproduce. */
  readonly firstAnchorWord: string | null

  /** Second word after the code the longer crop had to reproduce. */
  readonly secondAnchorWord: string | null

  /** Recognized code prefix (for example `I48 2`) when confirmed, else `null`. */
  readonly confirmedCode: string | null

  /** The two additional crops, in reading order. */
  readonly crops: readonly DiagnosisPrefixRetryCrop[]
}

/** Verdict of assessing a retry evidence payload. */
export interface DiagnosisPrefixRetryAssessment {
  /** Whether the two crops agree on a restorable code prefix. */
  readonly confirmed: boolean

  /** Recognized code prefix when confirmed, else `null`. */
  readonly code: string | null

  /** Reason the evidence was rejected, or `null` when confirmed. */
  readonly reason: string | null
}

/** Parsed code prefix of a retry crop. */
interface ParsedPrefixCrop {
  /** Leading glyph recognized before the digits. */
  readonly glyph: string

  /** Separator recognized between the two digits and the subtype digit. */
  readonly separator: string

  /** Subtype digit recognized after the separator. */
  readonly subtype: string

  /** First word after the code. */
  readonly firstWord: string

  /** Second word after the code, or `null` when the crop stopped earlier. */
  readonly secondWord: string | null
}

/** Identify lines worth reporting a retry decision for, independently of eligibility. */
export function isDiagnosisPrefixRetryCandidate(text: string): boolean {
  const colon = text.search(/[:：]/u)
  return (
    matchDiagnosisLabel(text) !== null ||
    matchIncomplete48Prefix(text.trimStart()) !== null ||
    (colon >= 0 && matchIncomplete48Prefix(text.slice(colon + 1).trimStart()) !== null)
  )
}

/**
 * Plan a bounded prefix retry for one block, or explain why it does not apply.
 *
 * The block qualifies only when it opens with the exact main-diagnosis label,
 * is immediately followed by an incomplete `48` family prefix (two digits, a
 * dot or space and one subtype digit, then a space and letter text) and exposes
 * two fully present anchor words. The two crops are taken from the left edge of
 * the block and reach just past the first and the second anchor word; they must
 * be wider than the code region, must differ from each other and must not span
 * the whole line.
 *
 * Args:
 *   input: First-pass text, alignment and geometry of the block.
 *
 * Returns:
 *   The crop plan when the block qualifies, or a skip decision with a reason.
 */
export function planDiagnosisPrefixRetry(
  input: DiagnosisPrefixRetryPlanningInput,
): DiagnosisPrefixRetryDecision {
  const { text, alignment, timeSteps, geometry } = input

  if (geometry.rotated === true) {
    return skipRetry('the block is rotated')
  }

  if (!Number.isFinite(timeSteps) || timeSteps <= 0) {
    return skipRetry('the CTC time steps are missing')
  }

  if (!(geometry.width > 0) || !(geometry.height > 0)) {
    return skipRetry('the block geometry is degenerate')
  }

  const label = matchDiagnosisLabel(text)
  if (label === null) {
    return skipRetry('the line does not open with the main-diagnosis label')
  }

  const body = text.slice(label.end)
  const prefix = matchIncomplete48Prefix(body)
  if (prefix === null) {
    return skipRetry('the line does not open with an incomplete 48 prefix')
  }

  const remainder = body.slice(prefix.end)
  if (hasAdditionalCodeToken(remainder)) {
    return skipRetry('the line carries more than one diagnosis code')
  }

  const firstWordEnd = indexOfWhitespace(body, prefix.end)
  if (firstWordEnd === -1) {
    return skipRetry('the first anchor word is not fully present')
  }

  const secondWordStart = skipWhitespace(body, firstWordEnd)
  const secondWordEnd = indexOfWhitespace(body, secondWordStart)
  if (secondWordEnd === -1) {
    return skipRetry('the second anchor word is not fully present')
  }

  const firstWord = body.slice(prefix.end, firstWordEnd)
  const secondWord = body.slice(secondWordStart, secondWordEnd)
  if (!isLetterWord(firstWord) || !isLetterWord(secondWord)) {
    return skipRetry('an anchor word is not a letter word')
  }

  const bodyOffset = label.end
  const codeEndStep = endStepForChar(alignment, bodyOffset + prefix.codeEnd - 1)
  const firstWordEndStep = endStepForChar(alignment, bodyOffset + firstWordEnd - 1)
  const secondWordEndStep = endStepForChar(alignment, bodyOffset + secondWordEnd - 1)
  if (codeEndStep === null || firstWordEndStep === null || secondWordEndStep === null) {
    return skipRetry('the CTC alignment does not cover the code and anchor words')
  }

  const rightEdge = geometry.x + geometry.width
  const codeRight = geometry.x + (codeEndStep / timeSteps) * geometry.width
  const cropRightFirst = Math.min(
    rightEdge,
    geometry.x +
      (firstWordEndStep / timeSteps) * geometry.width +
      PREFIX_RETRY_FIRST_WORD_MARGIN * geometry.height,
  )
  const cropRightSecond = Math.min(
    rightEdge,
    geometry.x +
      (secondWordEndStep / timeSteps) * geometry.width +
      PREFIX_RETRY_SECOND_WORD_MARGIN * geometry.height,
  )

  if (!(cropRightFirst > codeRight) || !(cropRightSecond > codeRight)) {
    return skipRetry('a crop would not extend past the code region')
  }

  if (cropRightFirst === cropRightSecond) {
    return skipRetry('the two crops would be identical')
  }

  if (!(cropRightFirst < rightEdge) || !(cropRightSecond < rightEdge)) {
    return skipRetry('a crop would span the whole line')
  }

  return {
    applicable: true,
    plan: {
      firstAnchorWord: firstWord,
      secondAnchorWord: secondWord,
      crops: [
        {
          variant: 'first-word',
          bounds: {
            x: geometry.x,
            y: geometry.y,
            width: cropRightFirst - geometry.x,
            height: geometry.height,
          },
        },
        {
          variant: 'second-word',
          bounds: {
            x: geometry.x,
            y: geometry.y,
            width: cropRightSecond - geometry.x,
            height: geometry.height,
          },
        },
      ],
    },
  }
}

/**
 * Assess whether two retry crops restore the same ICD-10 code prefix.
 *
 * The crops are correlated, so the acceptance rule is intentionally strict:
 * both must reproduce the same label and the same anchor words, expose an
 * explicit leading glyph before the digits, agree on the two digits `48` and on
 * the subtype digit, carry a leading-glyph confidence of at least
 * {@link PREFIX_RETRY_MIN_LEADING_GLYPH_CONFIDENCE}, and at least one of them
 * must expose a literal Latin `I`. The longer crop must also reproduce the
 * second anchor word.
 *
 * Args:
 *   evidence: Crop records and anchor words gathered by the retry pass.
 *
 * Returns:
 *   The verdict: the recognized code prefix when the crops agree, or a reason.
 */
export function assessDiagnosisPrefixRetry(
  evidence: DiagnosisPrefixRetryEvidence,
): DiagnosisPrefixRetryAssessment {
  const firstCrop = evidence.crops.find((crop) => crop.variant === 'first-word')
  const secondCrop = evidence.crops.find((crop) => crop.variant === 'second-word')

  if (firstCrop === undefined || secondCrop === undefined) {
    return rejectRetry('both prefix crops are required')
  }

  if (!firstCrop.recognized || !secondCrop.recognized) {
    return rejectRetry('a prefix crop was not recognized')
  }

  const first = parsePrefixCrop(firstCrop.text)
  const second = parsePrefixCrop(secondCrop.text)
  if (first === null || second === null) {
    return rejectRetry('a prefix crop did not expose a code prefix')
  }

  if (first.subtype !== second.subtype) {
    return rejectRetry('the subtype digits of the two crops disagree')
  }

  if (first.glyph !== 'I' && second.glyph !== 'I') {
    return rejectRetry('neither crop exposed a literal leading I')
  }

  if (!meetsGlyphConfidence(firstCrop.leadingGlyphConfidence)) {
    return rejectRetry('the first-word crop leading glyph is not confident enough')
  }

  if (!meetsGlyphConfidence(secondCrop.leadingGlyphConfidence)) {
    return rejectRetry('the second-word crop leading glyph is not confident enough')
  }

  if (first.firstWord !== second.firstWord) {
    return rejectRetry('the two crops disagree on the first anchor word')
  }

  if (second.secondWord === null) {
    return rejectRetry('the longer crop did not expose the second anchor word')
  }

  if (evidence.firstAnchorWord !== null && first.firstWord !== evidence.firstAnchorWord) {
    return rejectRetry('the first anchor word does not match the recognized line')
  }

  if (evidence.secondAnchorWord !== null && second.secondWord !== evidence.secondAnchorWord) {
    return rejectRetry('the second anchor word does not match the recognized line')
  }

  const literalCrop = first.glyph === 'I' ? first : second

  return {
    confirmed: true,
    code: `I48${literalCrop.separator}${literalCrop.subtype}`,
    reason: null,
  }
}

/** Build a skip decision. */
function skipRetry(reason: string): DiagnosisPrefixRetryDecision {
  return { applicable: false, reason }
}

/** Build a rejected assessment. */
function rejectRetry(reason: string): DiagnosisPrefixRetryAssessment {
  return { confirmed: false, code: null, reason }
}

/** Check whether a leading-glyph confidence reaches the acceptance threshold. */
function meetsGlyphConfidence(confidence: number | null): boolean {
  return confidence !== null && confidence >= PREFIX_RETRY_MIN_LEADING_GLYPH_CONFIDENCE
}

/**
 * Match the exact main-diagnosis label at the start of a line.
 *
 * The text before the first colon is collapsed and lower-cased and compared
 * with {@link DIAGNOSIS_PREFIX_LABEL}; the match is exact, never fuzzy, so a
 * distorted or unrelated caption is not accepted. The returned `end` points at
 * the first character after the colon and any following whitespace.
 *
 * Args:
 *   text: Decoded first-pass text of the block.
 *
 * Returns:
 *   The label extent, or `null` when the line does not open with the label.
 */
function matchDiagnosisLabel(text: string): { readonly end: number } | null {
  const colon = text.search(/[:：]/u)
  if (colon === -1) {
    return null
  }

  const label = collapseWhitespace(text.slice(0, colon)).toLowerCase()
  if (label !== DIAGNOSIS_PREFIX_LABEL) {
    return null
  }

  let end = colon + 1
  while (end < text.length && isWhitespace(text[end])) {
    end += 1
  }

  return { end }
}

/**
 * Match an incomplete `48` family prefix right after the label.
 *
 * The prefix is two digits `48`, a dot or a space and one subtype digit,
 * followed by whitespace and letter text. A canonical code with a leading
 * letter (for example `I48.2`) or a normalizable `148 2` is deliberately not
 * matched, because those are already handled by the regular normalization.
 *
 * Args:
 *   body: Line text after the label.
 *
 * Returns:
 *   The end of the prefix and the end of the code, or `null` when absent.
 */
function matchIncomplete48Prefix(
  body: string,
): { readonly end: number; readonly codeEnd: number } | null {
  const match = /^48([. ])(\d)(\s+)(?=\p{L})/u.exec(body)
  if (match === null) {
    return null
  }

  return { end: match[0].length, codeEnd: 4 }
}

/**
 * Check whether a text carries a second code-like token.
 *
 * A standalone two- or three-digit number or a bare ICD-10 code is treated as
 * another diagnosis code, which keeps a line that holds several codes from
 * being restored.
 *
 * Args:
 *   text: Line text after the recognized prefix.
 *
 * Returns:
 *   `true` when a second code-like token is present.
 */
function hasAdditionalCodeToken(text: string): boolean {
  for (const token of text.split(/\s+/u)) {
    const word = token.replace(/[.,;:]+$/u, '')
    if (/^\d{2,3}$/u.test(word) || /^[Il1|іІi]\d{2}/u.test(word)) {
      return true
    }
  }

  return false
}

/**
 * Parse the code prefix of a retry crop.
 *
 * The crop opens with the same main-diagnosis label, followed by a leading
 * glyph, the two digits `48`, a dot or a space and the subtype digit, then
 * whitespace and the first word; the second word is captured when the crop
 * reaches it.
 *
 * Args:
 *   text: Decoded text of the crop, or `null`.
 *
 * Returns:
 *   The parsed prefix, or `null` when the crop does not expose one.
 */
function parsePrefixCrop(text: string | null): ParsedPrefixCrop | null {
  if (text === null) {
    return null
  }

  const label = matchDiagnosisLabel(text)
  if (label === null) {
    return null
  }

  const match = /^(.)48([. ])(\d)(\s+)(\S+)(?:\s+(\S+))?/u.exec(text.slice(label.end))
  if (match === null) {
    return null
  }

  const glyph = match[1] ?? ''
  if (!ICD_CODE_LEADING_GLYPHS.has(glyph)) {
    return null
  }

  return {
    glyph,
    separator: match[2] ?? ' ',
    subtype: match[3] ?? '',
    firstWord: trimWordPunctuation(match[5] ?? ''),
    secondWord: match[6] === undefined ? null : trimWordPunctuation(match[6]),
  }
}

/**
 * Offset of the code's leading glyph inside a decoded retry crop.
 *
 * The crop opens with the main-diagnosis label, so the glyph that carries the
 * ICD-10 leading letter is not the first glyph of the crop: it sits right after
 * the label. The offset is returned in UTF-16 units, so a caller can map it
 * back onto the CTC alignment and read the confidence of that very glyph
 * instead of the confidence of the label's first character.
 *
 * Args:
 *   text: Decoded text of the crop, or `null`.
 *
 * Returns:
 *   The offset of the leading glyph, or `null` when the crop does not expose a
 *   code prefix.
 */
export function prefixLeadingGlyphOffset(text: string | null): number | null {
  if (text === null) {
    return null
  }

  const label = matchDiagnosisLabel(text)
  if (label === null) {
    return null
  }

  const body = text.slice(label.end)
  if (!/^(.)48([. ])(\d)/u.test(body)) {
    return null
  }

  if (!ICD_CODE_LEADING_GLYPHS.has(body[0] ?? '')) {
    return null
  }

  return label.end
}

/** Strip trailing punctuation from a recognized word. */
function trimWordPunctuation(word: string): string {
  return word.replace(/[.,;:!?]+$/u, '')
}

/**
 * Find the exclusive end step of the alignment glyph covering a character.
 *
 * Args:
 *   alignment: Alignment steps, in reading order.
 *   charIndex: Zero-based character index inside the decoded text.
 *
 * Returns:
 *   The exclusive end step of the covering glyph, or `null` when none covers
 *   the character.
 */
function endStepForChar(
  alignment: readonly DiagnosisPrefixRetryAlignmentStep[],
  charIndex: number,
): number | null {
  for (const step of alignment) {
    if (charIndex >= step.offset && charIndex < step.offset + step.length) {
      return step.endStepExclusive
    }
  }

  return null
}

/** Check whether a string is a word made only of letters and hyphens. */
function isLetterWord(word: string): boolean {
  return /^\p{L}[\p{L}-]*$/u.test(word)
}

/** Collapse every whitespace run into a single space and trim the edges. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim()
}

/** Check whether a character is whitespace. */
function isWhitespace(character: string | undefined): boolean {
  return character !== undefined && /\s/u.test(character)
}

/** Return the index of the first whitespace at or after `start`, or `-1`. */
function indexOfWhitespace(text: string, start: number): number {
  for (let index = start; index < text.length; index += 1) {
    if (isWhitespace(text[index])) {
      return index
    }
  }

  return -1
}

/** Return the index of the first non-whitespace at or after `start`. */
function skipWhitespace(text: string, start: number): number {
  let index = start
  while (index < text.length && isWhitespace(text[index])) {
    index += 1
  }

  return index
}
