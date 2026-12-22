import { describe, expect, it } from 'vitest'

import {
  describeInpatientDays,
  extractInpatientDays,
} from '@/application/services/InpatientDaysExtractor.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'

const CAPTION = 'Количество дней нахождения в медицинской организации'

/** Build a single layout line with the given text and reading-order position. */
function line(text: string, order: number): TextLine {
  return {
    text,
    bounds: { x: 10, y: 10 + order * 20, width: 300, height: 12 },
    order,
    blocks: [],
  }
}

/** Build a document layout from the given lines, top to bottom. */
function linesOf(...texts: string[]): TextLine[] {
  return texts.map((text, index) => line(text, index))
}

describe('extractInpatientDays', () => {
  it('returns null for an empty layout', () => {
    expect(extractInpatientDays([])).toBeNull()
  })

  it('returns null when the caption is absent', () => {
    expect(extractInpatientDays(linesOf('Сведения о пациенте', 'Иванов Иван Иванович'))).toBeNull()
  })

  it('extracts the value placed on the line below the caption', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '45'))).toBe(45)
  })

  it('extracts the value placed on the same line as the caption', () => {
    expect(extractInpatientDays(linesOf(`${CAPTION}: 12`))).toBe(12)
  })

  it('extracts the value when it carries an explicit day unit', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '12 дней'))).toBe(12)
  })

  it('extracts the value when it carries the abbreviated day unit «д»', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '12 д'))).toBe(12)
  })

  it('extracts the value glued to the abbreviated day unit', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '12д'))).toBe(12)
  })

  it('extracts the value under the abbreviated caption «Дней в стационаре»', () => {
    expect(extractInpatientDays(linesOf('Дней в стационаре', '7'))).toBe(7)
  })

  it('extracts a value written in words', () => {
    expect(extractInpatientDays(linesOf(CAPTION, 'пять'))).toBe(5)
  })

  it('extracts a compound value written in words', () => {
    expect(extractInpatientDays(linesOf(CAPTION, 'двадцать один день'))).toBe(21)
  })

  it('extracts the value below a caption wrapped over two lines', () => {
    expect(
      extractInpatientDays(
        linesOf('Количество дней нахождения в медицинской', 'организации', '30'),
      ),
    ).toBe(30)
  })

  it('joins a number split by a thousands separator', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '1.200'))).toBe(1200)
  })

  it('tolerates OCR noise in the caption', () => {
    expect(
      extractInpatientDays(linesOf('Количество дней нахождения в медицинской организацин', '7')),
    ).toBe(7)
  })

  it('returns zero for an explicit zero value', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '0'))).toBe(0)
  })

  it('ignores a stray number that precedes the caption', () => {
    expect(
      extractInpatientDays(
        linesOf('45', 'Количество дней нахождения в медицинской', 'организации', '7'),
      ),
    ).toBe(7)
  })

  it('returns null when the caption has no value', () => {
    expect(
      extractInpatientDays(linesOf(CAPTION, 'Заключительный клинический диагноз', 'I10')),
    ).toBeNull()
  })

  it('returns null for a duration expressed in hours', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '48 часов'))).toBeNull()
  })

  it('does not treat a duration in hours glued to its unit as days', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '48часов'))).toBeNull()
  })

  it('returns null when only hospitalization and discharge dates are present', () => {
    expect(
      extractInpatientDays(
        linesOf(CAPTION, 'Дата госпитализации: 01.02.2024', 'Дата выписки: 10.02.2024'),
      ),
    ).toBeNull()
  })

  it('does not extract a month-name date as a day count', () => {
    expect(extractInpatientDays(linesOf(CAPTION, 'Дата госпитализации: 1 февраля 2024'))).toBeNull()
    expect(extractInpatientDays(linesOf(CAPTION, '1 февраля 2024'))).toBeNull()
  })

  it('does not extract a number embedded in a sentence', () => {
    expect(extractInpatientDays(linesOf(CAPTION, 'выписан 20 февраля'))).toBeNull()
  })

  it('does not extract a duration expressed in another unit', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '5 лет'))).toBeNull()
  })

  it('keeps a later explicit day value after an hour duration', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '48 часов', '45'))).toBe(45)
  })

  it('does not mis-join two numbers separated by a space', () => {
    expect(extractInpatientDays(linesOf(CAPTION, '45 123'))).toBe(45)
  })

  it('stops the look-ahead at the next field caption', () => {
    expect(extractInpatientDays(linesOf(CAPTION, 'Дата рождения: 01.01.1980'))).toBeNull()
  })

  it('stops the look-ahead at the next section caption', () => {
    expect(
      extractInpatientDays(linesOf(CAPTION, 'Анамнез заболевания', 'Пациент болеет 5 лет.')),
    ).toBeNull()
  })

  it('uses the later occurrence when an earlier one has no value', () => {
    expect(
      extractInpatientDays(
        linesOf(CAPTION, 'Заключительный клинический диагноз', 'I10', CAPTION, '7'),
      ),
    ).toBe(7)
  })

  it('honours the maxLookaheadLines option', () => {
    const layout = linesOf(CAPTION, 'продолжение', 'продолжение', '45')

    expect(extractInpatientDays(layout, { maxLookaheadLines: 2 })).toBeNull()
    expect(extractInpatientDays(layout, { maxLookaheadLines: 3 })).toBe(45)
  })

  it('rejects a distorted caption at the default threshold but accepts it when relaxed', () => {
    const distorted = linesOf('Количество дней нахождения в медицинской', '9')

    expect(extractInpatientDays(distorted)).toBeNull()
    expect(extractInpatientDays(distorted, { matchThreshold: 0.7 })).toBe(9)
  })

  it('relaxes the caption threshold only on flagged lines', () => {
    const layout = linesOf('Количество дней нахождения в медицинской ор', '9')

    expect(extractInpatientDays(layout, { captionOrders: new Set([0]) })).toBe(9)
    expect(extractInpatientDays(layout)).toBeNull()
  })

  it('does not relax a flagged line when the relaxation is zero', () => {
    const layout = linesOf('Количество дней нахождения в медицинской ор', '9')

    expect(
      extractInpatientDays(layout, { captionOrders: new Set([0]), headingMatchRelaxation: 0 }),
    ).toBeNull()
  })

  it('falls back to the default threshold for a non-finite override', () => {
    const distorted = linesOf('Количество дней нахождения в медицинской', '9')

    expect(extractInpatientDays(distorted, { matchThreshold: Number.NaN })).toBeNull()
  })
})

describe('describeInpatientDays', () => {
  it('reports the value, caption, score and source line', () => {
    const detail = describeInpatientDays(linesOf(CAPTION, '45'))

    expect(detail.value).toBe(45)
    expect(detail.matchedCaption).toBe(CAPTION)
    expect(detail.matchScore).toBeGreaterThan(0.85)
    expect(detail.sourceText).toBe('45')
    expect(detail.missingReason).toBeNull()
  })

  it('reports the value placed on the same line as the caption', () => {
    const detail = describeInpatientDays(linesOf(`${CAPTION}: 12`))

    expect(detail.value).toBe(12)
    expect(detail.sourceText).toContain('12')
  })

  it('explains a missing caption', () => {
    const detail = describeInpatientDays(linesOf('Сведения о пациенте', 'Иванов Иван Иванович'))

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
  })

  it('explains a caption without a usable value', () => {
    const detail = describeInpatientDays(linesOf(CAPTION, 'нет данных'))

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
  })
})

describe('describeInpatientDays typed outcome and evidence', () => {
  /** Build a line that carries a source block. */
  function locatedLine(text: string, order: number, blockId: string): TextLine {
    return {
      text,
      bounds: { x: 5, y: 40 + order * 20, width: 250, height: 12 },
      order,
      blocks: [
        {
          id: blockId,
          text,
          confidence: 90,
          bounds: { x: 5, y: 40 + order * 20, width: 250, height: 12 },
        },
      ],
    }
  }

  it('records the accepted value line as exact evidence', () => {
    const detail = describeInpatientDays([
      locatedLine(CAPTION, 0, 'caption-block'),
      locatedLine('45', 1, 'value-block'),
    ])

    expect(detail.value).toBe(45)
    expect(detail.reasonCode).toBeNull()
    expect(detail.captionFound).toBe(true)
    expect(detail.sourceLine).toEqual({
      order: 1,
      bounds: { x: 5, y: 60, width: 250, height: 12 },
      blockIds: ['value-block'],
    })
    expect(detail.evidence).toEqual([
      {
        section: null,
        lineOrders: [1],
        blockIds: ['value-block'],
        geometry: {
          basis: 'source-scale-canonical-px',
          bounds: { x: 5, y: 60, width: 250, height: 12 },
        },
        precision: 'exact',
      },
    ])
  })

  it('marks a rejected candidate as invalid with its actual text and line', () => {
    const detail = describeInpatientDays([
      locatedLine(CAPTION, 0, 'caption-block'),
      locatedLine('48 часов', 1, 'hours-block'),
    ])

    expect(detail.value).toBeNull()
    expect(detail.reasonCode).toBe('invalid-candidate')
    expect(detail.captionFound).toBe(true)
    expect(detail.rejectedCandidate).toEqual({
      text: '48 часов',
      order: 1,
      bounds: { x: 5, y: 60, width: 250, height: 12 },
      blockIds: ['hours-block'],
    })
  })

  it('reports a caption without a value as not_found while keeping the caption', () => {
    const detail = describeInpatientDays(linesOf(CAPTION, 'нет данных'))

    expect(detail.value).toBeNull()
    expect(detail.reasonCode).toBe('value-not-found')
    expect(detail.captionFound).toBe(true)
    expect(detail.matchedCaption).toBe(CAPTION)
    expect(detail.rejectedCandidate).toBeNull()
  })

  it('does not invent evidence when the caption is absent', () => {
    const detail = describeInpatientDays(linesOf('Сведения о пациенте', '45'))

    expect(detail.value).toBeNull()
    expect(detail.reasonCode).toBe('caption-not-found')
    expect(detail.captionFound).toBe(false)
    expect(detail.evidence).toEqual([])
    expect(detail.sourceLine).toBeNull()
  })
})
