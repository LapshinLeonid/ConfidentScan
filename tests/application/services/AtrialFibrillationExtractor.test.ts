import { describe, expect, it } from 'vitest'

import {
  describeAtrialFibrillationRecoveryCandidate,
  describeAtrialFibrillationExtraction,
  extractAtrialFibrillationType,
  extractAtrialFibrillationTypeFromText,
} from '@/application/services/AtrialFibrillationExtractor.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { DiagnosisPrefixRetryEvidence } from '@/domain/ocr/DiagnosisPrefixRetryPolicy.ts'

/** Build a diagnosis section with the given body text. */
function diagnosis(text: string): DocumentSection {
  return {
    type: 'diagnosis',
    title: 'Заключительный клинический диагноз',
    text,
    bounds: { x: 0, y: 0, width: 300, height: 40 },
  }
}

describe('extractAtrialFibrillationType', () => {
  it('returns the atrial fibrillation wording from the diagnosis section', () => {
    const sections = [diagnosis('I48.0 Пароксизмальная фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.0 Пароксизмальная фибрилляция предсердий',
    )
  })

  it('keeps the modifier that describes the type of the arrhythmia', () => {
    const sections = [diagnosis('Персистирующая форма фибрилляции предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'Персистирующая форма фибрилляции предсердий',
    )
  })

  it('recognizes the historical synonym «мерцательная аритмия»', () => {
    const sections = [diagnosis('Мерцательная аритмия, постоянная форма')]

    expect(extractAtrialFibrillationType(sections)).toBe('Мерцательная аритмия, постоянная форма')
  })

  it('recognizes the abbreviation «ФП» as a standalone word', () => {
    const sections = [diagnosis('ИБС: стенокардия. ФП')]

    expect(extractAtrialFibrillationType(sections)).toBe('ФП')
  })

  it('recognizes the dotted abbreviation «Ф.П.»', () => {
    const sections = [diagnosis('Диагноз: Ф.П.')]

    // The closing period belongs to the abbreviation, so it is kept.
    expect(extractAtrialFibrillationType(sections)).toBe('Ф.П.')
  })

  it('recognizes the spaced dotted abbreviation «Ф. П.»', () => {
    const sections = [diagnosis('Диагноз: Ф. П.')]

    expect(extractAtrialFibrillationType(sections)).toBe('Ф. П.')
  })

  it('treats a dotted abbreviation followed by a sentence as the sentence end', () => {
    // The period after the abbreviation is followed by more text, so it is a
    // genuine sentence boundary and the next sentence is not merged into the
    // extracted wording.
    const sections = [diagnosis('Диагноз: Ф.П. Ранее не лечился.')]

    expect(extractAtrialFibrillationType(sections)).toBe('Ф.П')
  })

  it('keeps the closing period of a dotted abbreviation that follows a sentence', () => {
    const sections = [diagnosis('Поступил планово. Диагноз: Ф.П.')]

    expect(extractAtrialFibrillationType(sections)).toBe('Ф.П.')
  })

  it('recognizes the abbreviation «МА» as a standalone word', () => {
    const sections = [diagnosis('Основной: МА, тахисистолическая форма')]

    expect(extractAtrialFibrillationType(sections)).toBe('МА, тахисистолическая форма')
  })

  it('tolerates OCR homoglyphs in the term', () => {
    // The Latin `c` in «предcердий» is folded onto the Cyrillic `с`.
    const sections = [diagnosis('I48.0 Фибрилляция предcердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.0 Фибрилляция предcердий')
  })

  it('matches regardless of letter case', () => {
    const sections = [diagnosis('ФИБРИЛЛЯЦИЯ ПРЕДСЕРДИЙ')]

    expect(extractAtrialFibrillationType(sections)).toBe('ФИБРИЛЛЯЦИЯ ПРЕДСЕРДИЙ')
  })

  it('recognizes atrial flutter as an atrial arrhythmia', () => {
    const sections = [diagnosis('I48.3 Трепетание предсердий, пароксизмальная форма')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.3 Трепетание предсердий, пароксизмальная форма',
    )
  })

  it('strips a leading diagnostic label from the atrial flutter wording', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: I48.2 Персистирующая форма атипичного трепетания ' +
          'предсердий. Пароксизм неизвестной давности',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма атипичного трепетания предсердий',
    )
  })

  it('strips a «Клинический диагноз:» label from the wording', () => {
    const sections = [diagnosis('Клинический диагноз: фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('strips a «Основное заболевание:» label from the wording', () => {
    const sections = [diagnosis('Основное заболевание: фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('keeps a colon that does not introduce a diagnostic label', () => {
    const sections = [diagnosis('ИБС: ФП')]

    expect(extractAtrialFibrillationType(sections)).toBe('ИБС: ФП')
  })

  it('joins a phrase that the layout wrapped over two lines', () => {
    const sections = [diagnosis('Основной диагноз: фибрилляция\nпредсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('ignores a preceding diagnosis placed on the same line', () => {
    const sections = [diagnosis('I10 Эссенциальная гипертензия, I48.0 Фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.0 Фибрилляция предсердий')
  })

  it('ignores unrelated diagnoses that sit on neighbouring lines', () => {
    const sections = [
      diagnosis('I10 Эссенциальная гипертензия\nI48.0 Фибрилляция предсердий\nE11 Сахарный диабет'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.0 Фибрилляция предсердий')
  })

  it('does not append a trailing diagnosis that starts with a capital letter', () => {
    const sections = [diagnosis('I48.0 Фибрилляция предсердий, ХСН')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.0 Фибрилляция предсердий')
  })

  it('does not append an unrelated lowercase diagnosis as a modifier', () => {
    const sections = [
      diagnosis('Фибрилляция предсердий, пароксизмальная форма, гипертоническая болезнь'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'Фибрилляция предсердий, пароксизмальная форма',
    )
  })

  it('does not append a trailing lowercase diagnosis without a modifier keyword', () => {
    const sections = [diagnosis('Фибрилляция предсердий, гипертоническая болезнь')]

    expect(extractAtrialFibrillationType(sections)).toBe('Фибрилляция предсердий')
  })

  it('does not append a comorbidity that carries a severity marker', () => {
    const sections = [diagnosis('Фибрилляция предсердий, сахарный диабет 2 типа')]

    expect(extractAtrialFibrillationType(sections)).toBe('Фибрилляция предсердий')
  })

  it('does not append a comorbidity that carries a roman-numeral stage', () => {
    const sections = [diagnosis('Фибрилляция предсердий, ХБП III стадии')]

    expect(extractAtrialFibrillationType(sections)).toBe('Фибрилляция предсердий')
  })

  it('keeps a genuine «впервые выявленная» modifier', () => {
    const sections = [diagnosis('Фибрилляция предсердий, впервые выявленная')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'Фибрилляция предсердий, впервые выявленная',
    )
  })

  it('does not append a comorbidity introduced by «впервые выявленная»', () => {
    const sections = [diagnosis('Фибрилляция предсердий, впервые выявленная анемия')]

    expect(extractAtrialFibrillationType(sections)).toBe('Фибрилляция предсердий')
  })

  it('does not append a comorbidity that reuses the generic stem «вариант»', () => {
    const sections = [diagnosis('Фибрилляция предсердий, вариант развития')]

    expect(extractAtrialFibrillationType(sections)).toBe('Фибрилляция предсердий')
  })

  it('collapses redundant whitespace inside the wording', () => {
    const sections = [diagnosis('I48.0   Фибрилляция    предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.0 Фибрилляция предсердий')
  })

  it('trims the trailing sentence period from the wording', () => {
    const sections = [diagnosis('I48.0 Фибрилляция предсердий.')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.0 Фибрилляция предсердий')
  })

  it('returns null when the document has no diagnosis section', () => {
    const sections: readonly DocumentSection[] = [
      {
        type: 'medicalHistory',
        title: 'Анамнез заболевания',
        text: 'Пациент болеет 5 лет.',
        bounds: { x: 0, y: 0, width: 300, height: 40 },
      },
    ]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when there are no sections at all', () => {
    expect(extractAtrialFibrillationType([])).toBeNull()
  })

  it('returns null when the diagnosis does not mention atrial fibrillation', () => {
    const sections = [diagnosis('I10 Эссенциальная гипертензия')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null for an empty diagnosis section', () => {
    const sections = [diagnosis('')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('does not match a fibrillation of another chamber', () => {
    const sections = [diagnosis('I49.0 Фибрилляция желудочков')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('does not match a flutter of another chamber', () => {
    const sections = [diagnosis('I49.0 Трепетание желудочков')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('does not match atrial flutter when it is negated after the term', () => {
    const sections = [diagnosis('Трепетание предсердий не выявлено')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('does not match atrial flutter when it is negated by a leading «без»', () => {
    const sections = [diagnosis('без трепетания предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when only a diagnostic label is present', () => {
    const sections = [diagnosis('Основное заболевание:')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('does not match an abbreviation inside a longer word', () => {
    const sections = [diagnosis('Магния сульфат')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when the finding is negated after the term', () => {
    const sections = [diagnosis('I48.0 Фибрилляция предсердий не выявлена')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when the finding is negated before the term', () => {
    const sections = [diagnosis('Не выявлена фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when a leading negation is several words away', () => {
    const sections = [diagnosis('не выявлено признаков фибрилляции предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null for the mirrored form with a trailing negation', () => {
    const sections = [diagnosis('признаков фибрилляции предсердий не выявлено')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when the finding is reported as absent', () => {
    const sections = [diagnosis('Фибрилляция предсердий отсутствует')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when the term is negated by a leading «без»', () => {
    const sections = [diagnosis('без фибрилляции предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('keeps the wording when a trailing «без» describes a present arrhythmia', () => {
    const sections = [diagnosis('I48.0 Фибрилляция предсердий без тахисистолии')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.0 Фибрилляция предсердий без тахисистолии',
    )
  })

  it('treats «не исключается» as a suspected, present arrhythmia', () => {
    const sections = [diagnosis('не исключается фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('не исключается фибрилляция предсердий')
  })

  it('treats «не исключена» as a suspected, present arrhythmia', () => {
    const sections = [diagnosis('фибрилляция предсердий не исключена')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий не исключена')
  })

  it('returns null when the arrhythmia is explicitly excluded', () => {
    const sections = [diagnosis('фибрилляция предсердий исключена')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when several distinct formulations compete', () => {
    const sections = [
      diagnosis(
        'Основной: I48.0 Пароксизмальная фибрилляция предсердий\n' +
          'Сопутствующий: Мерцательная аритмия, постоянная форма',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when several formulations share a single line', () => {
    const sections = [
      diagnosis('I48.0 Фибрилляция предсердий, пароксизмальная форма, МА, постоянная форма'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when a fibrillation and a flutter compete', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: I48.0 Фибрилляция предсердий\n' +
          'Сопутствующий: I48.3 Трепетание предсердий',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns the wording when the same formulation is repeated', () => {
    const sections = [diagnosis('I48.0 Фибрилляция предсердий\nI48.0 Фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.0 Фибрилляция предсердий')
  })

  it('returns the wording when the same flutter formulation is repeated', () => {
    const sections = [diagnosis('Трепетание предсердий\nТрепетание предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('Трепетание предсердий')
  })
})

describe('extractAtrialFibrillationType ICD-10 code normalization', () => {
  it('restores the letter and the dot of a damaged code without touching the wording', () => {
    const sections = [diagnosis('148 2 Персистирующая форма атипичного трепетания предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма атипичного трепетания предсердий',
    )
  })

  it('keeps an already canonical code unchanged', () => {
    const sections = [diagnosis('I48.2 Персистирующая форма фибрилляции предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма фибрилляции предсердий',
    )
  })

  it('inserts the dot when the code block is separated by a space', () => {
    const sections = [diagnosis('I48 2 Персистирующая форма фибрилляции предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма фибрилляции предсердий',
    )
  })

  it('folds a lowercase «l» that stands for the leading «I»', () => {
    const sections = [diagnosis('l48.2 Фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.2 Фибрилляция предсердий')
  })

  it('folds a vertical bar that stands for the leading «I»', () => {
    const sections = [diagnosis('|48.2 Фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.2 Фибрилляция предсердий')
  })

  it('folds a digit homoglyph inside the code', () => {
    const sections = [diagnosis('I4В.2 Фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.2 Фибрилляция предсердий')
  })

  it('leaves a wording without a leading code unchanged', () => {
    const sections = [diagnosis('Фибрилляция предсердий, пароксизмальная форма')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'Фибрилляция предсердий, пароксизмальная форма',
    )
  })

  it('does not invent a code when the sub-digit is missing', () => {
    const sections = [diagnosis('148 Персистирующая форма фибрилляции предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe(
      '148 Персистирующая форма фибрилляции предсердий',
    )
  })

  it('does not swallow a following number into the code', () => {
    const sections = [diagnosis('I48.23 Фибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.23 Фибрилляция предсердий')
  })

  it('normalizes the code when a diagnostic label precedes it', () => {
    const sections = [
      diagnosis('Основное заболевание: 148 2 Персистирующая форма фибрилляции предсердий'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма фибрилляции предсердий',
    )
  })
})

describe('extractAtrialFibrillationType multiline diagnosis', () => {
  it('keeps the code and the form when the wording wraps before the disease name', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: I48.2 Персистирующая форма\nатипичного трепетания предсердий.',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма атипичного трепетания предсердий',
    )
  })

  it('joins a wording that wraps twice inside the disease name', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: I48.2 Персистирующая форма\nатипичного трепетания\nпредсердий.',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма атипичного трепетания предсердий',
    )
  })

  it('keeps the damaged code and the form when the wording wraps', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: 148 2 Персистирующая форма\nатипичного трепетания предсердий.',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма атипичного трепетания предсердий',
    )
  })

  it('does not merge an independent comorbidity placed on a following line', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: I48.2 Персистирующая форма\n' +
          'атипичного трепетания предсердий.\n' +
          'Сопутствующее заболевание: сахарный диабет 2 типа.',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая форма атипичного трепетания предсердий',
    )
  })

  it('does not reconstruct a code that is missing its leading character', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: 48 2 Персистирующая форма\nатипичного трепетания предсердий.',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      '48 2 Персистирующая форма атипичного трепетания предсердий',
    )
  })

  it('returns null when a multiline wording is negated after the term', () => {
    const sections = [diagnosis('Основное заболевание: I48.0 Фибрилляция\nпредсердий не выявлена')]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('returns null when a multiline wording competes with a second formulation', () => {
    const sections = [
      diagnosis(
        'Основной: I48.0 Пароксизмальная форма\nфибрилляции предсердий\n' +
          'Сопутствующий: Мерцательная аритмия, постоянная форма',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('does not merge a lowercase independent diagnosis that follows a complete wording', () => {
    const sections = [diagnosis('I48.2 Фибрилляция предсердий\nгипертоническая болезнь')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.2 Фибрилляция предсердий')
  })

  it('does not merge a lowercase independent diagnosis that carries a severity marker', () => {
    const sections = [diagnosis('I48.2 Фибрилляция предсердий\nсахарный диабет 2 типа')]

    expect(extractAtrialFibrillationType(sections)).toBe('I48.2 Фибрилляция предсердий')
  })

  it('returns null when two formulations are separated only by a line break', () => {
    const sections = [
      diagnosis('I48.0 Фибрилляция предсердий\nмерцательная аритмия, постоянная форма'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBeNull()
  })

  it('joins a capitalized continuation that follows an unfinished form', () => {
    const sections = [
      diagnosis(
        'Основное заболевание: I48.2 Персистирующая\nФорма атипичного трепетания предсердий',
      ),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe(
      'I48.2 Персистирующая Форма атипичного трепетания предсердий',
    )
  })

  it('does not prepend a lowercase standalone diagnosis from the previous line', () => {
    const sections = [diagnosis('I10 Эссенциальная гипертензия\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend a single-word standalone diagnosis from the previous line', () => {
    const sections = [diagnosis('Анемия\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend a staged standalone diagnosis from the previous line', () => {
    const sections = [diagnosis('ХБП III стадии\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend a labelled standalone diagnosis from the previous line', () => {
    const sections = [
      diagnosis('Основное заболевание: I10 Эссенциальная гипертензия\nфибрилляция предсердий'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend an unrelated diagnosis that ends with a modifier', () => {
    const sections = [
      diagnosis('Основное заболевание: Гепатит C, хроническая форма\nфибрилляция предсердий'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend an unrelated diagnosis that ends with a modifier and a severity marker', () => {
    const sections = [
      diagnosis('Сахарный диабет 2 типа, диабетическая форма\nфибрилляция предсердий'),
    ]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend an unrelated diagnosis that ends with a modifier stem', () => {
    const sections = [diagnosis('Анемия выявленная впервые\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend an unrelated diagnosis that ends with a trailing code', () => {
    const sections = [diagnosis('Эссенциальная гипертензия I10\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend an unrelated diagnosis that ends with the atrial completion', () => {
    const sections = [diagnosis('Гипертрофия левого предсердия\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend an atrial dilatation that ends with the completion word', () => {
    const sections = [diagnosis('Дилатация предсердий\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend a sinus arrhythmia that ends with the completion word', () => {
    const sections = [diagnosis('Синусовая аритмия\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend a ventricular fibrillation', () => {
    const sections = [diagnosis('Фибрилляция желудочков\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })

  it('does not prepend a ventricular flutter', () => {
    const sections = [diagnosis('Трепетание желудочков\nфибрилляция предсердий')]

    expect(extractAtrialFibrillationType(sections)).toBe('фибрилляция предсердий')
  })
})

describe('extractAtrialFibrillationTypeFromText', () => {
  it('extracts the wording from raw diagnosis text', () => {
    expect(extractAtrialFibrillationTypeFromText('Фибрилляция предсердий, пароксизмальная')).toBe(
      'Фибрилляция предсердий, пароксизмальная',
    )
  })

  it('returns null for empty text', () => {
    expect(extractAtrialFibrillationTypeFromText('')).toBeNull()
  })

  it('returns null for whitespace-only text', () => {
    expect(extractAtrialFibrillationTypeFromText('   \n  ')).toBeNull()
  })
})

describe('describeAtrialFibrillationExtraction', () => {
  it('distinguishes missing section, no term, negation, ambiguity and extraction', () => {
    expect(describeAtrialFibrillationExtraction([]).outcome).toBe('missing-section')
    expect(
      describeAtrialFibrillationExtraction([diagnosis('Гипертоническая болезнь')]).outcome,
    ).toBe('no-term')
    expect(
      describeAtrialFibrillationExtraction([diagnosis('Фибрилляция предсердий не выявлена')])
        .outcome,
    ).toBe('negated')
    const ambiguous = describeAtrialFibrillationExtraction([
      diagnosis('Пароксизмальная фибрилляция предсердий. Постоянная форма фибрилляции предсердий.'),
    ])
    expect(ambiguous.outcome).toBe('ambiguous')
    expect(ambiguous.value).toBeNull()
    expect(
      describeAtrialFibrillationExtraction([diagnosis('Фибрилляция предсердий')]).outcome,
    ).toBe('extracted')
  })

  it('reports the value and the diagnosis source text', () => {
    const sections = [diagnosis('I48.0 Пароксизмальная фибрилляция предсердий')]

    const detail = describeAtrialFibrillationExtraction(sections)

    expect(detail.value).toBe('I48.0 Пароксизмальная фибрилляция предсердий')
    expect(detail.sourceText).toBe('I48.0 Пароксизмальная фибрилляция предсердий')
    expect(detail.missingReason).toBeNull()
  })

  it('explains a missing diagnosis section', () => {
    const detail = describeAtrialFibrillationExtraction([])

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
  })

  it('explains a diagnosis without an unambiguous mention', () => {
    const detail = describeAtrialFibrillationExtraction([diagnosis('Гипертоническая болезнь')])

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
  })

  it('records the merged text, candidates and chosen candidate of a value', () => {
    const sections = [diagnosis('I48.0 Пароксизмальная фибрилляция предсердий')]

    const detail = describeAtrialFibrillationExtraction(sections)

    expect(detail.mergedText).toBe('I48.0 Пароксизмальная фибрилляция предсердий')
    expect(detail.candidates).toEqual(['I48.0 Пароксизмальная фибрилляция предсердий'])
    expect(detail.selectedCandidate).toBe('I48.0 Пароксизмальная фибрилляция предсердий')
  })

  it('records the chosen candidate before the ICD-10 code is normalized', () => {
    // The leading code is damaged, so the chosen candidate carries the raw
    // recognition while the value carries the canonical code.
    const detail = describeAtrialFibrillationExtraction([
      diagnosis('148 2 Пароксизмальная фибрилляция предсердий'),
    ])

    expect(detail.selectedCandidate).toBe('148 2 Пароксизмальная фибрилляция предсердий')
    expect(detail.value).toBe('I48.2 Пароксизмальная фибрилляция предсердий')
  })

  it('keeps the chosen candidate empty when no value could be produced', () => {
    const detail = describeAtrialFibrillationExtraction([diagnosis('Гипертоническая болезнь')])

    expect(detail.mergedText).toBe('Гипертоническая болезнь')
    expect(detail.candidates).toEqual([])
    expect(detail.selectedCandidate).toBeNull()
  })
})

/** Build a diagnosis section covering the same rectangle as the layout lines. */
function prefixDiagnosis(text: string): DocumentSection {
  return {
    type: 'diagnosis',
    title: 'Заключительный клинический диагноз',
    text,
    bounds: { x: 0, y: 0, width: 300, height: 40 },
  }
}

/** Build prefix-retry evidence from two recognized crop texts. */
function retryEvidence(
  firstText: string | null,
  secondText: string | null,
  firstConfidence: number | null = 0.9,
  secondConfidence: number | null = 0.9,
): DiagnosisPrefixRetryEvidence {
  const crop = (
    variant: 'first-word' | 'second-word',
    text: string | null,
    confidence: number | null,
    width: number,
  ) => ({
    variant,
    bounds: { x: 0, y: 0, width, height: 20 },
    inputWidth: width * 2,
    inputHeight: 48,
    text,
    leadingGlyphConfidence: confidence,
    recognized: text !== null,
    reason: text === null ? 'not recognized' : null,
  })

  return {
    status: 'confirmed',
    reason: null,
    firstAnchorWord: 'Персистирующая',
    secondAnchorWord: 'форма',
    confirmedCode: 'I48 1',
    crops: [
      crop('first-word', firstText, firstConfidence, 100),
      crop('second-word', secondText, secondConfidence, 120),
    ],
  }
}

/** Build a single-block layout line carrying the given text and evidence. */
function evidenceLine(
  text: string,
  evidence: DiagnosisPrefixRetryEvidence,
  bounds = { x: 0, y: 0, width: 300, height: 20 },
): TextLine {
  return {
    text,
    bounds,
    order: 0,
    blocks: [{ id: 'block-0', text, bounds, prefixRetry: evidence }],
  }
}

const PREFIX_BODY =
  'Основное заболевание: 48 1 Персистирующая форма атипичного трепетания предсердий'
const PREFIX_LINE =
  'Основное заболевание: 48 1 Персистирующая форма атипичного трепетания предсердий'
const CONFIRM_FIRST = 'Основное заболевание: I48 1 Персистирующая'
const CONFIRM_SECOND = 'Основное заболевание: I48 1 Персистирующая форма'

describe('describeAtrialFibrillationExtraction typed evidence and warnings', () => {
  it('keeps an accepted wording and warns when the ICD prefix is not restored', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [
        {
          text: PREFIX_LINE,
          bounds: { x: 0, y: 0, width: 300, height: 20 },
          order: 0,
          blocks: [
            { id: 'block-0', text: PREFIX_LINE, bounds: { x: 0, y: 0, width: 300, height: 20 } },
          ],
        },
      ],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
    expect(detail.warnings).toEqual([
      {
        code: 'icd-prefix-not-restored',
        message: 'Ведущий код МКБ-10 распознан не полностью и не восстановлен',
      },
    ])
    expect(detail.evidence).toEqual([
      {
        section: 'diagnosis',
        lineOrders: [],
        blockIds: [],
        geometry: {
          basis: 'source-scale-canonical-px',
          bounds: { x: 0, y: 0, width: 300, height: 40 },
        },
        precision: 'approximate',
      },
    ])
  })

  it('records the restored prefix line as exact evidence without a warning', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [evidenceLine(PREFIX_LINE, retryEvidence(CONFIRM_FIRST, CONFIRM_SECOND))],
    )

    expect(detail.warnings).toEqual([])
    expect(detail.evidence).toEqual([
      {
        section: 'diagnosis',
        lineOrders: [],
        blockIds: [],
        geometry: {
          basis: 'source-scale-canonical-px',
          bounds: { x: 0, y: 0, width: 300, height: 40 },
        },
        precision: 'approximate',
      },
      {
        section: 'diagnosis',
        lineOrders: [0],
        blockIds: ['block-0'],
        geometry: {
          basis: 'source-scale-canonical-px',
          bounds: { x: 0, y: 0, width: 300, height: 20 },
        },
        precision: 'exact',
      },
    ])
  })

  it('records no evidence for a missing diagnosis section', () => {
    const detail = describeAtrialFibrillationExtraction([])

    expect(detail.outcome).toBe('missing-section')
    expect(detail.evidence).toEqual([])
    expect(detail.warnings).toEqual([])
  })

  it('records the section as evidence for a negated mention', () => {
    const detail = describeAtrialFibrillationExtraction([
      diagnosis('Фибрилляция предсердий не выявлена'),
    ])

    expect(detail.outcome).toBe('negated')
    expect(detail.value).toBeNull()
    expect(detail.evidence).toHaveLength(1)
    expect(detail.evidence[0]?.section).toBe('diagnosis')
  })
})

describe('describeAtrialFibrillationExtraction prefix restoration', () => {
  it('restores the code from two agreeing crops and keeps the diagnosis letters', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [evidenceLine(PREFIX_LINE, retryEvidence(CONFIRM_FIRST, CONFIRM_SECOND))],
    )

    expect(detail.value).toBe('I48.1 Персистирующая форма атипичного трепетания предсердий')
    expect(detail.selectedCandidate).toBe(
      '48 1 Персистирующая форма атипичного трепетания предсердий',
    )
    expect(detail.codeRestoration).toMatchObject({
      detected: true,
      normalized: true,
      origin: 'ocr-prefix-retry',
    })
    expect(detail.codeRestoration?.evidence?.confirmedCode).toBe('I48 1')
  })

  it('restores a different subtype without hardcoding 2', () => {
    const body = 'Основное заболевание: 48 0 Персистирующая форма атипичного трепетания предсердий'
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(body)],
      [
        evidenceLine(body, {
          ...retryEvidence(
            'Основное заболевание: I48 0 Персистирующая',
            'Основное заболевание: I48 0 Персистирующая форма',
          ),
          confirmedCode: 'I48 0',
        }),
      ],
    )

    expect(detail.value).toBe('I48.0 Персистирующая форма атипичного трепетания предсердий')
  })

  it('keeps the raw code when there is no retry evidence', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [
        {
          text: PREFIX_LINE,
          bounds: { x: 0, y: 0, width: 300, height: 20 },
          order: 0,
          blocks: [
            { id: 'block-0', text: PREFIX_LINE, bounds: { x: 0, y: 0, width: 300, height: 20 } },
          ],
        },
      ],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
    expect(detail.codeRestoration).toMatchObject({ detected: true, normalized: false })
  })

  it('keeps the raw code when the evidence confirms a different subtype', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [
        evidenceLine(
          PREFIX_LINE,
          retryEvidence(
            'Основное заболевание: I48 2 Персистирующая',
            'Основное заболевание: I48 2 Персистирующая форма',
          ),
        ),
      ],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
  })

  it('keeps the raw code when the crops conflict on the subtype', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [
        evidenceLine(
          PREFIX_LINE,
          retryEvidence(CONFIRM_FIRST, 'Основное заболевание: I48 0 Персистирующая форма'),
        ),
      ],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
  })

  it('keeps the raw code when neither crop exposes a literal I', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [
        evidenceLine(
          PREFIX_LINE,
          retryEvidence(
            'Основное заболевание: 148 1 Персистирующая',
            'Основное заболевание: 148 1 Персистирующая форма',
          ),
        ),
      ],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
  })

  it('keeps the raw code when a leading-glyph confidence is below the threshold', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [evidenceLine(PREFIX_LINE, retryEvidence(CONFIRM_FIRST, CONFIRM_SECOND, 0.5, 0.9))],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
  })

  it('keeps the raw code when a leading-glyph confidence is missing', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [evidenceLine(PREFIX_LINE, retryEvidence(CONFIRM_FIRST, CONFIRM_SECOND, null, 0.9))],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
  })

  it('keeps the raw code when the anchor words disagree', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [
        evidenceLine(
          PREFIX_LINE,
          retryEvidence(CONFIRM_FIRST, 'Основное заболевание: I48 1 Пароксизмальная форма'),
        ),
      ],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
  })

  it('keeps the raw code when the evidence belongs to another section', () => {
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(PREFIX_BODY)],
      [
        evidenceLine(PREFIX_LINE, retryEvidence(CONFIRM_FIRST, CONFIRM_SECOND), {
          x: 0,
          y: 500,
          width: 300,
          height: 20,
        }),
      ],
    )

    expect(detail.value).toBe('48 1 Персистирующая форма атипичного трепетания предсердий')
  })

  it('does not restore when two formulations compete', () => {
    const body =
      'Основное заболевание: 48 1 Персистирующая форма трепетания предсердий; ' +
      '48 1 Постоянная форма трепетания предсердий'
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(body)],
      [evidenceLine(body, retryEvidence(CONFIRM_FIRST, CONFIRM_SECOND))],
    )

    expect(detail.value).toBeNull()
  })

  it('does not restore a negated mention', () => {
    const body = 'Основное заболевание: 48 1 трепетание предсердий не выявлено'
    const detail = describeAtrialFibrillationExtraction(
      [prefixDiagnosis(body)],
      [evidenceLine(body, retryEvidence(CONFIRM_FIRST, CONFIRM_SECOND))],
    )

    expect(detail.value).toBeNull()
  })
})

describe('describeAtrialFibrillationRecoveryCandidate', () => {
  it('reports not-applicable when the document has no diagnosis section', () => {
    const sections: readonly DocumentSection[] = [
      {
        type: 'medicalHistory',
        title: 'Анамнез заболевания',
        text: 'Пациент болеет 5 лет.',
        bounds: { x: 0, y: 0, width: 300, height: 40 },
      },
    ]

    const result = describeAtrialFibrillationRecoveryCandidate(sections)

    expect(result.status).toBe('not-applicable')
    expect(result.reason).toBe('missing-diagnosis-section')
    expect(result.strictOutcome).toBe('missing-section')
    expect(result.candidate).toBeNull()
    expect(result.matches).toEqual([])
    expect(result.codeEvidence).toBeNull()
  })

  it('reports not-applicable for an empty diagnosis section', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis('')])

    expect(result.status).toBe('not-applicable')
    expect(result.reason).toBe('empty-diagnosis-section')
    expect(result.strictOutcome).toBe('no-term')
    expect(result.candidate).toBeNull()
  })

  it('reports not-applicable for a diagnosis section without a title', () => {
    const sections: readonly DocumentSection[] = [
      {
        type: 'diagnosis',
        title: null,
        text: 'Фибриляция предсрдий',
        bounds: { x: 0, y: 0, width: 300, height: 40 },
      },
    ]

    const result = describeAtrialFibrillationRecoveryCandidate(sections)

    expect(result.status).toBe('not-applicable')
    expect(result.reason).toBe('untitled-diagnosis-section')
    expect(result.candidate).toBeNull()
  })

  it('reports not-applicable when several diagnosis sections compete', () => {
    const sections = [diagnosis('I48.0 Фибрилляция предсердий'), diagnosis('I10 Гипертензия')]

    const result = describeAtrialFibrillationRecoveryCandidate(sections)

    expect(result.status).toBe('not-applicable')
    expect(result.reason).toBe('multiple-diagnosis-sections')
    expect(result.candidate).toBeNull()
  })

  it('defers to a strict positive result and never runs the fuzzy probe', () => {
    const sections = [diagnosis('I48.0 Фибрилляция предсердий')]

    const result = describeAtrialFibrillationRecoveryCandidate(sections)

    expect(result.status).toBe('not-applicable')
    expect(result.reason).toBe('strict-outcome-not-no-term')
    expect(result.strictOutcome).toBe('extracted')
    expect(result.candidate).toBeNull()
    expect(result.matches).toEqual([])
  })

  it('defers to a strict negated result', () => {
    const sections = [diagnosis('Фибрилляция предсердий не выявлена')]

    const result = describeAtrialFibrillationRecoveryCandidate(sections)

    expect(result.status).toBe('not-applicable')
    expect(result.strictOutcome).toBe('negated')
    expect(result.candidate).toBeNull()
  })

  it('returns no-candidate when the section does not mention the arrhythmia', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('I10 Эссенциальная гипертензия'),
    ])

    expect(result.status).toBe('no-candidate')
    expect(result.reason).toBe('no-fuzzy-pair')
    expect(result.strictOutcome).toBe('no-term')
    expect(result.candidate).toBeNull()
    expect(result.matches).toEqual([])
  })

  it('returns no-candidate when only one damaged word of the pair is present', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis('Фибриляция')])

    expect(result.status).toBe('no-candidate')
    expect(result.candidate).toBeNull()
  })

  it('does not join two damaged words that sit in different clauses', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis('Фибриляция, предсрдий')])

    expect(result.status).toBe('no-candidate')
    expect(result.matches).toEqual([])
  })

  it('rejects a word whose distance exceeds its own budget', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('Фиброскопия предсердий'),
    ])

    expect(result.status).toBe('no-candidate')
    expect(result.candidate).toBeNull()
  })

  it('rejects a pair whose combined distance exceeds the total budget', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis('аабрилляц ааедсерд')])

    expect(result.status).toBe('no-candidate')
    expect(result.matches).toEqual([])
  })

  it('does not fuzzy-match an abbreviation', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis('ФПП')])

    expect(result.status).toBe('no-candidate')
    expect(result.candidate).toBeNull()
  })

  it('does not match a damaged fibrillation of another chamber', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis('Фибриляция желудочков')])

    expect(result.status).toBe('no-candidate')
    expect(result.candidate).toBeNull()
  })

  it('returns a candidate-only fragment for a single damaged pair without touching the text', () => {
    const text = 'Фибриляция предсрдий'
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis(text)])

    expect(result.status).toBe('candidate-only')
    expect(result.reason).toBe('candidate-formed')
    expect(result.strictOutcome).toBe('no-term')
    expect(result.candidate).toBe(text)
    expect(result.matches).toEqual([
      {
        tokens: ['фибриляция', 'предсрдий'],
        stems: ['фибрилляц', 'предсерд'],
        distances: [1, 1],
        clauseIndex: 0,
      },
    ])
  })

  it('recovers a damaged synonym term without rewriting it', () => {
    const text = 'Трипетание предсердий'
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis(text)])

    expect(result.status).toBe('candidate-only')
    expect(result.candidate).toBe(text)
    expect(result.matches[0]?.stems).toEqual(['трепетан', 'предсерд'])
  })

  it('keeps a trailing modifier clause in the candidate fragment', () => {
    const text = 'I48.0 Фибриляция предсердий, пароксизмальная форма'
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis(text)])

    expect(result.status).toBe('candidate-only')
    expect(result.candidate).toBe(text)
  })

  it('blocks a negated damaged mention', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('Фибриляция предсердий не выявлена'),
    ])

    expect(result.status).toBe('blocked')
    expect(result.reason).toBe('negated')
    expect(result.candidate).toBeNull()
    expect(result.matches).toHaveLength(1)
  })

  it('blocks a damaged mention introduced by a suspicion', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('подозрение на фибриляцию предсердий'),
    ])

    expect(result.status).toBe('blocked')
    expect(result.reason).toBe('uncertain')
    expect(result.candidate).toBeNull()
  })

  it('blocks a damaged mention qualified by «возможно»', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('возможно фибриляция предсердий'),
    ])

    expect(result.status).toBe('blocked')
    expect(result.reason).toBe('uncertain')
    expect(result.candidate).toBeNull()
  })

  it('blocks a damaged mention qualified by «не исключается»', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('не исключается фибриляция предсердий'),
    ])

    expect(result.status).toBe('blocked')
    expect(result.reason).toBe('uncertain')
    expect(result.candidate).toBeNull()
  })

  it('blocks a damaged mention written as a question', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('Фибриляция предсердий?'),
    ])

    expect(result.status).toBe('blocked')
    expect(result.reason).toBe('uncertain')
    expect(result.candidate).toBeNull()
  })

  it('reports ambiguous when two damaged formulations compete', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('Фибриляция предсердий\nТрепетние предсердий'),
    ])

    expect(result.status).toBe('ambiguous')
    expect(result.reason).toBe('competing-spans')
    expect(result.candidate).toBeNull()
    expect(result.matches).toHaveLength(2)
  })

  it('reports an observed I48 code without altering the fragment', () => {
    const text = 'I48.0 Фибриляция предсрдий'
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis(text)])

    expect(result.status).toBe('candidate-only')
    expect(result.codeEvidence).toBe('observed-i48')
    expect(result.candidate).toBe(text)
  })

  it('reports a normalizable I48 code as a text feature only', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('148 2 Фибриляция предсрдий'),
    ])

    expect(result.status).toBe('candidate-only')
    expect(result.codeEvidence).toBe('normalizable-i48')
    expect(result.candidate).toBe('148 2 Фибриляция предсрдий')
  })

  it('reports a complete foreign code as a contradiction', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('I10.2 Фибриляция предсрдий'),
    ])

    expect(result.status).toBe('candidate-only')
    expect(result.codeEvidence).toBe('other-complete-code')
  })

  it('reports an incomplete code as unresolved', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([
      diagnosis('48 2 Фибриляция предсрдий'),
    ])

    expect(result.status).toBe('candidate-only')
    expect(result.codeEvidence).toBe('unresolved')
  })

  it('reports no code evidence when the fragment carries no code', () => {
    const result = describeAtrialFibrillationRecoveryCandidate([diagnosis('Фибриляция предсрдий')])

    expect(result.status).toBe('candidate-only')
    expect(result.codeEvidence).toBeNull()
  })

  it('does not change the production value when it produces a candidate', () => {
    const sections = [diagnosis('Фибриляция предсрдий')]

    const result = describeAtrialFibrillationRecoveryCandidate(sections)

    expect(result.status).toBe('candidate-only')
    expect(result.candidate).not.toBeNull()
    expect(extractAtrialFibrillationType(sections)).toBeNull()
    expect(extractAtrialFibrillationTypeFromText(sections[0]?.text ?? '')).toBeNull()
  })
})
