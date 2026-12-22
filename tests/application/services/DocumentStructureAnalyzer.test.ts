import { describe, expect, it } from 'vitest'

import {
  analyzeDocumentStructure,
  attachDocumentSections,
} from '@/application/services/DocumentStructureAnalyzer.ts'
import {
  analyzeTextLayout,
  type TextLayoutResult,
} from '@/application/services/TextLayoutAnalyzer.ts'
import { unionBounds } from '@confidentscan/text-layout'
import type { Document } from '@/domain/document/Document.ts'
import { DOCUMENT_SECTION_TYPES } from '@/domain/document/DocumentSection.ts'
import {
  SECTION_CAPTIONS,
  matchCaption,
  matchSectionCaption,
} from '@/domain/document/sectionCaptions.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import type { OCRNativeLine, OCRNativeStructure } from '@confidentscan/ocr-core'

/** Build a text block with the given box and text. */
function block(
  id: string,
  text: string,
  x: number,
  y: number,
  width = 300,
  height = 12,
): TextBlock {
  return { id, text, confidence: 90, bounds: { x, y, width, height } }
}

/** Build a tilted text block from the center of its left baseline edge. */
function tiltedBlock(
  id: string,
  text: string,
  x: number,
  y: number,
  length: number,
  thickness: number,
  angle: number,
): TextBlock {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const width = length * Math.abs(cos) + thickness * Math.abs(sin)
  const height = length * Math.abs(sin) + thickness * Math.abs(cos)
  const centerX = x + (length / 2) * cos
  const centerY = y + (length / 2) * sin

  return {
    id,
    text,
    confidence: 90,
    bounds: { x: centerX - width / 2, y: centerY - height / 2, width, height },
    rotation: { angle, length, thickness },
  }
}

/**
 * Lay the given lines out top to bottom as separate OCR blocks.
 *
 * Lines are spaced so that they never merge into a single line, which matches
 * the layout of a real discharge where every heading and value sits on its own
 * row.
 */
function layoutFromLines(entries: readonly string[]): TextLayoutResult {
  return analyzeTextLayout({
    blocks: entries.map((text, index) => block(`b${index}`, text, 10, 10 + index * 24)),
  })
}

/** Build a native Tesseract line from its text and reading-order index. */
function nativeLine(text: string, index: number, height = 12): OCRNativeLine {
  return {
    id: `nl${index}`,
    text,
    order: index,
    confidence: 90,
    bounds: { x: 10, y: 10 + index * 24, width: 300, height },
  }
}

/** Wrap native lines into a single native structure. */
function nativeStructureFromLines(lines: readonly OCRNativeLine[]): OCRNativeStructure {
  const bounds = unionBounds(lines.map((line) => line.bounds))
  const text = lines.map((line) => line.text).join('\n')

  return {
    blocks: [
      {
        id: 'nb0',
        text,
        order: 0,
        confidence: 90,
        bounds,
        paragraphs: [{ id: 'np0', text, order: 0, confidence: 90, bounds, lines }],
      },
    ],
  }
}

/** Lay the given lines out as a native Tesseract layout. */
function nativeLayoutFromLines(entries: readonly string[]): TextLayoutResult {
  return analyzeTextLayout({
    blocks: [],
    mode: 'tesseract',
    nativeStructure: nativeStructureFromLines(
      entries.map((text, index) => nativeLine(text, index)),
    ),
  })
}

/** The full text of every section, keyed by its type. */
function textByType(layout: TextLayoutResult): Record<string, string> {
  const result: Record<string, string> = {}
  for (const section of analyzeDocumentStructure(layout)) {
    result[section.type] = section.text
  }
  return result
}

/** Build a word-level OCR block with explicit geometry and confidence. */
function wordBlock(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  confidence: number,
): TextBlock {
  return { id, text, confidence, bounds: { x, y, width, height } }
}

/** Build a native Tesseract line with explicit geometry. */
function fragmentNativeLine(
  id: string,
  text: string,
  order: number,
  x: number,
  y: number,
  width: number,
  height: number,
): OCRNativeLine {
  return { id, text, order, confidence: 90, bounds: { x, y, width, height } }
}

/** Wrap blocks into a native layout that holds a single native line. */
function singleNativeLineLayout(text: string, blocks: readonly TextBlock[]): TextLayoutResult {
  const bounds = unionBounds(blocks.flatMap((block) => (block.bounds ? [block.bounds] : [])))
  const line: OCRNativeLine = {
    id: 'nl0',
    text,
    order: 0,
    confidence: 90,
    bounds,
  }

  return analyzeTextLayout({
    blocks: [...blocks],
    mode: 'tesseract',
    nativeStructure: nativeStructureFromLines([line]),
  })
}

/**
 * Lay out the «Сведения о пациенте: Т НС”» defect line as a native Tesseract
 * line whose five blocks include two far-right fragments, followed by the
 * full-name field. All coordinates are multiplied by `scale`, which lets the
 * tests assert that the behaviour is scale independent.
 */
function defectNativeLayout(scale = 1): TextLayoutResult {
  const scaleValue = (value: number): number => value * scale

  return analyzeTextLayout({
    blocks: [
      wordBlock(
        'block-88',
        'Сведения',
        scaleValue(22),
        scaleValue(10),
        scaleValue(107.5),
        scaleValue(22),
        94,
      ),
      wordBlock(
        'block-89',
        'о',
        scaleValue(137.5),
        scaleValue(10),
        scaleValue(11.5),
        scaleValue(11.5),
        92,
      ),
      wordBlock(
        'block-90',
        'пациенте:',
        scaleValue(157),
        scaleValue(10),
        scaleValue(100),
        scaleValue(17.5),
        92,
      ),
      wordBlock(
        'block-91',
        'Т',
        scaleValue(767),
        scaleValue(10),
        scaleValue(9),
        scaleValue(24.5),
        88,
      ),
      wordBlock(
        'block-92',
        'НС”',
        scaleValue(1173),
        scaleValue(10),
        scaleValue(49),
        scaleValue(26),
        3,
      ),
      wordBlock(
        'fio',
        'Фамилия, имя, отчество: Иванов Иван Иванович',
        scaleValue(10),
        scaleValue(34),
        scaleValue(300),
        scaleValue(12),
        90,
      ),
    ],
    mode: 'tesseract',
    nativeStructure: nativeStructureFromLines([
      fragmentNativeLine(
        'nl0',
        'Сведения о пациенте: Т НС”',
        0,
        scaleValue(22),
        scaleValue(10),
        scaleValue(1200),
        scaleValue(12),
      ),
      fragmentNativeLine(
        'nl1',
        'Фамилия, имя, отчество: Иванов Иван Иванович',
        1,
        scaleValue(10),
        scaleValue(34),
        scaleValue(300),
        scaleValue(12),
      ),
    ]),
  })
}

describe('analyzeDocumentStructure', () => {
  it('returns no sections for an empty layout', () => {
    expect(analyzeDocumentStructure(analyzeTextLayout({ blocks: [] }))).toEqual([])
  })

  it('finds every structural section and keeps the inpatient-days signature inside patientInfo', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Фамилия, имя, отчество: Иванов Иван Иванович',
      'Дата рождения: 01.01.1980',
      'Количество дней нахождения в медицинской организации',
      '45',
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])
    expect(sections.map((section) => section.type)).not.toContain('inpatientDays')
    expect(textByType(layout)).toEqual({
      patientInfo:
        'Фамилия, имя, отчество: Иванов Иван Иванович\nДата рождения: 01.01.1980\nКоличество дней нахождения в медицинской организации\n45',
      diagnosis: 'I10 Эссенциальная гипертензия',
      medicalHistory: 'Пациент болеет в течение 5 лет.',
    })
  })

  it('keeps the recognized heading as the section title', () => {
    const layout = layoutFromLines(['Анамнез заболевания', 'Пациент болеет.'])
    const [section] = analyzeDocumentStructure(layout)

    expect(section?.title).toBe('Анамнез заболевания')
  })

  it('does not capture the text of a neighbouring section', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Иванов Иван Иванович',
      'Количество дней нахождения в медицинской организации',
      '45',
      'Заключительный клинический диагноз',
      'I10 Гипертензия',
    ])

    const sections = analyzeDocumentStructure(layout)
    const patientInfo = sections.find((section) => section.type === 'patientInfo')
    const diagnosis = sections.find((section) => section.type === 'diagnosis')

    // The inpatient-days signature is a field, so it stays in patientInfo…
    expect(patientInfo?.text).toContain('Иванов Иван Иванович')
    expect(patientInfo?.text).toContain('45')
    // …but patientInfo must not capture the body of the next section.
    expect(patientInfo?.text).not.toContain('Гипертензия')
    expect(diagnosis?.text).toBe('I10 Гипертензия')
  })

  it('covers the heading and body with the section bounds', () => {
    const layout = layoutFromLines(['Сведения о пациенте', 'Иванов Иван Иванович'])
    const [section] = analyzeDocumentStructure(layout)

    expect(section?.bounds.x).toBe(10)
    expect(section?.bounds.y).toBe(10)
    expect(section?.bounds.height).toBeGreaterThan(12)
  })

  it('omits a section that is missing instead of substituting a neighbour', () => {
    const layout = layoutFromLines(['Сведения о пациенте', 'Иванов Иван Иванович'])
    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual(['patientInfo'])
  })

  it('does not invent a section for unheaded text', () => {
    const layout = layoutFromLines(['Свободный текст без заголовка.', 'Ещё одна строка.'])

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('recognizes headings distorted by OCR homoglyphs', () => {
    const layout = layoutFromLines(['Анамнез забoлевания', 'Пациент болеет.'])

    expect(textByType(layout).medicalHistory).toBe('Пациент болеет.')
  })

  it('never treats an inpatient-days signature as a section, even with an OCR substitution', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Иванов Иван Иванович',
      'Количество дней нахождення в медицинской организации',
      '30',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual(['patientInfo'])
    expect(sections[0]?.text).toContain('30')
  })

  it('matches a heading wrapped over several lines', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Иванов Иван Иванович',
      'Заключительный клинический',
      'диагноз',
      'I10 Гипертензия',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual(['patientInfo', 'diagnosis'])
    expect(textByType(layout).diagnosis).toBe('I10 Гипертензия')
  })

  it('does not absorb a value line that precedes a wrapped heading', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Количество дней нахождения в медицинской организации',
      '45',
      'Заключительный клинический',
      'диагноз',
      'I10 Гипертензия',
    ])

    const sections = analyzeDocumentStructure(layout)
    const patientInfo = sections.find((section) => section.type === 'patientInfo')
    const diagnosis = sections.find((section) => section.type === 'diagnosis')

    expect(sections.map((section) => section.type)).toEqual(['patientInfo', 'diagnosis'])
    expect(patientInfo?.text).toContain('45')
    expect(patientInfo?.text).not.toContain('Гипертензия')
    expect(diagnosis?.text).toBe('I10 Гипертензия')
    expect(diagnosis?.title).toBe('Заключительный клинический диагноз')
  })

  it('returns a single section for a duplicated heading and keeps the longest body', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Фамилия: Иванов',
      'Сведения о пациенте',
      'Дата рождения: 01.01.1980',
      'Адрес: ул. Пушкина, д. 1',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections).toHaveLength(1)
    expect(sections[0]?.type).toBe('patientInfo')
    expect(sections[0]?.text).toContain('Дата рождения')
    expect(sections[0]?.text).toContain('Адрес')
  })

  it('yields a section with an empty body when the heading ends the document', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Иванов Иван Иванович',
      'Анамнез заболевания',
    ])
    const sections = analyzeDocumentStructure(layout)
    const history = sections.find((section) => section.type === 'medicalHistory')
    const lastLine = layout.lines[layout.lines.length - 1]

    expect(history?.text).toBe('')
    expect(history?.bounds).toEqual(lastLine?.bounds)
  })

  it('orders the result by the known sequence even when the document differs', () => {
    const layout = layoutFromLines([
      'Анамнез заболевания',
      'Пациент болеет.',
      'Сведения о пациенте',
      'Иванов Иван Иванович',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual(['patientInfo', 'medicalHistory'])
  })

  it('accepts a slightly distorted caption on a layout heading candidate', () => {
    // Three substitutions leave the similarity below the strict threshold but
    // above the relaxed one; the taller line is flagged as a heading candidate.
    const layout = analyzeTextLayout({
      blocks: [
        block('h', 'анамнъз зъболеванъя', 10, 10, 300, 20),
        block('b1', 'Пациент болеет.', 10, 40),
        block('b2', 'Пять лет.', 10, 64),
      ],
    })

    expect(layout.headings.map((heading) => heading.text)).toContain('анамнъз зъболеванъя')
    expect(textByType(layout).medicalHistory).toBe('Пациент болеет.\nПять лет.')
  })

  it('rejects the same distorted caption when the line is not a heading candidate', () => {
    const layout = analyzeTextLayout({
      blocks: [block('h', 'анамнъз зъболеванъя', 10, 10), block('b1', 'Пациент болеет.', 10, 34)],
    })

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('disables wrapped-heading matching when maxHeadingLines is one', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Иванов Иван Иванович',
      'Количество дней нахождения в медицинской',
      'организации',
      '30',
    ])

    const types = analyzeDocumentStructure(layout, { maxHeadingLines: 1 }).map(
      (section) => section.type,
    )

    expect(types).toEqual(['patientInfo'])
  })

  it('rejects a distorted heading when matchThreshold is raised', () => {
    const layout = layoutFromLines(['Анамнез заболивания', 'Пациент болеет.'])

    expect(analyzeDocumentStructure(layout)).toHaveLength(1)
    expect(analyzeDocumentStructure(layout, { matchThreshold: 0.99 })).toEqual([])
  })

  it('honours a custom headingMatchRelaxation', () => {
    const layout = analyzeTextLayout({
      blocks: [
        block('h', 'анамнъз зъболеванъя', 10, 10, 300, 20),
        block('b1', 'Пациент болеет.', 10, 40),
      ],
    })

    expect(analyzeDocumentStructure(layout)).toHaveLength(1)
    expect(analyzeDocumentStructure(layout, { headingMatchRelaxation: 0 })).toEqual([])
  })

  it('relaxes matching for a line flagged only as a caption candidate', () => {
    const layout = analyzeTextLayout({
      blocks: [
        block('c', 'анамнъз зъболеванъя', 10, 10, 300, 8),
        block('b1', 'Пациент болеет.', 10, 40),
        block('b2', 'Ещё одна строка.', 10, 64),
        block('b3', 'И ещё строка.', 10, 88),
      ],
    })

    expect(analyzeDocumentStructure(layout)).toHaveLength(1)
    expect(analyzeDocumentStructure(layout, { headingMatchRelaxation: 0 })).toEqual([])
  })

  it('recovers a caption whose spaces OCR dropped on a caption candidate', () => {
    // The whitespace-sensitive comparison stays below the relaxed threshold, so
    // only the heading-aware (space-insensitive) comparison recovers the line.
    const layout = analyzeTextLayout({
      blocks: [
        block('c', 'Анамнеззаболеванuяxxxx', 10, 10, 300, 8),
        block('b1', 'Пациент болеет.', 10, 40),
        block('b2', 'Ещё одна строка.', 10, 64),
        block('b3', 'И ещё строка.', 10, 88),
      ],
    })

    expect(analyzeDocumentStructure(layout)).toHaveLength(1)
    expect(analyzeDocumentStructure(layout, { headingMatchRelaxation: 0 })).toEqual([])
  })

  it('clamps an out-of-range matchThreshold to the unit interval', () => {
    const layout = layoutFromLines(['Анамнез заболевания', 'Пациент болеет.'])

    // A threshold above one would reject every caption; clamping to one still
    // accepts the exact caption.
    expect(analyzeDocumentStructure(layout, { matchThreshold: 5 })).toHaveLength(1)
  })

  it('does not mutate the input layout', () => {
    const layout = layoutFromLines(['Анамнез заболевания', 'Пациент болеет.'])
    const snapshot = JSON.parse(JSON.stringify(layout)) as unknown

    analyzeDocumentStructure(layout)

    expect(JSON.parse(JSON.stringify(layout))).toEqual(snapshot)
  })
})

describe('analyzeDocumentStructure with a merged heading', () => {
  it('recovers a heading merged with adjacent text on a heading candidate line', () => {
    const layout = analyzeTextLayout({
      blocks: [
        block('h', 'Анамнез заболевания Название-Района', 10, 10, 300, 20),
        block('b', 'Пациент болеет в течение 5 лет.', 10, 40),
      ],
    })

    expect(textByType(layout).medicalHistory).toBe('Пациент болеет в течение 5 лет.')
  })

  it('does not promote a merged heading line without layout heading evidence', () => {
    const layout = analyzeTextLayout({
      blocks: [
        block('h', 'Анамнез заболевания Название-Района', 10, 10),
        block('b', 'Пациент болеет.', 10, 34),
      ],
    })

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('does not promote a body line that merely starts with a caption word', () => {
    const layout = layoutFromLines(['Пациент 45 лет', 'Диагноз: J18.9'])

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })
})

describe('analyzeDocumentStructure on raw detector blocks', () => {
  it('finds a heading that the layout merged with a neighbouring detector block', () => {
    const layout = analyzeTextLayout({
      blocks: [
        block('p', 'Сведения о пациенте', 10, 10),
        block('d', 'Заключительный клинический диагноз', 10, 34),
        block('af', 'I48.0 Пароксизмальная фибрилляция предсердий', 10, 58),
        block('h', 'Анамнез заболевания', 10, 82),
        block('noise', '№ 12345', 320, 82, 120),
        block('b1', 'Пациент болеет в течение 5 лет.', 10, 106),
      ],
    })

    const merged = layout.lines.find((line) => line.text.includes('Анамнез заболевания'))
    // The heading block merged with the right-side noise into a single line, so
    // the joined text is no longer a caption…
    expect(merged?.text).toBe('Анамнез заболевания № 12345')
    expect(matchSectionCaption(merged?.text ?? '')).toBeNull()

    // …but the heading block still opens the section at that line.
    const sections = analyzeDocumentStructure(layout)
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const history = sections.find((section) => section.type === 'medicalHistory')

    expect(history?.title).toBe('Анамнез заболевания')
    expect(history?.text).toBe('Пациент болеет в течение 5 лет.')
    expect(diagnosis?.text).toBe('I48.0 Пароксизмальная фибрилляция предсердий')
    expect(diagnosis?.text).not.toContain('болеет')
  })

  it('finds a heading that the layout merged at the end of a line', () => {
    const layout = analyzeTextLayout({
      blocks: [
        block('d', 'Заключительный клинический диагноз', 10, 10),
        block('af', 'I48.0 Пароксизмальная фибрилляция предсердий', 10, 34),
        block('noise', '№ 12345', 10, 58, 290),
        block('h', 'Анамнез заболевания', 310, 58, 200),
        block('b1', 'Пациент болеет.', 10, 82),
      ],
    })

    const merged = layout.lines.find((line) => line.text.includes('Анамнез заболевания'))
    expect(merged?.text).toBe('№ 12345 Анамнез заболевания')

    const sections = analyzeDocumentStructure(layout)
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const history = sections.find((section) => section.type === 'medicalHistory')

    expect(history?.title).toBe('Анамнез заболевания')
    expect(history?.text).toBe('Пациент болеет.')
    expect(diagnosis?.text).toBe('I48.0 Пароксизмальная фибрилляция предсердий')
  })

  it('does not promote a word-level block that equals a caption alias', () => {
    const layout = analyzeTextLayout({
      blocks: [block('w1', 'Пациент', 10, 10, 100), block('w2', 'болеет.', 120, 10, 100)],
    })

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })
})

describe('analyzeDocumentStructure block headings beside body blocks', () => {
  it('keeps the body block the layout separated from an overlapping heading', () => {
    // The two blocks overlap almost completely in X, so the layout keeps them
    // on different lines even though their centers are close. The heading then
    // opens its section on its own line and the body is not swallowed.
    const layout = analyzeTextLayout({
      blocks: [
        block('head', 'Анамнез заболевания', 20, 10, 250, 12),
        block('body', 'Пациент болеет в течение 5 лет.', 20, 12, 900, 12),
      ],
    })

    expect(layout.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])

    const history = analyzeDocumentStructure(layout).find(
      (section) => section.type === 'medicalHistory',
    )

    expect(history?.title).toBe('Анамнез заболевания')
    expect(history?.text).toBe('Пациент болеет в течение 5 лет.')
  })

  it('keeps a body block recognized before a block-level heading on the same line', () => {
    const layout = analyzeTextLayout({
      blocks: [
        wordBlock('diag', 'I48.0 Пароксизмальная фибрилляция предсердий', 10, 34, 500, 12, 90),
        wordBlock('head', 'Анамнез заболевания', 520, 34, 200, 12, 90),
        wordBlock('body', 'Пациент болеет.', 10, 58, 300, 12, 90),
      ],
      mode: 'tesseract',
      nativeStructure: nativeStructureFromLines([
        fragmentNativeLine('nl0', 'Заключительный клинический диагноз', 0, 10, 10, 300, 12),
        fragmentNativeLine(
          'nl1',
          'I48.0 Пароксизмальная фибрилляция предсердий Анамнез заболевания',
          1,
          10,
          34,
          720,
          12,
        ),
        fragmentNativeLine('nl2', 'Пациент болеет.', 2, 10, 58, 300, 12),
      ]),
    })

    const sections = analyzeDocumentStructure(layout)
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const history = sections.find((section) => section.type === 'medicalHistory')

    expect(history?.title).toBe('Анамнез заболевания')
    expect(history?.text).toBe('Пациент болеет.')
    // The diagnosis recognized to the left of the heading stays in the
    // diagnosis section instead of being swallowed by the heading.
    expect(diagnosis?.text).toContain('I48.0 Пароксизмальная фибрилляция предсердий')
    // The section bounds cover the recovered sibling block, so downstream line
    // matching finds the recovered line inside the section.
    expect(diagnosis?.bounds.x).toBeLessThanOrEqual(10)
    expect(diagnosis?.bounds.y).toBeLessThanOrEqual(34)
    expect((diagnosis?.bounds.x ?? 0) + (diagnosis?.bounds.width ?? 0)).toBeGreaterThanOrEqual(510)
    expect((diagnosis?.bounds.y ?? 0) + (diagnosis?.bounds.height ?? 0)).toBeGreaterThanOrEqual(46)
  })

  it('keeps a body block recognized after a block-level heading on the same line', () => {
    const layout = analyzeTextLayout({
      blocks: [
        wordBlock('head', 'Анамнез заболевания', 10, 34, 200, 12, 90),
        wordBlock('body', 'Пациент болеет.', 520, 34, 300, 12, 90),
        wordBlock('tail', 'Наблюдается у кардиолога.', 10, 58, 300, 12, 90),
      ],
      mode: 'tesseract',
      nativeStructure: nativeStructureFromLines([
        fragmentNativeLine('nl0', 'Анамнез заболевания Пациент болеет.', 0, 10, 34, 820, 12),
        fragmentNativeLine('nl1', 'Наблюдается у кардиолога.', 1, 10, 58, 300, 12),
      ]),
    })

    const history = analyzeDocumentStructure(layout).find(
      (section) => section.type === 'medicalHistory',
    )

    expect(history?.title).toBe('Анамнез заболевания')
    expect(history?.text).toBe('Пациент болеет.\nНаблюдается у кардиолога.')
  })
})

describe('analyzeDocumentStructure on a native layout', () => {
  it('finds the same sections as the geometric layout for the same page', () => {
    const entries = [
      'Сведения о пациенте',
      'Фамилия, имя, отчество: Иванов Иван Иванович',
      'Дата рождения: 01.01.1980',
      'Количество дней нахождения в медицинской организации',
      '45',
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ]

    const native = nativeLayoutFromLines(entries)
    const geometric = layoutFromLines(entries)

    expect(analyzeDocumentStructure(native).map((section) => section.type)).toEqual(
      analyzeDocumentStructure(geometric).map((section) => section.type),
    )
    expect(textByType(native)).toEqual(textByType(geometric))
  })

  it('applies the heading relaxation to a native heading candidate', () => {
    const layout = analyzeTextLayout({
      blocks: [],
      mode: 'tesseract',
      nativeStructure: nativeStructureFromLines([
        nativeLine('анамнъз зъболеванъя', 0, 20),
        nativeLine('Пациент болеет.', 1),
        nativeLine('Пять лет.', 2),
      ]),
    })

    expect(layout.headings.map((heading) => heading.text)).toContain('анамнъз зъболеванъя')
    expect(analyzeDocumentStructure(layout)).toHaveLength(1)
    expect(textByType(layout).medicalHistory).toBe('Пациент болеет.\nПять лет.')
  })

  it('relaxes matching for a native line flagged only as a caption candidate', () => {
    const layout = analyzeTextLayout({
      blocks: [],
      mode: 'tesseract',
      nativeStructure: nativeStructureFromLines([
        nativeLine('анамнъз зъболеванъя', 0, 8),
        nativeLine('Пациент болеет.', 1),
        nativeLine('Ещё одна строка.', 2),
        nativeLine('И ещё строка.', 3),
      ]),
    })

    expect(analyzeDocumentStructure(layout)).toHaveLength(1)
    expect(analyzeDocumentStructure(layout, { headingMatchRelaxation: 0 })).toEqual([])
  })
})

describe('analyzeDocumentStructure section boundaries', () => {
  it('keeps the diagnosis and medicalHistory bodies disjoint', () => {
    const layout = layoutFromLines([
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
      'Наблюдается у кардиолога.',
    ])

    const sections = analyzeDocumentStructure(layout)
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const history = sections.find((section) => section.type === 'medicalHistory')

    expect(sections.map((section) => section.type)).toEqual(['diagnosis', 'medicalHistory'])
    expect(diagnosis?.text).toBe('I10 Эссенциальная гипертензия')
    expect(history?.text).toBe('Пациент болеет в течение 5 лет.\nНаблюдается у кардиолога.')
    expect(diagnosis?.text).not.toContain('болеет')
    expect(history?.text).not.toContain('Гипертензия')
  })

  it('does not overlap the bounds of neighbouring sections', () => {
    const layout = layoutFromLines([
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])

    const sections = analyzeDocumentStructure(layout)
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const history = sections.find((section) => section.type === 'medicalHistory')

    expect(diagnosis).toBeDefined()
    expect(history).toBeDefined()
    expect((diagnosis?.bounds.y ?? 0) + (diagnosis?.bounds.height ?? 0)).toBeLessThanOrEqual(
      history?.bounds.y ?? 0,
    )
  })

  it('closes every section before the next heading in a chain of three sections', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Фамилия, имя, отчество: Иванов Иван Иванович',
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])

    expect(textByType(layout)).toEqual({
      patientInfo: 'Фамилия, имя, отчество: Иванов Иван Иванович',
      diagnosis: 'I10 Эссенциальная гипертензия',
      medicalHistory: 'Пациент болеет в течение 5 лет.',
    })
  })

  it('keeps the bounds of three neighbouring sections pairwise disjoint', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Фамилия, имя, отчество: Иванов Иван Иванович',
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual([...DOCUMENT_SECTION_TYPES])
    for (let index = 1; index < sections.length; index += 1) {
      const previous = sections[index - 1]
      const current = sections[index]
      expect((previous?.bounds.y ?? 0) + (previous?.bounds.height ?? 0)).toBeLessThanOrEqual(
        current?.bounds.y ?? 0,
      )
    }
  })

  it('closes a section before a heading wrapped over two lines', () => {
    const layout = layoutFromLines([
      'Заключительный клинический диагноз',
      'I10 Гипертензия',
      'Анамнез',
      'заболевания',
      'Пациент болеет.',
    ])

    expect(textByType(layout)).toEqual({
      diagnosis: 'I10 Гипертензия',
      medicalHistory: 'Пациент болеет.',
    })
  })

  it('starts the body on the line that follows the heading', () => {
    const layout = layoutFromLines([
      'Анамнез заболевания',
      'Первая строка тела.',
      'Вторая строка тела.',
    ])

    const [history] = analyzeDocumentStructure(layout)

    expect(history?.title).toBe('Анамнез заболевания')
    expect(history?.text).toBe('Первая строка тела.\nВторая строка тела.')
  })

  it('gives the first of two consecutive headings an empty body', () => {
    const layout = layoutFromLines([
      'Заключительный клинический диагноз',
      'Анамнез заболевания',
      'Пациент болеет.',
    ])

    const sections = analyzeDocumentStructure(layout)
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const history = sections.find((section) => section.type === 'medicalHistory')

    expect(sections.map((section) => section.type)).toEqual(['diagnosis', 'medicalHistory'])
    expect(diagnosis?.text).toBe('')
    expect(history?.text).toBe('Пациент болеет.')
  })

  it('keeps an unreliable heading line inside the enclosing section', () => {
    const layout = layoutFromLines([
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания: 20 лет',
      'Пациент болеет.',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual(['diagnosis'])
    expect(sections[0]?.text).toContain('Анамнез заболевания: 20 лет')
  })

  it('orders a non-standard section layout without overlapping the bodies', () => {
    const layout = layoutFromLines([
      'Анамнез заболевания',
      'Пациент болеет.',
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual(['diagnosis', 'medicalHistory'])
    expect(textByType(layout)).toEqual({
      diagnosis: 'I10 Эссенциальная гипертензия',
      medicalHistory: 'Пациент болеет.',
    })
  })

  it('starts a wrapped heading body after its last line', () => {
    const layout = layoutFromLines(['Заключительный клинический', 'диагноз', 'I10 Гипертензия'])

    const [diagnosis] = analyzeDocumentStructure(layout)

    expect(diagnosis?.title).toBe('Заключительный клинический диагноз')
    expect(diagnosis?.text).toBe('I10 Гипертензия')
  })
})

describe('analyzeDocumentStructure section/field separation', () => {
  it('keeps an inpatient-days field label with its inline value inside patientInfo', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Фамилия, имя, отчество: Иванов Иван Иванович',
      'Количество дней нахождения в медицинской организации: 3 д',
      'Результат госпитализации: улучшение',
      'Заключительный клинический диагноз',
      'I48.0 Пароксизмальная фибрилляция предсердий',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])

    const sections = analyzeDocumentStructure(layout)

    // The field signature must not open a section of its own: all three
    // structural sections are still found and the field stays in patientInfo.
    expect(sections.map((section) => section.type)).toEqual([
      'patientInfo',
      'diagnosis',
      'medicalHistory',
    ])
    expect(textByType(layout).patientInfo).toContain('3 д')
    expect(textByType(layout).patientInfo).toContain('Результат госпитализации')
  })

  it('does not let a field label truncate the section that contains it', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Дата рождения: 01.01.1980',
      'Количество дней в стационаре: 7',
      'Пол: мужской',
    ])

    const [patientInfo] = analyzeDocumentStructure(layout)

    expect(patientInfo?.type).toBe('patientInfo')
    expect(patientInfo?.text).toContain('7')
    expect(patientInfo?.text).toContain('Пол: мужской')
  })

  it('does not create a section from a standalone inpatient-days signature', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Иванов Иван Иванович',
      'Количество дней нахождения в медицинской организации',
      '45',
    ])

    const sections = analyzeDocumentStructure(layout)

    expect(sections.map((section) => section.type)).toEqual(['patientInfo'])
    expect(sections[0]?.text).toContain('45')
  })

  it('ends a section at the next heading instead of the end of the page', () => {
    const layout = layoutFromLines([
      'Сведения о пациенте',
      'Иванов Иван Иванович',
      'Заключительный клинический диагноз',
      'I10 Гипертензия',
      'Посторонняя строка без заголовка.',
    ])

    const sections = analyzeDocumentStructure(layout)
    const patientInfo = sections.find((section) => section.type === 'patientInfo')
    const diagnosis = sections.find((section) => section.type === 'diagnosis')

    expect(patientInfo?.text).toBe('Иванов Иван Иванович')
    expect(patientInfo?.text).not.toContain('Гипертензия')
    expect(diagnosis?.text).toContain('Гипертензия')
  })
})

describe('attachDocumentSections', () => {
  it('returns a copy of the document carrying the sections', () => {
    const document: Document = {
      id: 'doc-1',
      image: {
        id: 'img-1',
        name: 'doc.png',
        blob: new Blob(),
        width: 10,
        height: 10,
        mimeType: 'image/png',
      },
      status: 'completed',
    }
    const layout = layoutFromLines(['Анамнез заболевания', 'Пациент болеет.'])
    const sections = analyzeDocumentStructure(layout)

    const enriched = attachDocumentSections(document, sections)

    expect(enriched.sections).toEqual(sections)
    expect(document.sections).toBeUndefined()
    expect(enriched.id).toBe('doc-1')
  })
})

describe('analyzeDocumentStructure on a native line with far-right fragments', () => {
  it('finds the heading on the leftmost run and keeps the raw line intact', () => {
    const layout = defectNativeLayout()
    const sections = analyzeDocumentStructure(layout)
    const patientInfo = sections.find((section) => section.type === 'patientInfo')
    const line = layout.lines[0]

    expect(patientInfo?.title).toBe('Сведения о пациенте:')
    expect(patientInfo?.text).toBe('Фамилия, имя, отчество: Иванов Иван Иванович')
    // The raw OCR line and every block identifier are preserved.
    expect(line?.text).toBe('Сведения о пациенте: Т НС”')
    expect(line?.blocks.map((block) => block.id)).toEqual([
      'block-88',
      'block-89',
      'block-90',
      'block-91',
      'block-92',
    ])
  })

  it('accepts the leftmost run with the exact caption score', () => {
    expect(matchCaption('Сведения о пациенте:', SECTION_CAPTIONS, 1)?.score).toBe(1)
  })

  it('behaves identically when every coordinate is scaled', () => {
    for (const scale of [2, 0.5]) {
      const sections = analyzeDocumentStructure(defectNativeLayout(scale))
      const patientInfo = sections.find((section) => section.type === 'patientInfo')

      expect(patientInfo?.title).toBe('Сведения о пациенте:')
      expect(patientInfo?.text).toBe('Фамилия, имя, отчество: Иванов Иван Иванович')
    }
  })

  it('does not fire when the block texts do not reproduce the line text', () => {
    const layout = singleNativeLineLayout('Сведения о пациенте: Т НС”', [
      wordBlock('block-88', 'Сведения', 22, 10, 107.5, 22, 94),
      wordBlock('block-89', 'о', 137.5, 10, 11.5, 11.5, 92),
      wordBlock('block-90', 'пациенте:', 157, 10, 100, 17.5, 92),
      wordBlock('block-91', 'Т', 767, 10, 9, 24.5, 88),
      wordBlock('block-92', 'НС”', 1173, 10, 49, 26, 3),
      wordBlock('extra', 'лишнее', 1300, 10, 60, 20, 90),
    ])

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('does not open a section from an ordinary body line split into runs', () => {
    const layout = singleNativeLineLayout('Пациент 45 лет', [
      wordBlock('a', 'Пациент', 10, 10, 90, 12, 90),
      wordBlock('b', '45', 300, 10, 30, 12, 90),
      wordBlock('c', 'лет', 500, 10, 40, 12, 90),
    ])

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('does not fire when a meaningful continuation follows the heading', () => {
    const layout = singleNativeLineLayout('Сведения о пациенте получены со слов', [
      wordBlock('a', 'Сведения', 10, 10, 100, 12, 90),
      wordBlock('b', 'о', 120, 10, 12, 12, 90),
      wordBlock('c', 'пациенте', 142, 10, 100, 12, 90),
      wordBlock('d', 'получены', 700, 10, 100, 12, 90),
      wordBlock('e', 'со', 820, 10, 30, 12, 90),
      wordBlock('f', 'слов', 870, 10, 50, 12, 90),
    ])

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('does not fire on a significant second column beside the heading', () => {
    const layout = singleNativeLineLayout('Анамнез заболевания Название-Района', [
      wordBlock('a', 'Анамнез', 10, 10, 90, 12, 90),
      wordBlock('b', 'заболевания', 110, 10, 120, 12, 90),
      wordBlock('c', 'Название-Района', 700, 10, 150, 12, 90),
    ])

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('does not fire on a run that only approximates a caption', () => {
    const layout = singleNativeLineLayout('Сведения о пациент Т НС”', [
      wordBlock('a', 'Сведения', 22, 10, 107.5, 22, 94),
      wordBlock('b', 'о', 137.5, 10, 11.5, 11.5, 92),
      wordBlock('c', 'пациент', 157, 10, 100, 17.5, 92),
      wordBlock('d', 'Т', 767, 10, 9, 24.5, 88),
      wordBlock('e', 'НС”', 1173, 10, 49, 26, 3),
    ])

    expect(analyzeDocumentStructure(layout)).toEqual([])
  })

  it('keeps the diagnosis and medicalHistory sections unchanged', () => {
    const layout = layoutFromLines([
      'Заключительный клинический диагноз',
      'I10 Эссенциальная гипертензия',
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])

    expect(textByType(layout)).toEqual({
      diagnosis: 'I10 Эссенциальная гипертензия',
      medicalHistory: 'Пациент болеет в течение 5 лет.',
    })
  })
})

describe('analyzeDocumentStructure after a local body replay', () => {
  it('keeps the diagnosis and history bodies disjoint in reading order', () => {
    const header = (id: string, text: string, y: number) =>
      tiltedBlock(id, text, 620, y, 400, 14, -0.05)
    const body = (id: string, text: string, y: number, length: number) =>
      tiltedBlock(id, text, 20, y, length, 14, -0.05)
    const layout = analyzeTextLayout({
      blocks: [
        header('h1', 'Служебная строка первая', 100),
        header('h2', 'Служебная строка вторая', 130),
        body('p1', 'Сведения о пациенте', 200, 250),
        body('p2', 'Пациент поступил в отделение в тяжёлом состоянии.', 230, 900),
        body('d1', 'Заключительный диагноз', 290, 260),
        body('d2', 'Основное заболевание требует уточнения по данным.', 320, 850),
        body('m1', 'Анамнез заболевания', 380, 250),
        body('m2', 'Заболел остро несколько дней назад, лечился дома.', 410, 880),
      ],
      imageWidth: 1000,
      imageHeight: 600,
    })

    const sections = analyzeDocumentStructure(layout)
    const patientInfo = sections.find((section) => section.type === 'patientInfo')
    const diagnosis = sections.find((section) => section.type === 'diagnosis')
    const history = sections.find((section) => section.type === 'medicalHistory')

    expect(patientInfo?.text).toContain('Пациент поступил в отделение')
    expect(diagnosis?.text).toContain('Основное заболевание')
    expect(history?.text).toContain('Заболел остро несколько дней назад')
    expect(diagnosis?.text).not.toContain('Анамнез')
    expect(history?.text).not.toContain('Основное заболевание')
  })
})
