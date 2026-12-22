import type { OCRDocument, TextBlock } from '@/domain/ocr/index.ts'
import type { OCRNativeLine, OCRNativeStructure } from '@confidentscan/ocr-core'
import { hasTextBlockBounds } from '@confidentscan/ocr-core'
import type { TextBounds } from '@/domain/document/TextBounds.ts'

/**
 * Builders for synthetic {@link OCRDocument} fixtures of a medical discharge.
 *
 * The fixtures model the word-level output that Tesseract.js produces for a
 * real scanned discharge: every word is a separate {@link TextBlock} with a
 * bounding box in the pixel coordinates of the source image. The lines are
 * laid out top to bottom with realistic margins, line heights and word spacing,
 * so the layout and structure analyses see coordinates close to a real scan
 * without depending on a non-deterministic OCR engine.
 *
 * Only synthetic text is used; no real medical data is involved.
 */

/** Width of an A4 sheet scanned at 300 DPI, in pixels. */
export const A4_WIDTH_300DPI = 2480

/** Height of an A4 sheet scanned at 300 DPI, in pixels. */
export const A4_HEIGHT_300DPI = 3508

/** Default left margin of the text column, in pixels. */
export const FIXTURE_LEFT_MARGIN = 220

/** Default top margin above the first line, in pixels. */
export const FIXTURE_TOP_MARGIN = 320

/** Height of a body line, in pixels. */
const BODY_HEIGHT = 34

/** Height of a heading line, in pixels. */
const HEADING_HEIGHT = 48

/** Horizontal advance of one body-font character, in pixels. */
const BODY_CHAR_WIDTH = 17

/** Horizontal advance of one heading-font character, in pixels. */
const HEADING_CHAR_WIDTH = 22

/** Default vertical gap between two consecutive body lines, in pixels. */
const BODY_LINE_GAP = 14

/** Default vertical gap before a heading line, in pixels. */
const HEADING_GAP_BEFORE = 30

/** Horizontal gap between two words of a line, in pixels. */
const WORD_GAP = 10

/** Role of a fixture line, which selects its font metrics. */
export type FixtureLineRole = 'heading' | 'body'

/** Description of a single recognized line used to build a fixture document. */
export interface FixtureLineSpec {
  /** Recognized text of the line, split into words by whitespace. */
  readonly text: string

  /**
   * Role of the line.
   *
   * A `heading` line is taller and uses a wider font than a `body` line, so
   * the layout analysis can flag it as a heading candidate. Defaults to
   * `body`.
   */
  readonly role?: FixtureLineRole

  /**
   * Extra vertical space placed before the line, in pixels.
   *
   * Defaults to a wider gap before a heading and a narrower one before a body
   * line. Pass a small value to model a heading wrapped over several lines.
   */
  readonly gapBefore?: number

  /** Recognition confidence reported for every word of the line. Defaults to 90. */
  readonly confidence?: number
}

/** Options that tune {@link stackFixtureLines}. */
export interface StackFixtureOptions {
  /** Width of the source image in pixels. Defaults to {@link A4_WIDTH_300DPI}. */
  readonly imageWidth?: number

  /** Height of the source image in pixels. Defaults to {@link A4_HEIGHT_300DPI}. */
  readonly imageHeight?: number

  /** Left margin of the text column, in pixels. Defaults to {@link FIXTURE_LEFT_MARGIN}. */
  readonly left?: number

  /** Top margin above the first line, in pixels. Defaults to {@link FIXTURE_TOP_MARGIN}. */
  readonly top?: number

  /** Prefix of the generated text-block identifiers. Defaults to `block`. */
  readonly idPrefix?: string
}

/**
 * Lay out a list of lines as word-level OCR blocks.
 *
 * Every line is split into whitespace-separated words; each word becomes one
 * {@link TextBlock} whose bounding box is derived from the line metrics. The
 * lines are stacked top to bottom with the configured gaps, which keeps the
 * coordinates deterministic and close to a real scan.
 *
 * Args:
 *   lines: Lines of the fixture document, in reading order.
 *   options: Optional image size, margins and identifier prefix.
 *
 * Returns:
 *   An {@link OCRDocument} whose blocks reproduce the given lines.
 */
export function stackFixtureLines(
  lines: readonly FixtureLineSpec[],
  options: StackFixtureOptions = {},
): OCRDocument {
  const imageWidth = options.imageWidth ?? A4_WIDTH_300DPI
  const imageHeight = options.imageHeight ?? A4_HEIGHT_300DPI
  const left = options.left ?? FIXTURE_LEFT_MARGIN
  const top = options.top ?? FIXTURE_TOP_MARGIN
  const idPrefix = options.idPrefix ?? 'block'

  const blocks: TextBlock[] = []
  const texts: string[] = []
  let cursor = top
  let counter = 0

  for (const line of lines) {
    const isHeading = line.role === 'heading'
    const height = isHeading ? HEADING_HEIGHT : BODY_HEIGHT
    const charWidth = isHeading ? HEADING_CHAR_WIDTH : BODY_CHAR_WIDTH
    const gapBefore = line.gapBefore ?? (isHeading ? HEADING_GAP_BEFORE : BODY_LINE_GAP)
    const confidence = line.confidence ?? 90
    const y = cursor + gapBefore

    let x = left
    for (const word of splitWords(line.text)) {
      const width = word.length * charWidth
      blocks.push({
        id: `${idPrefix}-${counter}`,
        text: word,
        confidence,
        bounds: { x, y, width, height },
      })
      counter += 1
      x += width + WORD_GAP
    }

    texts.push(line.text)
    cursor = y + height
  }

  return {
    imageWidth,
    imageHeight,
    text: texts.join('\n'),
    blocks,
  }
}

/**
 * Canonical lines of a complete discharge with all four target sections.
 *
 * The document carries the canonical captions, a heading wrapped over two
 * lines («Количество дней нахождения в медицинской организации») and a body
 * for every section. Exposed so tests can rebuild the same page with a
 * different native Tesseract hierarchy.
 */
export const COMPLETE_DISCHARGE_LINES: readonly FixtureLineSpec[] = [
  { text: 'Сведения о пациенте', role: 'heading' },
  { text: 'Фамилия, имя, отчество: Иванов Иван Иванович' },
  { text: 'Дата рождения: 01.01.1980' },
  { text: 'Пол: мужской' },
  { text: 'Количество дней нахождения в медицинской', role: 'heading' },
  { text: 'организации', role: 'heading', gapBefore: 6 },
  { text: '45' },
  { text: 'Заключительный клинический диагноз', role: 'heading' },
  { text: 'I48.0 Пароксизмальная фибрилляция предсердий' },
  { text: 'Анамнез заболевания', role: 'heading' },
  { text: 'Пациент болеет в течение 5 лет.' },
  { text: 'Ухудшение состояния в последние 2 недели.' },
]

/**
 * A complete discharge with all four target sections.
 *
 * Built from {@link COMPLETE_DISCHARGE_LINES}, so a test can attach a native
 * hierarchy that shares the same coordinates.
 */
export function completeDischargeOCRDocument(): OCRDocument {
  return stackFixtureLines(COMPLETE_DISCHARGE_LINES)
}

/**
 * A discharge whose headings and values carry typical OCR noise.
 *
 * The headings contain Latin homoglyphs and a character substitution, and the
 * body lines report low recognition confidence, so the fixture proves that the
 * structure is still recovered from an imperfect recognition.
 */
export function noisyDischargeOCRDocument(): OCRDocument {
  return stackFixtureLines([
    { text: 'Сведения o пациенте', role: 'heading' },
    { text: 'Фамилия, имя, отчество: Иванов Иван Иванович', confidence: 71 },
    { text: 'Дата рождения: 01.01.1980', confidence: 64 },
    { text: 'Количество дней нахождення в медицинской', role: 'heading' },
    { text: 'организации', role: 'heading', gapBefore: 6 },
    { text: '45', confidence: 82 },
    { text: 'Заключительный клинический диагноз', role: 'heading' },
    { text: 'I48.0 Пароксизмальная фибрилляция предсердий', confidence: 58 },
    { text: 'Анамнез забoлевания', role: 'heading' },
    { text: 'Пациент болеет в течение 5 лет.', confidence: 69 },
  ])
}

/**
 * A discharge that only contains two of the four target sections.
 *
 * The inpatient-days and diagnosis sections are absent, and the document
 * starts with an unheaded title that must not be mistaken for a target section.
 */
export function incompleteDischargeOCRDocument(): OCRDocument {
  return stackFixtureLines([
    { text: 'Выписной эпикриз', role: 'heading' },
    { text: 'Сведения о пациенте', role: 'heading' },
    { text: 'Фамилия, имя, отчество: Петров Пётр Петрович' },
    { text: 'Анамнез заболевания', role: 'heading' },
    { text: 'Пациент болеет в течение 10 дней.' },
  ])
}

/** A discharge without any of the known section headings. */
export function structurelessOCRDocument(): OCRDocument {
  return stackFixtureLines([
    { text: 'Выписной эпикриз', role: 'heading' },
    { text: 'Пациент находился на лечении.' },
    { text: 'Рекомендации выданы на руки.' },
  ])
}

/** Split a line into its non-empty whitespace-separated words. */
function splitWords(text: string): string[] {
  return text.split(/\s+/u).filter((word) => word.length > 0)
}

/**
 * Build a native Tesseract hierarchy from the same fixture lines.
 *
 * The lines are laid out with the exact metrics of {@link stackFixtureLines},
 * so the produced native lines reuse the coordinates of the flat blocks and a
 * caller can attach the hierarchy to a document built from the same lines. The
 * helper lets a test provide a different native line list than the flat blocks,
 * which is what a real engine segmentation change looks like to the layout
 * analysis.
 *
 * Args:
 *   lines: Native lines of the fixture document, in reading order.
 *   options: Optional image size, margins and identifier prefix.
 *
 * Returns:
 *   A native hierarchy whose blocks carry a single paragraph with one line per
 *   fixture line.
 */
export function nativeStructureFromFixtureLines(
  lines: readonly FixtureLineSpec[],
  options: StackFixtureOptions = {},
): OCRNativeStructure {
  const idPrefix = options.idPrefix ?? 'native'
  const { blocks } = stackFixtureLines(lines, options)
  const located = blocks.filter(hasTextBlockBounds)

  const grouped = new Map<number, (TextBlock & { readonly bounds: TextBounds })[]>()
  for (const block of located) {
    const row = grouped.get(block.bounds.y)
    if (row) {
      row.push(block)
    } else {
      grouped.set(block.bounds.y, [block])
    }
  }

  const nativeLines: OCRNativeLine[] = [...grouped.values()].map((row, index) => {
    const ordered = [...row].sort((left, right) => left.bounds.x - right.bounds.x)
    const text = ordered
      .map((block) => block.text.trim())
      .filter((value) => value.length > 0)
      .join(' ')
    const minX = Math.min(...ordered.map((block) => block.bounds.x))
    const minY = Math.min(...ordered.map((block) => block.bounds.y))
    const maxX = Math.max(...ordered.map((block) => block.bounds.x + block.bounds.width))
    const maxY = Math.max(...ordered.map((block) => block.bounds.y + block.bounds.height))

    return {
      id: `${idPrefix}-line-${index}`,
      text,
      order: index,
      confidence: 90,
      bounds: { x: minX, y: minY, width: maxX - minX, height: maxY - minY },
    }
  })

  const bounds =
    nativeLines.length > 0
      ? {
          x: Math.min(...nativeLines.map((line) => line.bounds.x)),
          y: Math.min(...nativeLines.map((line) => line.bounds.y)),
          width:
            Math.max(...nativeLines.map((line) => line.bounds.x + line.bounds.width)) -
            Math.min(...nativeLines.map((line) => line.bounds.x)),
          height:
            Math.max(...nativeLines.map((line) => line.bounds.y + line.bounds.height)) -
            Math.min(...nativeLines.map((line) => line.bounds.y)),
        }
      : { x: 0, y: 0, width: 0, height: 0 }
  const text = nativeLines.map((line) => line.text).join('\n')

  return {
    blocks: [
      {
        id: `${idPrefix}-block-0`,
        text,
        order: 0,
        confidence: 90,
        bounds,
        paragraphs: [
          {
            id: `${idPrefix}-paragraph-0`,
            text,
            order: 0,
            confidence: 90,
            bounds,
            lines: nativeLines,
          },
        ],
      },
    ],
  }
}
