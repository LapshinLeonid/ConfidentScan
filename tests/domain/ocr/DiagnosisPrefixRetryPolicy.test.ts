import { describe, expect, it } from 'vitest'

import {
  assessDiagnosisPrefixRetry,
  planDiagnosisPrefixRetry,
  prefixLeadingGlyphOffset,
  type DiagnosisPrefixRetryAlignmentStep,
  type DiagnosisPrefixRetryCrop,
  type DiagnosisPrefixRetryEvidence,
  type DiagnosisPrefixRetryGeometry,
} from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'

/** Build a trivial alignment where every UTF-16 unit is one time step. */
const alignmentFor = (text: string): DiagnosisPrefixRetryAlignmentStep[] =>
  Array.from({ length: text.length }, (_unused, index) => ({
    offset: index,
    length: 1,
    startStep: index,
    endStepExclusive: index + 1,
  }))

const LINE = 'Основное заболевание: 48 2 Персистирующая форма атипичного трепетания предсердий'

const geometry: DiagnosisPrefixRetryGeometry = {
  x: 100,
  y: 200,
  width: 1200,
  height: 30,
}

const planningInput = (text: string, overrides: Partial<DiagnosisPrefixRetryGeometry> = {}) => ({
  text,
  alignment: alignmentFor(text),
  timeSteps: text.length,
  geometry: { ...geometry, ...overrides },
})

const crop = (overrides: Partial<DiagnosisPrefixRetryCrop> = {}): DiagnosisPrefixRetryCrop => ({
  variant: 'first-word',
  bounds: { x: 0, y: 0, width: 100, height: 30 },
  inputWidth: 160,
  inputHeight: 48,
  text: 'Основное заболевание: I48 2 Персистирующая',
  leadingGlyphConfidence: 0.95,
  recognized: true,
  reason: null,
  ...overrides,
})

const evidence = (crops: readonly DiagnosisPrefixRetryCrop[]): DiagnosisPrefixRetryEvidence => ({
  status: 'skipped',
  reason: null,
  firstAnchorWord: 'Персистирующая',
  secondAnchorWord: 'форма',
  confirmedCode: null,
  crops,
})

describe('planDiagnosisPrefixRetry', () => {
  it('plans two bounded crops that start at the block left edge', () => {
    const decision = planDiagnosisPrefixRetry(planningInput(LINE))

    expect(decision.applicable).toBe(true)
    if (!decision.applicable) {
      return
    }

    const [first, second] = decision.plan.crops
    expect(decision.plan.firstAnchorWord).toBe('Персистирующая')
    expect(decision.plan.secondAnchorWord).toBe('форма')
    expect(first.bounds.x).toBe(geometry.x)
    expect(second.bounds.x).toBe(geometry.x)
    expect(first.bounds.y).toBe(geometry.y)
    expect(first.bounds.height).toBe(geometry.height)
    // Both crops must extend past the code but not span the whole line.
    expect(first.bounds.width).toBeGreaterThan(0)
    expect(second.bounds.width).toBeGreaterThan(first.bounds.width)
    expect(second.bounds.width).toBeLessThan(geometry.width)
  })

  it('skips an already canonical code', () => {
    const decision = planDiagnosisPrefixRetry(
      planningInput(
        'Основное заболевание: I48.2 Персистирующая форма атипичного трепетания предсердий',
      ),
    )

    expect(decision.applicable).toBe(false)
  })

  it('skips a damaged but normalizable code', () => {
    const decision = planDiagnosisPrefixRetry(
      planningInput('Основное заболевание: 148 2 Персистирующая форма трепетания предсердий'),
    )

    expect(decision.applicable).toBe(false)
  })

  it('skips a line without the exact label', () => {
    const decision = planDiagnosisPrefixRetry(
      planningInput('Диагноз: 48 2 Персистирующая форма трепетания предсердий'),
    )

    expect(decision.applicable).toBe(false)
  })

  it('skips a rotated block', () => {
    const decision = planDiagnosisPrefixRetry(planningInput(LINE, { rotated: true }))

    expect(decision.applicable).toBe(false)
  })

  it('skips a line without a second anchor word', () => {
    const decision = planDiagnosisPrefixRetry(
      planningInput('Основное заболевание: 48 2 Персистирующая'),
    )

    expect(decision.applicable).toBe(false)
  })

  it('skips a line that carries another diagnosis code', () => {
    const decision = planDiagnosisPrefixRetry(
      planningInput('Основное заболевание: 48 2 Персистирующая форма I10 предсердий'),
    )

    expect(decision.applicable).toBe(false)
  })

  it('skips when the alignment does not cover the code', () => {
    const decision = planDiagnosisPrefixRetry({
      text: LINE,
      alignment: [],
      timeSteps: LINE.length,
      geometry,
    })

    expect(decision.applicable).toBe(false)
  })
})

describe('prefixLeadingGlyphOffset', () => {
  it('returns the offset of the code glyph, not of the label', () => {
    const text = 'Основное заболевание: I48 2 Персистирующая'

    const offset = prefixLeadingGlyphOffset(text)

    expect(offset).not.toBeNull()
    expect(text[offset ?? -1]).toBe('I')
  })

  it('points past the label for a homoglyph glyph', () => {
    const text = 'Основное заболевание: 148 2 Персистирующая'

    const offset = prefixLeadingGlyphOffset(text)

    expect(text[offset ?? -1]).toBe('1')
  })

  it('returns null without a code prefix', () => {
    expect(prefixLeadingGlyphOffset('Основное заболевание: Персистирующая')).toBeNull()
    expect(prefixLeadingGlyphOffset('Основное заболевание: 48 2 Персистирующая')).toBeNull()
    expect(prefixLeadingGlyphOffset(null)).toBeNull()
  })
})

describe('assessDiagnosisPrefixRetry', () => {
  it('confirms when both crops agree on the code and the anchors', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop(),
        crop({
          variant: 'second-word',
          text: 'Основное заболевание: I48 2 Персистирующая форма',
        }),
      ]),
    )

    expect(assessment).toEqual({ confirmed: true, code: 'I48 2', reason: null })
  })

  it('accepts a homoglyph in one crop when the other carries a literal I', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop({ text: 'Основное заболевание: 148 2 Персистирующая', leadingGlyphConfidence: 0.9 }),
        crop({
          variant: 'second-word',
          text: 'Основное заболевание: I48 2 Персистирующая форма',
        }),
      ]),
    )

    expect(assessment.confirmed).toBe(true)
    expect(assessment.code).toBe('I48 2')
  })

  it('rejects crops that disagree on the subtype digit', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop(),
        crop({ variant: 'second-word', text: 'Основное заболевание: I48 0 Персистирующая форма' }),
      ]),
    )

    expect(assessment.confirmed).toBe(false)
  })

  it('rejects when neither crop exposes a literal I', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop({ text: 'Основное заболевание: 148 2 Персистирующая' }),
        crop({ variant: 'second-word', text: 'Основное заболевание: 148 2 Персистирующая форма' }),
      ]),
    )

    expect(assessment.confirmed).toBe(false)
  })

  it('rejects a leading glyph below the confidence threshold', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop({ leadingGlyphConfidence: 0.5 }),
        crop({ variant: 'second-word', text: 'Основное заболевание: I48 2 Персистирующая форма' }),
      ]),
    )

    expect(assessment.confirmed).toBe(false)
  })

  it('rejects crops whose first anchor words disagree', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop(),
        crop({
          variant: 'second-word',
          text: 'Основное заболевание: I48 2 Пароксизмальная форма',
        }),
      ]),
    )

    expect(assessment.confirmed).toBe(false)
  })

  it('rejects when the longer crop did not expose the second anchor word', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop(),
        crop({ variant: 'second-word', text: 'Основное заболевание: I48 2 Персистирующая' }),
      ]),
    )

    expect(assessment.confirmed).toBe(false)
  })

  it('rejects when a crop was not recognized', () => {
    const assessment = assessDiagnosisPrefixRetry(
      evidence([
        crop({ recognized: false, text: null }),
        crop({ variant: 'second-word', text: 'Основное заболевание: I48 2 Персистирующая форма' }),
      ]),
    )

    expect(assessment.confirmed).toBe(false)
  })
})
