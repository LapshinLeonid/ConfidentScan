import type { DocumentSectionType } from '@/domain/document/DocumentSection.ts'

/**
 * Canonical captions and aliases for the target document sections.
 *
 * Each key is a {@link DocumentSectionType} and the value lists every heading
 * that may introduce that section: the canonical wording first, followed by
 * abbreviations and alternative phrasings used by different medical
 * organizations. Matching is done against these strings by
 * {@link matchSectionCaption} and tolerates OCR noise.
 */
export const SECTION_CAPTIONS: Readonly<Record<DocumentSectionType, readonly string[]>> = {
  patientInfo: [
    'Сведения о пациенте',
    'Сведения о больном',
    'Сведения о пациенте (больном)',
    'Общие сведения о пациенте',
    'Пациент',
  ],
  diagnosis: [
    'Заключительный клинический диагноз',
    'Заключительный диагноз',
    'Клинический диагноз',
    'Диагноз заключительный',
  ],
  medicalHistory: [
    'Анамнез заболевания',
    'Анамнез болезни',
    'Анамнез настоящего заболевания',
    'История болезни',
    'История настоящего заболевания',
  ],
}

/**
 * Keys of the target fields extracted from a document.
 *
 * The keys mirror the signatures from the field-extraction specification and
 * are independent of {@link DocumentSectionType}: several fields live inside a
 * section and are located by their own captions.
 */
export const DOCUMENT_FIELD_KEYS = [
  'fullName',
  'birthDate',
  'inpatientDays',
  'medicalHistory',
  'diagnosis',
] as const

/** Identifier of a target extraction field. */
export type DocumentFieldKey = (typeof DOCUMENT_FIELD_KEYS)[number]

/**
 * Canonical captions and aliases for the target extraction fields.
 *
 * Each key is a {@link DocumentFieldKey} and the value lists the signatures
 * that may precede the field value, from the canonical wording to common
 * abbreviations. Matching is performed by {@link matchFieldCaption}.
 */
export const FIELD_CAPTIONS: Readonly<Record<DocumentFieldKey, readonly string[]>> = {
  fullName: [
    'Фамилия, имя, отчество (при наличии)',
    'Фамилия, имя, отчество',
    'Фамилия имя отчество',
    'ФИО',
    'Ф.И.О.',
    'Ф. И. О.',
  ],
  birthDate: ['Дата рождения', 'Дата рождения (дд.мм.гггг)', 'Дата рождения (число, месяц, год)'],
  inpatientDays: [
    'Количество дней нахождения в медицинской организации',
    'Количество дней нахождения в медицинской организации (койко-дни)',
    'Количество койко-дней',
    'Количество койко-дней, проведённых в стационаре',
    'Количество дней пребывания в стационаре',
    'Количество дней в стационаре',
    'Дней в стационаре',
  ],
  medicalHistory: ['Анамнез заболевания', 'Анамнез болезни', 'Анамнез настоящего заболевания'],
  diagnosis: [
    'Заключительный клинический диагноз',
    'Заключительный диагноз',
    'Клинический диагноз',
  ],
}

/**
 * Character-level replacements applied during caption normalization.
 *
 * OCR frequently substitutes Latin homoglyphs for Cyrillic letters, drops the
 * diaeresis from `ё` and renders digits that look like Cyrillic letters. The
 * map folds these variants onto a single canonical character so that otherwise
 * identical captions compare as equal.
 */
const OCR_CHARACTER_REPLACEMENTS: Readonly<Record<string, string>> = {
  // Latin letters that look like Cyrillic ones.
  a: 'а',
  b: 'в',
  c: 'с',
  e: 'е',
  h: 'н',
  k: 'к',
  m: 'м',
  n: 'п',
  o: 'о',
  p: 'р',
  s: 'с',
  t: 'т',
  u: 'и',
  x: 'х',
  y: 'у',
  // Digits that look like Cyrillic letters.
  '0': 'о',
  '3': 'з',
  '6': 'б',
  // `ё` is often recognized as `е`.
  ё: 'е',
}

/** Minimum similarity at which a caption is accepted for a target section. */
export const SECTION_MATCH_THRESHOLD = 0.85

/** Minimum similarity at which a caption is accepted for a target field. */
export const FIELD_MATCH_THRESHOLD = 0.85

/**
 * Normalize a caption before comparison.
 *
 * The transformation lowercases the text, folds typical OCR character
 * substitutions (Latin homoglyphs, digit look-alikes, `ё`/`е`), drops
 * punctuation and collapses all whitespace into single spaces. It is applied
 * to both the candidate text and the known captions, so it only needs to be
 * deterministic rather than lossless.
 *
 * Args:
 *   text: Raw caption or heading recognized by OCR.
 *
 * Returns:
 *   The normalized caption, safe for direct string comparison.
 */
export function normalizeCaption(text: string): string {
  const lowered = text.toLocaleLowerCase('ru-RU')
  let folded = ''

  for (const character of lowered) {
    folded += OCR_CHARACTER_REPLACEMENTS[character] ?? character
  }

  return folded
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Compute the similarity of two captions in the range `[0, 1]`.
 *
 * Both inputs are normalized with {@link normalizeCaption} and compared using
 * the normalized Levenshtein distance, which makes the score robust to a small
 * number of OCR errors while still penalizing structurally different captions.
 *
 * Args:
 *   left: First caption.
 *   right: Second caption.
 *
 * Returns:
 *   `1` for identical normalized captions, `0` when either caption is empty or
 *   the captions have nothing in common.
 */
export function captionSimilarity(left: string, right: string): number {
  const normalizedLeft = normalizeCaption(left)
  const normalizedRight = normalizeCaption(right)

  if (normalizedLeft.length === 0 || normalizedRight.length === 0) {
    return 0
  }

  if (normalizedLeft === normalizedRight) {
    return 1
  }

  const distance = levenshteinDistance(normalizedLeft, normalizedRight)
  const longest = Math.max(normalizedLeft.length, normalizedRight.length)

  return 1 - distance / longest
}

/**
 * Remove every whitespace character from a normalized caption.
 *
 * OCR frequently drops or inserts spaces, so «Дата рождения» may be recognized
 * as «Датарождения» or «Дата рождения». Folding a caption onto its space-free
 * form lets such variants compare as equal.
 *
 * Args:
 *   text: Raw caption or heading recognized by OCR.
 *
 * Returns:
 *   The {@link normalizeCaption} result with all whitespace removed.
 */
export function spacelessCaption(text: string): string {
  return normalizeCaption(text).replace(/\s+/gu, '')
}

/**
 * Compute the similarity of two captions ignoring whitespace differences.
 *
 * Both inputs are normalized with {@link normalizeCaption}, stripped of all
 * whitespace with {@link spacelessCaption} and compared using the normalized
 * Levenshtein distance. The score is insensitive to spaces that OCR inserted or
 * dropped, so «Дата рождения» and «Датарождения» compare as equal.
 *
 * Args:
 *   left: First caption.
 *   right: Second caption.
 *
 * Returns:
 *   `1` for captions that only differ in whitespace, `0` when either caption is
 *   empty or the space-free forms have nothing in common.
 */
export function spacelessCaptionSimilarity(left: string, right: string): number {
  const leftSpaceless = spacelessCaption(left)
  const rightSpaceless = spacelessCaption(right)

  if (leftSpaceless.length === 0 || rightSpaceless.length === 0) {
    return 0
  }

  if (leftSpaceless === rightSpaceless) {
    return 1
  }

  const distance = levenshteinDistance(leftSpaceless, rightSpaceless)
  const longest = Math.max(leftSpaceless.length, rightSpaceless.length)

  return 1 - distance / longest
}

/**
 * Compute the heading-aware similarity of two captions.
 *
 * The score is the higher of the whitespace-sensitive {@link captionSimilarity}
 * and the whitespace-insensitive {@link spacelessCaptionSimilarity}, so a
 * heading stays recognizable whether OCR misplaced a space or not.
 *
 * Because ignoring spaces can make unrelated lines look alike, callers must
 * only use this metric where independent evidence confirms the text is a
 * heading — the same rule that guards {@link matchLeadingCaption}. Applying it
 * to arbitrary body lines would raise false positives.
 *
 * Args:
 *   text: Caption or heading recognized by OCR.
 *   caption: Known caption to compare against.
 *
 * Returns:
 *   The similarity of the two captions in the range `[0, 1]`.
 */
export function headingCaptionSimilarity(text: string, caption: string): number {
  return Math.max(captionSimilarity(text, caption), spacelessCaptionSimilarity(text, caption))
}

/** A caption match with its source key, the matched caption and its score. */
export interface CaptionMatch<Key extends string> {
  /** Key whose caption produced the best score. */
  readonly key: Key

  /** Known caption that produced the best score. */
  readonly caption: string

  /** Similarity score of the match in the range `[0, 1]`. */
  readonly score: number
}

/**
 * Find the best caption match for a piece of recognized text.
 *
 * Every caption of every key is scored with {@link captionSimilarity}. The
 * highest score above `threshold` wins; when two different keys both reach the
 * threshold the text is treated as ambiguous and `null` is returned, which
 * keeps unrelated headings from being assigned to a target section.
 *
 * Args:
 *   text: Caption or heading recognized by OCR.
 *   captionsByKey: Map from key to its list of known captions.
 *   threshold: Minimum similarity required to accept a match.
 *
 * Returns:
 *   The best {@link CaptionMatch}, or `null` when no caption is similar enough
 *   or the result is ambiguous.
 */
export function matchCaption<Key extends string>(
  text: string,
  captionsByKey: Readonly<Record<Key, readonly string[]>>,
  threshold: number,
): CaptionMatch<Key> | null {
  return bestCaptionMatch(text, captionsByKey, threshold, captionSimilarity)
}

/**
 * Find the best caption match using the heading-aware comparison.
 *
 * This variant of {@link matchCaption} scores with
 * {@link headingCaptionSimilarity}, so it also tolerates spaces that OCR
 * inserted or dropped. Ignoring spaces can make unrelated lines look alike, so
 * callers must only use it where independent evidence confirms the text is a
 * heading — the same rule that guards {@link matchLeadingCaption}.
 *
 * Args:
 *   text: Caption or heading recognized by OCR.
 *   captionsByKey: Map from key to its list of known captions.
 *   threshold: Minimum similarity required to accept a match.
 *
 * Returns:
 *   The best {@link CaptionMatch}, or `null` when no caption is similar enough
 *   or the result is ambiguous.
 */
export function matchHeadingCaption<Key extends string>(
  text: string,
  captionsByKey: Readonly<Record<Key, readonly string[]>>,
  threshold: number,
): CaptionMatch<Key> | null {
  return bestCaptionMatch(text, captionsByKey, threshold, headingCaptionSimilarity)
}

/**
 * Find the best caption that opens a piece of recognized text.
 *
 * Unlike {@link matchCaption}, which compares the whole text against a caption,
 * this variant only compares the leading words of the text with a caption and
 * ignores any content that follows. It is meant for callers that already hold
 * independent evidence that the text is a heading — for example a layout
 * analysis that flagged the line as taller than the body — and that therefore
 * expect a heading merged with unrelated content recognized to its right.
 *
 * Because the text is not required to end at the caption, callers must gate
 * this function on such evidence. Calling it on arbitrary lines would promote
 * ordinary body text such as `Пациент 45 лет` to a heading.
 *
 * Args:
 *   text: Caption or heading recognized by OCR.
 *   captionsByKey: Map from key to its list of known captions.
 *   threshold: Minimum similarity required to accept a match.
 *
 * Returns:
 *   The best {@link CaptionMatch} whose caption opens the text, or `null` when
 *   no caption opens it closely enough or the result is ambiguous.
 */
export function matchLeadingCaption<Key extends string>(
  text: string,
  captionsByKey: Readonly<Record<Key, readonly string[]>>,
  threshold: number,
): CaptionMatch<Key> | null {
  return bestCaptionMatch(text, captionsByKey, threshold, leadingCaptionSimilarity)
}

/**
 * Score every caption of every key with `score` and pick the best match.
 *
 * The highest score above `threshold` wins; when two different keys both reach
 * the threshold the text is treated as ambiguous and `null` is returned, which
 * keeps unrelated headings from being assigned to a target section.
 *
 * Args:
 *   text: Caption or heading recognized by OCR.
 *   captionsByKey: Map from key to its list of known captions.
 *   threshold: Minimum similarity required to accept a match.
 *   score: Scoring function applied to the text and a known caption.
 *
 * Returns:
 *   The best {@link CaptionMatch}, or `null` when no caption is similar enough
 *   or the result is ambiguous.
 */
function bestCaptionMatch<Key extends string>(
  text: string,
  captionsByKey: Readonly<Record<Key, readonly string[]>>,
  threshold: number,
  score: (text: string, caption: string) => number,
): CaptionMatch<Key> | null {
  let best: CaptionMatch<Key> | null = null
  let runnerUpKey: Key | null = null
  let runnerUpScore = 0

  for (const key of Object.keys(captionsByKey) as Key[]) {
    let keyBest: CaptionMatch<Key> | null = null

    for (const caption of captionsByKey[key]) {
      const candidateScore = score(text, caption)

      if (keyBest === null || candidateScore > keyBest.score) {
        keyBest = { key, caption, score: candidateScore }
      }
    }

    if (keyBest === null) {
      continue
    }

    if (best === null || keyBest.score > best.score) {
      if (best !== null) {
        runnerUpKey = best.key
        runnerUpScore = best.score
      }
      best = keyBest
    } else if (keyBest.key !== best.key && keyBest.score > runnerUpScore) {
      runnerUpKey = keyBest.key
      runnerUpScore = keyBest.score
    }
  }

  if (best === null || best.score < threshold) {
    return null
  }

  if (runnerUpKey !== null && runnerUpKey !== best.key && runnerUpScore >= threshold) {
    return null
  }

  return best
}

/**
 * Score a caption that opens the recognized text, ignoring any content that
 * follows it.
 *
 * OCR often merges a heading with unrelated symbols recognized further to the
 * right of the page (for example `Анамнез заболевания … Ё В = zo` or
 * `Анамнез заболевания Название-Района`). Comparing the whole line against the
 * caption then drops below the match threshold even though the heading is
 * intact. This helper compares only the leading words of the text — as many as
 * the caption has — against the caption, which keeps the score high while the
 * trailing content is ignored.
 *
 * The text must have strictly more words than the caption, so a bare `Анамнез`
 * is never accepted and the score only ever rewards an extra tail. The leading
 * words are still compared with {@link levenshteinDistance}, so OCR errors
 * inside the caption itself remain tolerated. Since any tail is ignored, the
 * caller must only use this metric where layout evidence confirms the text is a
 * heading.
 *
 * Besides the word-by-word comparison the leading characters of the text are
 * also compared against the caption with all whitespace removed, so a heading
 * whose words were merged by OCR (`Анамнеззаболевания далее`) is still
 * recognized. The space-free comparison likewise requires the text to carry
 * more characters than the caption, keeping a bare caption from matching.
 *
 * Args:
 *   text: Caption or heading recognized by OCR.
 *   caption: Known caption to compare the leading words against.
 *
 * Returns:
 *   The similarity of the text's leading words to the caption in the range
 *   `[0, 1]`, or `0` when the text does not start with the whole caption.
 */
function leadingCaptionSimilarity(text: string, caption: string): number {
  const normalizedText = normalizeCaption(text)
  const normalizedCaption = normalizeCaption(caption)

  if (normalizedText.length === 0 || normalizedCaption.length === 0) {
    return 0
  }

  const textWords = normalizedText.split(' ')
  const captionWords = normalizedCaption.split(' ')
  let spacedScore = 0

  if (textWords.length > captionWords.length) {
    const leadingWords = textWords.slice(0, captionWords.length).join(' ')
    const longest = Math.max(leadingWords.length, normalizedCaption.length)
    const distance = levenshteinDistance(leadingWords, normalizedCaption)
    spacedScore = 1 - distance / longest
  }

  const textSpaceless = normalizedText.replace(/\s+/gu, '')
  const captionSpaceless = normalizedCaption.replace(/\s+/gu, '')
  let spacelessScore = 0

  if (textSpaceless.length > captionSpaceless.length) {
    const leadingSpaceless = textSpaceless.slice(0, captionSpaceless.length)
    const longest = Math.max(leadingSpaceless.length, captionSpaceless.length)
    const distance = levenshteinDistance(leadingSpaceless, captionSpaceless)
    spacelessScore = 1 - distance / longest
  }

  return Math.max(spacedScore, spacelessScore)
}

/**
 * Match a heading against the known document sections.
 *
 * Args:
 *   text: Heading recognized by OCR.
 *
 * Returns:
 *   The matching {@link DocumentSectionType}, or `null` when the heading does
 *   not confidently belong to any target section.
 */
export function matchSectionCaption(text: string): DocumentSectionType | null {
  return matchCaption(text, SECTION_CAPTIONS, SECTION_MATCH_THRESHOLD)?.key ?? null
}

/**
 * Match a signature against the known extraction fields.
 *
 * Args:
 *   text: Signature recognized by OCR.
 *
 * Returns:
 *   The matching {@link DocumentFieldKey}, or `null` when the signature does
 *   not confidently belong to any target field.
 */
export function matchFieldCaption(text: string): DocumentFieldKey | null {
  return matchCaption(text, FIELD_CAPTIONS, FIELD_MATCH_THRESHOLD)?.key ?? null
}

/** A section caption reproduced in full by one of the raw OCR blocks of a line. */
export interface BlockCaptionMatch {
  /** Index of the block, inside the given list, that reproduced the caption. */
  readonly index: number

  /** Kind of the section the reproduced caption introduces. */
  readonly key: DocumentSectionType

  /** Known caption that the block reproduced. */
  readonly caption: string

  /** Similarity score of the match in the range `[0, 1]`. */
  readonly score: number
}

/**
 * Find the raw OCR block that reproduces a section caption in full.
 *
 * A detector such as PaddleOCR reports a heading as a block of its own, but the
 * geometric layout may merge that block with a neighbouring one, so the joined
 * line text no longer equals the caption even though one of its blocks does.
 * Comparing every block text on its own with {@link matchCaption} therefore
 * recovers a heading that a line-level comparison would miss.
 *
 * Only the whole block is compared, so a block that merely contains a caption
 * word is not accepted. Single-word blocks are skipped as well: a detector
 * block carries a whole recognized line, so a one-word block is a word-level
 * fragment (for example a Tesseract word such as `Пациент`) rather than a
 * heading, and treating it as one would truncate the section that contains it.
 * Empty blocks are skipped, and when several blocks match the one with the
 * highest score wins.
 *
 * Args:
 *   blockTexts: Texts of the raw blocks a line was assembled from, in reading
 *     order.
 *   threshold: Minimum similarity required to accept a match. Defaults to
 *     {@link SECTION_MATCH_THRESHOLD}.
 *
 * Returns:
 *   The best {@link BlockCaptionMatch}, or `null` when no block reproduces a
 *   caption confidently enough.
 */
export function matchSectionCaptionBlock(
  blockTexts: readonly string[],
  threshold: number = SECTION_MATCH_THRESHOLD,
): BlockCaptionMatch | null {
  let best: BlockCaptionMatch | null = null

  for (let index = 0; index < blockTexts.length; index += 1) {
    const text = blockTexts[index]
    if (text === undefined || text.trim().length === 0) {
      continue
    }

    if (text.trim().split(/\s+/u).length < 2) {
      continue
    }

    const match = matchCaption(text, SECTION_CAPTIONS, threshold)
    if (match !== null && (best === null || match.score > best.score)) {
      best = { index, key: match.key, caption: match.caption, score: match.score }
    }
  }

  return best
}

/**
 * Check whether a value is a known document field key.
 *
 * Args:
 *   value: Arbitrary value to check.
 *
 * Returns:
 *   `true` when `value` is one of {@link DOCUMENT_FIELD_KEYS}.
 */
export function isDocumentFieldKey(value: unknown): value is DocumentFieldKey {
  return typeof value === 'string' && (DOCUMENT_FIELD_KEYS as readonly string[]).includes(value)
}

/**
 * Compute the Levenshtein edit distance between two strings.
 *
 * Args:
 *   left: First string.
 *   right: Second string.
 *
 * Returns:
 *   The minimum number of single-character insertions, deletions or
 *   substitutions required to turn `left` into `right`.
 */
function levenshteinDistance(left: string, right: string): number {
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
