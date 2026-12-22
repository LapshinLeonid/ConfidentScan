import type { DocumentFieldKey } from '@/domain/document/sectionCaptions.ts'
import {
  DOCUMENT_FIELD_KEYS,
  FIELD_CAPTIONS,
  FIELD_MATCH_THRESHOLD,
  captionSimilarity,
  normalizeCaption,
} from '@/domain/document/sectionCaptions.ts'
import {
  missingExtraction,
  type FieldCaptionMatchOptions,
  type FieldExtractionDetail,
} from '@/application/services/FieldExtractionShared.ts'

/**
 * Default relaxation of the field threshold for caption-like windows.
 *
 * A caption window that is followed by a colon is a label (the layout analysis
 * marks such lines as heading candidates), so a slightly distorted signature
 * may still be accepted there. The strict {@link FIELD_MATCH_THRESHOLD} is kept
 * for every other window, so the relaxation never widens the matcher globally.
 */
const DEFAULT_HEADING_MATCH_RELAXATION = 0.05

/**
 * A word recognized in a section text together with its position.
 *
 * Offsets are code-unit indices into the source text, so a value can be sliced
 * out of the original string without re-serializing the recognized words.
 */
interface TextToken {
  /** Recognized word. */
  readonly text: string

  /** Index of the first character of the word in the source text. */
  readonly start: number

  /** Index just past the last character of the word in the source text. */
  readonly end: number
}

/** A field caption recognized as a run of consecutive tokens. */
interface CaptionMatch {
  /** Field introduced by the recognized caption. */
  readonly key: DocumentFieldKey

  /** Index of the first token of the caption. */
  readonly startToken: number

  /** Index of the last token of the caption. */
  readonly endToken: number

  /** Similarity score of the accepted match in the range `[0, 1]`. */
  readonly score: number

  /** Known caption that produced the accepted match. */
  readonly caption: string

  /** Recognized signature the caption was matched against. */
  readonly recognizedText: string
}

/**
 * Describe how a field value is extracted from a section body.
 *
 * The signature of the field is located first, then the value runs from the end
 * of the signature up to the start of the next field (or the end of the
 * section). The end of the value is the first token that either starts a known
 * field signature or looks like an unknown label (a token followed by a colon),
 * so a field this module does not know about still terminates the value.
 * Locating both boundaries token by token makes the algorithm independent of
 * line breaks, so a signature and its value may share a line or be wrapped over
 * several lines. The recognized signature, the matched caption, the match score
 * and the source fragment are reported alongside the cleaned value so the
 * extraction can be explained.
 */
export function extractFieldValueDetail(
  text: string,
  key: DocumentFieldKey,
  options: FieldCaptionMatchOptions,
): FieldExtractionDetail {
  const tokens = tokenize(text)
  const relaxation = clampUnitInterval(
    options.headingMatchRelaxation ?? DEFAULT_HEADING_MATCH_RELAXATION,
  )
  const caption = findFieldCaption(tokens, key, text, relaxation)

  if (!caption) {
    return missingExtraction('Подпись поля не найдена в разделе', 'caption-not-found')
  }

  const valueStart = tokens[caption.endToken]?.end ?? text.length
  const boundaryToken = findNextBoundaryToken(tokens, caption.endToken + 1, text, relaxation)
  const valueEnd =
    boundaryToken === null ? text.length : (tokens[boundaryToken]?.start ?? text.length)
  const raw = text.slice(valueStart, valueEnd)
  const cleaned = cleanFieldValue(raw)
  const sourceText = raw.trim().length > 0 ? raw.trim() : null

  if (cleaned.length === 0) {
    return {
      value: null,
      matchedCaption: caption.caption,
      recognizedCaption: caption.recognizedText,
      matchScore: caption.score,
      sourceText,
      missingReason: 'Подпись поля найдена, но значение после неё отсутствует',
      reasonCode: 'value-not-found',
      warnings: [],
      evidence: [],
    }
  }

  return {
    value: cleaned,
    matchedCaption: caption.caption,
    recognizedCaption: caption.recognizedText,
    matchScore: caption.score,
    sourceText,
    missingReason: null,
    reasonCode: null,
    warnings: [],
    evidence: [],
  }
}

/** Clamp a value to the closed range `[0, 1]`, folding non-finite values to `0`. */
function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.min(1, Math.max(0, value))
}

/** Find the first caption of the given field in the token stream. */
function findFieldCaption(
  tokens: readonly TextToken[],
  key: DocumentFieldKey,
  text: string,
  relaxation: number,
): CaptionMatch | null {
  for (let start = 0; start < tokens.length; start += 1) {
    const match = matchCaptionWindow(tokens, start, text, relaxation)

    if (match && match.key === key) {
      return match
    }
  }

  return null
}

/**
 * Find the first token at or after `from` that starts the next field.
 *
 * A token ends the value when it starts a known field caption or when it is an
 * unknown label, recognized by a colon that follows it. The label check keeps
 * fields this module does not know about (for example «Пол» or «СНИЛС») from
 * being merged into the extracted value.
 */
function findNextBoundaryToken(
  tokens: readonly TextToken[],
  from: number,
  text: string,
  relaxation: number,
): number | null {
  for (let start = from; start < tokens.length; start += 1) {
    if (matchCaptionWindow(tokens, start, text, relaxation) || isLabelToken(tokens[start], text)) {
      return start
    }
  }

  return null
}

/**
 * Check whether a token introduces a label.
 *
 * A label is a word followed, ignoring spaces, by a colon. The token itself is
 * not modified; only its position in the source text is inspected.
 */
function isLabelToken(token: TextToken | undefined, text: string): boolean {
  if (!token) {
    return false
  }

  let index = token.end
  while (index < text.length && /\s/u.test(text.charAt(index))) {
    index += 1
  }

  return text.charAt(index) === ':'
}

/**
 * Match the best field caption that starts at the given token.
 *
 * Every known caption of every field is compared with the token window of the
 * same length, so the signature may be recognized with small OCR errors. Among
 * the accepted matches the one spanning the most words wins, and the score
 * breaks ties, which keeps the full «Фамилия, имя, отчество (при наличии)»
 * from being reduced to its shorter alias when both are present. A longer
 * caption is only accepted when it is similar enough on its own, so value
 * words that follow a short signature are never swallowed into the caption.
 *
 * A window that is followed by a colon is a label, which the layout analysis
 * marks as a heading candidate; such a window is matched with the relaxed
 * threshold, so a signature distorted slightly past the strict threshold is
 * still recognized without widening the matcher for ordinary text.
 */
function matchCaptionWindow(
  tokens: readonly TextToken[],
  start: number,
  text: string,
  relaxation: number,
): CaptionMatch | null {
  let best: CaptionMatch | null = null

  for (const key of DOCUMENT_FIELD_KEYS) {
    for (const caption of FIELD_CAPTIONS[key]) {
      const words = captionWords(caption)
      const endToken = start + words.length - 1

      if (words.length === 0 || endToken >= tokens.length) {
        continue
      }

      const windowText = tokens
        .slice(start, endToken + 1)
        .map((token) => normalizeCaption(token.text))
        .join(' ')
      const score = captionSimilarity(windowText, caption)
      const threshold = isLabelWindow(tokens, endToken, text)
        ? Math.max(0, FIELD_MATCH_THRESHOLD - relaxation)
        : FIELD_MATCH_THRESHOLD

      if (score < threshold) {
        continue
      }

      const recognizedText = tokens
        .slice(start, endToken + 1)
        .map((token) => token.text)
        .join(' ')

      if (best === null) {
        best = { key, startToken: start, endToken, score, caption, recognizedText }
        continue
      }

      const bestWords = best.endToken - best.startToken + 1
      if (words.length > bestWords || (words.length === bestWords && score > best.score)) {
        best = { key, startToken: start, endToken, score, caption, recognizedText }
      }
    }
  }

  return best
}

/**
 * Check whether the caption window is a label.
 *
 * A label is a signature followed, ignoring whitespace and the punctuation that
 * closes the signature (brackets, quotes, dots and commas), by a colon. The
 * layout analysis flags such short colon-terminated lines as heading
 * candidates, so this is the textual signal that lets a distorted caption be
 * matched with the relaxed threshold.
 */
function isLabelWindow(tokens: readonly TextToken[], endToken: number, text: string): boolean {
  const token = tokens[endToken]
  if (!token) {
    return false
  }

  let index = token.end
  while (index < text.length && /[\s)\]}>»"'.,;]/u.test(text.charAt(index))) {
    index += 1
  }

  return text.charAt(index) === ':'
}

/** Split a caption into its normalized words. */
function captionWords(caption: string): string[] {
  return normalizeCaption(caption)
    .split(' ')
    .filter((word) => word.length > 0)
}

/** Split a text into recognized words with their source offsets. */
function tokenize(text: string): TextToken[] {
  const pattern = /\p{L}[\p{L}\p{M}\p{N}]*|\p{N}+/gu
  const tokens: TextToken[] = []
  let match = pattern.exec(text)

  while (match !== null) {
    tokens.push({ text: match[0], start: match.index, end: match.index + match[0].length })
    match = pattern.exec(text)
  }

  return tokens
}

/**
 * Clean a raw field value.
 *
 * Technical symbols and digits that the OCR may have mixed into the value are
 * replaced with spaces, whitespace is collapsed into single spaces and stray
 * punctuation at the edges is removed. Letters, combining marks, hyphens,
 * apostrophes and periods are kept, so hyphenated surnames and initials
 * survive the cleaning.
 */
function cleanFieldValue(raw: string): string {
  return raw
    .replace(/[^\p{L}\p{M}\s'.-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[^\p{L}]+/u, '')
    .replace(/[^\p{L}]+$/u, '')
    .trim()
}
