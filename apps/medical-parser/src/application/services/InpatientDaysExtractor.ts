import { verticalGap } from '@confidentscan/text-layout'
import { lineEvidence } from '@/application/services/FieldExtractionShared.ts'
import {
  FIELD_CAPTIONS,
  FIELD_MATCH_THRESHOLD,
  captionSimilarity,
  matchCaption,
  matchFieldCaption,
  matchSectionCaption,
  normalizeCaption,
} from '@/domain/document/sectionCaptions.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { FieldEvidence, FieldReasonCode, FieldWarning } from '@/domain/extraction/index.ts'

/**
 * Captions that introduce the inpatient-days field.
 *
 * The map is narrowed to the single target field so that a value is only
 * attached to the caption it belongs to: a heading of another field never
 * matches here, which keeps the extractor from reading a neighbour's value.
 */
const INPATIENT_DAYS_CAPTIONS: Readonly<Record<'inpatientDays', readonly string[]>> = {
  inpatientDays: FIELD_CAPTIONS.inpatientDays,
}

/** Options that tune how the caption is located and how far the value is sought. */
export interface InpatientDaysExtractionOptions {
  /**
   * Minimum similarity required to accept a line as the field caption.
   *
   * Defaults to {@link FIELD_MATCH_THRESHOLD}. Lower values trade precision for
   * recall on heavily distorted OCR output; the value is clamped to the closed
   * range `[0, 1]`.
   */
  readonly matchThreshold?: number

  /**
   * Maximum number of consecutive lines that may be joined when matching the
   * caption.
   *
   * The caption «Количество дней нахождения в медицинской организации» is often
   * wrapped by the layout over two or three lines. Defaults to `3`.
   */
  readonly maxCaptionLines?: number

  /**
   * Maximum number of lines after the caption that are searched for the value.
   *
   * The scan stops early at the next recognized field or section caption, so a
   * modest look-ahead cannot leak a value from a neighbouring section. Defaults
   * to `3`.
   */
  readonly maxLookaheadLines?: number

  /**
   * How much the caption threshold may be lowered for lines that the layout
   * analysis already flagged as a heading or a caption candidate.
   *
   * The spatial analysis marks taller lines and short `label:` lines, so a
   * caption distorted slightly past the strict threshold is still accepted when
   * the layout evidence agrees. Defaults to `0.05` and is clamped to the closed
   * range `[0, 1]`. The strict {@link FIELD_MATCH_THRESHOLD} itself is never
   * lowered: only lines present in {@link captionOrders} benefit from the
   * relaxation.
   */
  readonly headingMatchRelaxation?: number

  /**
   * Reading-order positions of the lines flagged as heading or caption
   * candidates by the layout analysis.
   *
   * Only these lines may be matched with the relaxed threshold. When the option
   * is omitted no line is relaxed, so the extractor keeps its strict behaviour
   * for callers that do not run the layout analysis.
   */
  readonly captionOrders?: ReadonlySet<number>
}

/** Resolved options used by the algorithm. */
interface ResolvedOptions {
  readonly matchThreshold: number
  readonly maxCaptionLines: number
  readonly maxLookaheadLines: number
  readonly headingMatchRelaxation: number
  readonly captionOrders: ReadonlySet<number>
}

/** Shared empty set of flagged line positions. */
const NO_CAPTION_ORDERS: ReadonlySet<number> = new Set()

/** Default values of {@link InpatientDaysExtractionOptions}. */
const DEFAULT_OPTIONS: ResolvedOptions = {
  matchThreshold: FIELD_MATCH_THRESHOLD,
  maxCaptionLines: 3,
  maxLookaheadLines: 3,
  headingMatchRelaxation: 0.05,
  captionOrders: NO_CAPTION_ORDERS,
}

/**
 * Minimum similarity of a caption window's first line to the beginning of the
 * matched caption for the window to be accepted.
 *
 * A caption wrapped over several lines always starts at the first line of the
 * window, so that line must look like the beginning of the caption. Without
 * this check a value line that precedes a wrapped caption would be swallowed
 * into it and its number would be lost.
 */
const CAPTION_START_MATCH_FLOOR = 0.6

/**
 * Result of parsing a candidate value.
 *
 * `rejected` marks a numeric candidate that was recognized but explicitly
 * turned down because it is not a number of calendar days (a date, a time or a
 * duration in another unit). The signal is recorded for the outcome only: it
 * never changes which value is accepted.
 */
type ParsedValue =
  | { readonly kind: 'days'; readonly value: number }
  | { readonly kind: 'hours' }
  | { readonly kind: 'rejected' }

/** Russian numeral words for the units digit. */
const UNIT_WORDS: Readonly<Record<string, number>> = {
  ноль: 0,
  один: 1,
  одна: 1,
  одно: 1,
  два: 2,
  две: 2,
  три: 3,
  четыре: 4,
  пять: 5,
  шесть: 6,
  семь: 7,
  восемь: 8,
  девять: 9,
  десять: 10,
  одиннадцать: 11,
  двенадцать: 12,
  тринадцать: 13,
  четырнадцать: 14,
  пятнадцать: 15,
  шестнадцать: 16,
  семнадцать: 17,
  восемнадцать: 18,
  девятнадцать: 19,
}

/** Russian numeral words for the tens digit. */
const TEN_WORDS: Readonly<Record<string, number>> = {
  двадцать: 20,
  тридцать: 30,
  сорок: 40,
  пятьдесят: 50,
  шестьдесят: 60,
  семьдесят: 70,
  восемьдесят: 80,
  девяносто: 90,
}

/** Russian numeral words for the hundreds digit. */
const HUNDRED_WORDS: Readonly<Record<string, number>> = {
  сто: 100,
  двести: 200,
  триста: 300,
  четыреста: 400,
  пятьсот: 500,
  шестьсот: 600,
  семьсот: 700,
  восемьсот: 800,
  девятьсот: 900,
}

/** Russian words that denote a thousand. */
const THOUSAND_WORDS: ReadonlySet<string> = new Set(['тысяча', 'тысячи', 'тысяч'])

/**
 * Unit words that express a duration in hours.
 *
 * A value followed by one of these words describes hours rather than calendar
 * days, so it must not be reported as the number of inpatient days.
 */
const HOUR_UNIT_WORDS: ReadonlySet<string> = new Set([
  'час',
  'часа',
  'часов',
  'час.',
  'ч',
  'ч.',
  'hr',
  'hrs',
  'hour',
  'hours',
])

/**
 * Unit words that confirm a value as a number of calendar days.
 *
 * A bare number is already interpreted as days, but recognizing the explicit
 * unit lets the extractor keep an explicit day value while rejecting a value
 * that carries a different unit.
 */
const DAY_UNIT_WORDS: ReadonlySet<string> = new Set([
  'день',
  'дня',
  'дней',
  'дн',
  'д',
  'сутки',
  'суток',
  'сут',
  'койко-день',
  'койко-дня',
  'койко-дней',
  'к/д',
])

/**
 * Russian month names, in the genitive form used inside a date.
 *
 * A number followed or preceded by one of these words is part of a date (for
 * example «1 февраля 2024»), not a day count, and must not be extracted.
 */
const MONTH_WORDS: ReadonlySet<string> = new Set([
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
  'январь',
  'февраль',
  'март',
  'апрель',
  'май',
  'июнь',
  'июль',
  'август',
  'сентябрь',
  'октябрь',
  'ноябрь',
  'декабрь',
])

/**
 * Unit words for durations that are neither days nor hours.
 *
 * A value followed by one of these words (for example «5 лет») measures
 * something else and must not be reported as inpatient days.
 */
const OTHER_UNIT_WORDS: ReadonlySet<string> = new Set([
  'год',
  'года',
  'лет',
  'г',
  'месяц',
  'месяца',
  'месяцев',
  'неделя',
  'недели',
  'недель',
  'мин',
  'минута',
  'минуты',
  'минут',
  'секунда',
  'секунды',
  'секунд',
])

/**
 * Extract the number of days a patient spent in the inpatient department.
 *
 * The function consumes the lines reconstructed by the text-layout analysis
 * (STR-02) and follows the field-extraction specification: it locates the
 * caption «Количество дней нахождения в медицинской организации» (or one of
 * its aliases, tolerating OCR noise) and reads the value that follows it. The
 * value may sit on the same line as the caption or on one of the few lines
 * directly below it.
 *
 * The algorithm is intentionally conservative. When the document carries no
 * explicit value the function returns `null` instead of guessing one from
 * hospitalization and discharge dates. Numeric and month-name dates are
 * ignored, and a value expressed in hours (or another non-day unit) is not
 * converted into days: the units are kept apart. A damaged or ambiguous number
 * is likewise rejected rather than reconstructed, so a wrong value is never
 * invented. Whenever an explicit value is present it is returned as is, which
 * gives it priority over any future date-based calculation.
 *
 * The function is deterministic, side-effect free and never mutates its input.
 *
 * Args:
 *   lines: Layout lines of the document, in reading order.
 *   options: Optional threshold and window overrides.
 *
 * Returns:
 *   The number of inpatient days, or `null` when no explicit day value could be
 *   extracted.
 */
export function extractInpatientDays(
  lines: readonly TextLine[],
  options: InpatientDaysExtractionOptions = {},
): number | null {
  return describeInpatientDays(lines, options).value
}

/**
 * Detailed outcome of extracting the inpatient-days field.
 *
 * The record pairs the produced number with the recognized caption, the
 * expected caption it matched, the match score and the source line the value
 * was read from, so a diagnostic report can explain a missing count.
 */
export interface InpatientDaysExtractionDetail {
  /** Extracted number of days, or `null` when it could not be extracted. */
  readonly value: number | null

  /** Known caption that produced the accepted match, or `null`. */
  readonly matchedCaption: string | null

  /** Recognized caption text the match was accepted on, or `null`. */
  readonly recognizedCaption: string | null

  /** Similarity score of the accepted caption match, or `null`. */
  readonly matchScore: number | null

  /** Line the value was read from, or `null`. */
  readonly sourceText: string | null

  /** Reason no value was produced, or `null` when a value was extracted. */
  readonly missingReason: string | null

  /**
   * Stable machine code of the reason no value was produced, or `null` when a
   * value was extracted.
   */
  readonly reasonCode: FieldReasonCode | null

  /** Typed warnings attached to the extraction; empty when there are none. */
  readonly warnings: readonly FieldWarning[]

  /** Real source references backing the extraction; empty when none exist. */
  readonly evidence: readonly FieldEvidence[]

  /** Whether the field caption was located among the layout lines. */
  readonly captionFound: boolean

  /** The line the accepted value was read from, or the rejected candidate line. */
  readonly sourceLine: InpatientDaysSourceLine | null

  /**
   * The numeric candidate that was recognized and explicitly rejected, or
   * `null` when no candidate was turned down.
   *
   * Set only when a value was found but rejected because it is not a number of
   * calendar days, so the outcome can be reported as `invalid` instead of a
   * plain `not_found`.
   */
  readonly rejectedCandidate: InpatientDaysRejectedCandidate | null
}

/** A layout line the inpatient-days value (or a rejected candidate) was read from. */
export interface InpatientDaysSourceLine {
  /** Reading-order position of the line. */
  readonly order: number

  /** Bounding box of the line in the source image. */
  readonly bounds: TextBounds

  /** Identifiers of the source blocks the line was built from. */
  readonly blockIds: readonly string[]
}

/** A numeric candidate the extractor recognized but explicitly rejected. */
export interface InpatientDaysRejectedCandidate {
  /** Recognized text of the line the candidate was read from. */
  readonly text: string

  /** Reading-order position of the source line, or `null` when unknown. */
  readonly order: number | null

  /** Bounding box of the source line, or `null` when unknown. */
  readonly bounds: TextBounds | null

  /** Identifiers of the source blocks of the line. */
  readonly blockIds: readonly string[]
}

/**
 * Describe how the inpatient-days field is extracted from the layout lines.
 *
 * The function produces the same value as {@link extractInpatientDays} together
 * with the caption that was located and the source line, so a diagnostic report
 * can tell a missing caption apart from a caption without a day value. When no
 * caption is found, or a caption is found without a usable value, `value` is
 * `null` and `missingReason` explains the outcome.
 *
 * Args:
 *   lines: Layout lines of the document, in reading order.
 *   options: Optional threshold and window overrides.
 *
 * Returns:
 *   An {@link InpatientDaysExtractionDetail} describing the extraction.
 */
export function describeInpatientDays(
  lines: readonly TextLine[],
  options: InpatientDaysExtractionOptions = {},
): InpatientDaysExtractionDetail {
  const resolved = resolveOptions(options)

  let index = 0
  let captionFound = false
  let firstCaption: DetectedCaption | null = null
  let firstCaptionStart = 0
  let rejected: { readonly text: string; readonly line: TextLine | undefined } | null = null

  while (index < lines.length) {
    const caption = findCaptionAt(lines, index, resolved)
    if (caption === null) {
      index += 1
      continue
    }

    captionFound = true
    if (firstCaption === null) {
      firstCaption = caption
      firstCaptionStart = index
    }

    const outcome = readValue(lines, index, caption.end, resolved)
    if (outcome.kind === 'value') {
      const recognizedCaption = joinLineText(lines.slice(index, caption.end + 1))
      const sourceLine = lines[outcome.lineIndex]
      return {
        value: outcome.value,
        matchedCaption: caption.caption,
        recognizedCaption: recognizedCaption.length > 0 ? recognizedCaption : null,
        matchScore: caption.score,
        sourceText: outcome.sourceText,
        missingReason: null,
        reasonCode: null,
        warnings: [],
        evidence: sourceLine ? [lineEvidence(sourceLine)] : [],
        captionFound: true,
        sourceLine: sourceLine ? toSourceLine(sourceLine) : null,
        rejectedCandidate: null,
      }
    }

    if (outcome.kind === 'rejected' && rejected === null) {
      rejected = { text: outcome.text, line: lines[outcome.lineIndex] }
    }

    index = caption.end + 1
  }

  if (rejected !== null) {
    const rejectedLine = rejected.line
    return {
      value: null,
      matchedCaption: firstCaption?.caption ?? null,
      recognizedCaption: firstCaption
        ? joinLineText(lines.slice(firstCaptionStart, firstCaption.end + 1)) || null
        : null,
      matchScore: firstCaption?.score ?? null,
      sourceText: rejected.text,
      missingReason:
        'Подпись поля «Количество дней в стационаре» найдена, но найденный кандидат отклонён',
      reasonCode: 'invalid-candidate',
      warnings: [],
      evidence: rejectedLine ? [lineEvidence(rejectedLine)] : [],
      captionFound,
      sourceLine: rejectedLine ? toSourceLine(rejectedLine) : null,
      rejectedCandidate: {
        text: rejected.text,
        order: rejectedLine?.order ?? null,
        bounds: rejectedLine?.bounds ?? null,
        blockIds: rejectedLine ? rejectedLine.blocks.map((block) => block.id) : [],
      },
    }
  }

  return {
    value: null,
    matchedCaption: firstCaption?.caption ?? null,
    recognizedCaption: firstCaption
      ? joinLineText(lines.slice(firstCaptionStart, firstCaption.end + 1)) || null
      : null,
    matchScore: firstCaption?.score ?? null,
    sourceText: null,
    missingReason:
      'Подпись поля «Количество дней в стационаре» не найдена или значение после неё отсутствует',
    reasonCode: captionFound ? 'value-not-found' : 'caption-not-found',
    warnings: [],
    evidence: firstCaption
      ? lines.slice(firstCaptionStart, firstCaption.end + 1).map((line) => lineEvidence(line))
      : [],
    captionFound,
    sourceLine: null,
    rejectedCandidate: null,
  }
}

/** Convert a layout line into the source-line record of the detail. */
function toSourceLine(line: TextLine): InpatientDaysSourceLine {
  return {
    order: line.order,
    bounds: line.bounds,
    blockIds: line.blocks.map((block) => block.id),
  }
}

/** Merge the user-provided options with the defaults. */
function resolveOptions(options: InpatientDaysExtractionOptions): ResolvedOptions {
  return {
    matchThreshold: resolveThreshold(options.matchThreshold),
    maxCaptionLines: resolveCount(options.maxCaptionLines, DEFAULT_OPTIONS.maxCaptionLines, 1),
    maxLookaheadLines: resolveCount(
      options.maxLookaheadLines,
      DEFAULT_OPTIONS.maxLookaheadLines,
      0,
    ),
    headingMatchRelaxation: clampUnitInterval(
      options.headingMatchRelaxation ?? DEFAULT_OPTIONS.headingMatchRelaxation,
    ),
    captionOrders: options.captionOrders ?? DEFAULT_OPTIONS.captionOrders,
  }
}

/**
 * Clamp a value to the closed range `[0, 1]`.
 *
 * Non-finite values fall back to `0`, so a malformed option can never turn
 * into `NaN` inside the similarity comparisons.
 */
function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.min(1, Math.max(0, value))
}

/**
 * Resolve the caption match threshold.
 *
 * A finite value is clamped to the closed range `[0, 1]`; a missing or
 * non-finite value falls back to the default. Falling back to the default
 * rather than to `0` matters because `0` would make every caption match and
 * turn a malformed option into an over-permissive extractor.
 */
function resolveThreshold(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_OPTIONS.matchThreshold
  }
  return Math.min(1, Math.max(0, value))
}

/** Resolve a non-negative integer option, falling back on malformed input. */
function resolveCount(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback
  }
  return Math.max(minimum, Math.floor(value))
}

/**
 * Find the caption that starts at the given line.
 *
 * Windows of one line up to the configured maximum are scored, but a window is
 * only extended while its lines stay vertically adjacent, so a caption is never
 * assembled across a large gap. A window is accepted only when its first line
 * plausibly starts the matched caption, which keeps a value line that precedes
 * a wrapped caption from being absorbed into it.
 *
 * A window whose first line was flagged by the layout analysis as a heading or
 * caption candidate is matched with the relaxed threshold, so a caption that
 * OCR distorted slightly past the strict threshold is still recognized. The
 * strict threshold is applied to every other line, and a relaxed match is only
 * accepted when the spatial evidence agrees.
 *
 * Args:
 *   lines: Lines of the document in reading order.
 *   start: Index of the candidate caption's first line.
 *   options: Resolved thresholds.
 *
 * Returns:
 *   The located caption with the index of its last line, or `null` when no
 *   window starting at `start` matches the caption.
 */
function findCaptionAt(
  lines: readonly TextLine[],
  start: number,
  options: ResolvedOptions,
): DetectedCaption | null {
  const first = lines[start]
  if (!first) {
    return null
  }

  const maxLength = Math.min(options.maxCaptionLines, lines.length - start)

  for (let length = 1; length <= maxLength; length += 1) {
    const window = lines.slice(start, start + length)
    if (length > 1 && !isVerticallyAdjacent(window)) {
      break
    }

    const text = joinLineText(window)
    if (text.length === 0) {
      continue
    }

    const relaxedThreshold = Math.max(0, options.matchThreshold - options.headingMatchRelaxation)
    const match = matchCaption(text, INPATIENT_DAYS_CAPTIONS, relaxedThreshold)
    if (!match || !startsCaption(first.text, match.caption)) {
      continue
    }

    if (match.score >= options.matchThreshold || options.captionOrders.has(first.order)) {
      return { end: start + length - 1, caption: match.caption, score: match.score }
    }
  }

  return null
}

/** A caption located in the layout lines. */
interface DetectedCaption {
  /** Index of the caption's last line. */
  readonly end: number

  /** Known caption that produced the accepted match. */
  readonly caption: string

  /** Similarity score of the accepted match in the range `[0, 1]`. */
  readonly score: number
}

/**
 * Read the value that follows a located caption.
 *
 * The caption window is searched first, so a value placed on the same line as
 * the caption is found. The lines directly below the caption are then searched
 * one by one; the scan stops at the first line that introduces another field
 * or section, which keeps a value from leaking out of the inpatient-days
 * field.
 *
 * A look-ahead line is only accepted when it is a bare value (a number,
 * optionally followed by its unit), so a number that merely occurs inside a
 * sentence («выписан 20 февраля») is not mistaken for the field. A line that
 * carries a duration in hours or another non-day unit is skipped, so a later
 * explicit day value is still found.
 *
 * Args:
 *   lines: Lines of the document in reading order.
 *   captionStart: Index of the caption's first line.
 *   captionEnd: Index of the caption's last line.
 *   options: Resolved thresholds.
 *
 * Returns:
 *   The extracted day count together with the line it was read from, a
 *   recognized but rejected candidate, or `none` when no explicit day value is
 *   present. The accepted value is identical to the previous behaviour; the
 *   rejected signal is recorded for the outcome only.
 */
function readValue(
  lines: readonly TextLine[],
  captionStart: number,
  captionEnd: number,
  options: ResolvedOptions,
): ReadValueOutcome {
  let rejected: { readonly text: string; readonly lineIndex: number } | null = null

  for (let index = captionStart; index <= captionEnd; index += 1) {
    const text = lines[index]?.text ?? ''
    const parsed = parseValue(text, false)
    if (parsed?.kind === 'days') {
      return { kind: 'value', value: parsed.value, sourceText: text.trim(), lineIndex: index }
    }
    if (parsed?.kind === 'rejected' || parsed?.kind === 'hours') {
      rejected ??= { text: text.trim(), lineIndex: index }
    }
  }

  const last = Math.min(lines.length - 1, captionEnd + options.maxLookaheadLines)

  for (let index = captionEnd + 1; index <= last; index += 1) {
    const text = lines[index]?.text ?? ''
    if (isBoundary(text)) {
      return rejected === null ? { kind: 'none' } : { kind: 'rejected', ...rejected }
    }

    const parsed = parseValue(text, true)
    if (parsed?.kind === 'days') {
      return { kind: 'value', value: parsed.value, sourceText: text.trim(), lineIndex: index }
    }
    if (parsed?.kind === 'rejected' || parsed?.kind === 'hours') {
      rejected ??= { text: text.trim(), lineIndex: index }
    }
  }

  return rejected === null ? { kind: 'none' } : { kind: 'rejected', ...rejected }
}

/**
 * Outcome of reading a value after a located caption.
 *
 * `value` carries the accepted day count and its source line, `rejected` carries
 * a recognized candidate that was explicitly turned down, and `none` means no
 * candidate was found at all.
 */
type ReadValueOutcome =
  | {
      readonly kind: 'value'
      readonly value: number
      readonly sourceText: string
      readonly lineIndex: number
    }
  | { readonly kind: 'rejected'; readonly text: string; readonly lineIndex: number }
  | { readonly kind: 'none' }

/**
 * Check whether a line introduces another field or section.
 *
 * Such a line marks the end of the inpatient-days value: reading past it could
 * attach a neighbour's number to this field, so the look-ahead stops.
 *
 * Args:
 *   text: Recognized text of the line.
 *
 * Returns:
 *   `true` when the line matches a known field or section caption.
 */
function isBoundary(text: string): boolean {
  return matchFieldCaption(text) !== null || matchSectionCaption(text) !== null
}

/**
 * Parse a candidate value from a piece of recognized text.
 *
 * Date and time tokens are skipped, and so is a number that forms part of a
 * date with a month name, so that a hospitalization or discharge date is never
 * mistaken for a day count. A number followed by a unit for hours or another
 * non-day duration is reported as such rather than as days.
 *
 * In `inline` mode the whole text is scanned, which is needed when the value
 * shares its line with the caption. In strict mode the text must start with the
 * number and contain nothing but an optional day unit afterwards, so a number
 * embedded in an ordinary sentence is rejected.
 *
 * Args:
 *   text: Recognized text of a line.
 *   strict: Whether the text must be a bare value.
 *
 * Returns:
 *   The parsed value, or `null` when the text carries no number.
 */
function parseValue(text: string, strict: boolean): ParsedValue | null {
  const tokens = tokenize(text)

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === undefined || isDateLike(token) || isTimeLike(token)) {
      if (strict) {
        return token === undefined ? null : { kind: 'rejected' }
      }
      continue
    }

    const digits = parseDigitToken(token)
    const words = digits === null ? parseNumberWords(tokens, index) : null
    const value = digits ?? words?.value ?? null

    if (value === null) {
      if (strict) {
        return null
      }
      continue
    }

    const nextIndex = digits !== null ? index + 1 : (words?.nextIndex ?? index + 1)
    const unit = classifyUnit(tokens[nextIndex])

    if (unit === 'month' || unit === 'nonDays' || isMonthWord(tokens[index - 1])) {
      if (strict) {
        return { kind: 'rejected' }
      }
      continue
    }

    if (unit === 'hours') {
      return { kind: 'hours' }
    }

    return { kind: 'days', value }
  }

  return null
}

/**
 * Classify the word that follows a parsed number.
 *
 * Args:
 *   token: The token directly after the number, if any.
 *
 * Returns:
 *   `days` for a day unit, `hours` for an hour unit, `month` for a month name,
 *   `nonDays` for another duration unit, or `null` when the word is not a
 *   recognized unit.
 */
function classifyUnit(token: string | undefined): 'days' | 'hours' | 'month' | 'nonDays' | null {
  if (token === undefined) {
    return null
  }

  const word = normalizeWordToken(token)

  if (DAY_UNIT_WORDS.has(word)) {
    return 'days'
  }
  if (HOUR_UNIT_WORDS.has(word)) {
    return 'hours'
  }
  if (MONTH_WORDS.has(word)) {
    return 'month'
  }
  if (OTHER_UNIT_WORDS.has(word)) {
    return 'nonDays'
  }
  return null
}

/** Check whether a token is a month name. */
function isMonthWord(token: string | undefined): boolean {
  return token !== undefined && MONTH_WORDS.has(normalizeWordToken(token))
}

/**
 * Split a line into tokens.
 *
 * Non-breaking spaces are folded to regular spaces and a digit glued to a
 * following letter (`48часов`) is separated, so the unit is recognized even
 * when OCR omitted the space.
 */
function tokenize(text: string): string[] {
  return text
    .replace(/[\u00A0\u202F]/gu, ' ')
    .replace(/(\d)([A-Za-zА-Яа-яЁё])/gu, '$1 $2')
    .split(/\s+/u)
    .filter((token) => token.length > 0)
}

/**
 * Parse an integer written in digits.
 *
 * Surrounding punctuation is dropped first. A number split into groups of
 * three by a dot or a comma (a thousands separator) is joined, while a decimal
 * or a date never matches the grouping pattern. A space is deliberately not
 * treated as a separator: it would mis-join two unrelated numbers (`45 123`).
 *
 * Args:
 *   token: A single token of a line.
 *
 * Returns:
 *   The parsed integer, or `null` when the token is not a plain integer.
 */
function parseDigitToken(token: string): number | null {
  const cleaned = stripEdgePunctuation(token)

  if (/^\d+$/u.test(cleaned)) {
    return Number.parseInt(cleaned, 10)
  }

  if (/^\d{1,3}(?:[.,]\d{3})+$/u.test(cleaned)) {
    return Number.parseInt(cleaned.replace(/[.,]/gu, ''), 10)
  }

  return null
}

/** A numeral parsed from Russian words together with the index after it. */
interface ParsedNumberWords {
  /** Numeric value of the recognized words. */
  readonly value: number

  /** Index of the first token after the numeral. */
  readonly nextIndex: number
}

/**
 * Parse a Russian numeral written in words.
 *
 * Consecutive numeral words are folded together, so «двадцать один» yields
 * `21` and «две тысячи пятьсот» yields `2500`. Parsing stops at the first word
 * that is not a numeral, which keeps an ordinary word from being consumed.
 *
 * Args:
 *   tokens: Tokens of a line.
 *   start: Index of the first candidate word.
 *
 * Returns:
 *   The parsed numeral, or `null` when the token at `start` is not a numeral.
 */
function parseNumberWords(tokens: readonly string[], start: number): ParsedNumberWords | null {
  let total = 0
  let current = 0
  let matched = false
  let index = start

  while (index < tokens.length) {
    const token = normalizeWordToken(tokens[index] ?? '')
    const unit = UNIT_WORDS[token]
    const ten = TEN_WORDS[token]
    const hundred = HUNDRED_WORDS[token]

    if (unit !== undefined) {
      current += unit
    } else if (ten !== undefined) {
      current += ten
    } else if (hundred !== undefined) {
      current += hundred
    } else if (THOUSAND_WORDS.has(token)) {
      total += (current === 0 ? 1 : current) * 1000
      current = 0
    } else {
      break
    }

    matched = true
    index += 1
  }

  if (!matched) {
    return null
  }

  return { value: total + current, nextIndex: index }
}

/**
 * Check whether a token is a calendar date.
 *
 * Dates are deliberately excluded from the value: hospitalization and
 * discharge dates are not a day count, and turning them into one is a separate
 * algorithm outside this field's scope.
 */
function isDateLike(token: string): boolean {
  const cleaned = stripEdgePunctuation(token).replace(/[гГ]\.?$/u, '')
  return /^\d{1,4}[.\-/]\d{1,2}[.\-/]\d{2,4}$/u.test(cleaned)
}

/** Check whether a token is a clock time, which is likewise not a day count. */
function isTimeLike(token: string): boolean {
  const cleaned = stripEdgePunctuation(token)
  return /^\d{1,2}:\d{2}(?::\d{2})?$/u.test(cleaned)
}

/** Normalize a single token for numeral and unit lookup. */
function normalizeWordToken(token: string): string {
  return stripEdgePunctuation(token).toLocaleLowerCase('ru-RU').replace(/ё/gu, 'е')
}

/** Remove surrounding punctuation from a token without touching its letters. */
function stripEdgePunctuation(token: string): string {
  return token.replace(/^[^\p{L}\p{N}]+/u, '').replace(/[^\p{L}\p{N}]+$/u, '')
}

/**
 * Check whether a line plausibly starts the given caption.
 *
 * Both texts are normalized and the line is accepted when it is a prefix of
 * the caption or, tolerating OCR errors, when its similarity to the caption
 * prefix of the same length is high enough. A value line such as `45` shares
 * nothing with a caption prefix and is therefore rejected.
 *
 * Args:
 *   firstLineText: Recognized text of the window's first line.
 *   caption: Caption matched by the whole window.
 *
 * Returns:
 *   `true` when the line can be the beginning of the caption.
 */
function startsCaption(firstLineText: string, caption: string): boolean {
  const line = normalizeCaption(firstLineText)
  const normalizedCaption = normalizeCaption(caption)

  if (line.length === 0 || normalizedCaption.length === 0) {
    return false
  }

  if (normalizedCaption.startsWith(line)) {
    return true
  }

  const prefix = normalizedCaption.slice(0, line.length)
  if (prefix.length === 0) {
    return false
  }

  return captionSimilarity(line, prefix) >= CAPTION_START_MATCH_FLOOR
}

/** Check that every consecutive pair of lines in a window is vertically close. */
function isVerticallyAdjacent(window: readonly TextLine[]): boolean {
  for (let index = 1; index < window.length; index += 1) {
    const previous = window[index - 1]
    const current = window[index]
    if (!previous || !current) {
      return false
    }
    const maxHeight = Math.max(previous.bounds.height, current.bounds.height)
    if (verticalGap(previous.bounds, current.bounds) > maxHeight) {
      return false
    }
  }
  return true
}

/** Join the non-empty texts of a caption window into a single line. */
function joinLineText(lines: readonly TextLine[]): string {
  return lines
    .map((line) => line.text.trim())
    .filter((value) => value.length > 0)
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()
}
