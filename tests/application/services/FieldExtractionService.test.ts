import { describe, expect, it } from 'vitest'

import {
  describeFullNameExtraction,
  describeMedicalHistoryExtraction,
  describeTargetFields,
  extractFullName,
  extractMedicalHistory,
  extractPatientFullName,
  extractTargetFields,
} from '@/application/services/FieldExtractionService.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import { toExtractionValues } from '@/domain/extraction/index.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

/** Build a section with the given type and body text. */
function section(type: DocumentSection['type'], text: string): DocumentSection {
  return { type, title: null, text, bounds: { x: 0, y: 0, width: 100, height: 20 } }
}

/** Build a "Сведения о пациенте" section with the given body text. */
function patientSection(text: string): DocumentSection {
  return section('patientInfo', text)
}

/** Build a layout line with the given text and reading-order position. */
function line(text: string, order: number): TextLine {
  return { text, bounds: { x: 0, y: order * 20, width: 300, height: 12 }, order, blocks: [] }
}

/** Build a text block with the given text and confidence. */
function block(id: string, text: string, confidence: number): TextBlock {
  return { id, text, confidence, bounds: { x: 0, y: 0, width: 100, height: 12 } }
}

/** Build a layout line from recognized blocks with a shared bounding box. */
function blockLine(text: string, blocks: readonly TextBlock[], order: number): TextLine {
  return { text, bounds: { x: 0, y: order * 20, width: 300, height: 12 }, order, blocks }
}

describe('extractFullName', () => {
  it('extracts a full name written on the same line as the signature', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванов Иван Иванович'),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('extracts a full name written on the next line', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии)\nИванов Иван Иванович'),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('joins a full name split over several lines', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии)\nИванов Иван\nИванович'),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('extracts a name without a patronymic', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванов Иван'),
    )

    expect(result).toBe('Иванов Иван')
  })

  it('recognizes the short signature «ФИО»', () => {
    const result = extractFullName(patientSection('ФИО: Петров Пётр Петрович'))

    expect(result).toBe('Петров Пётр Петрович')
  })

  it('recognizes the initials signature «Ф.И.О.»', () => {
    const result = extractFullName(patientSection('Ф.И.О.: Петров Пётр Петрович'))

    expect(result).toBe('Петров Пётр Петрович')
  })

  it('recognizes the spaced initials signature «Ф. И. О.»', () => {
    const result = extractFullName(patientSection('Ф. И. О.: Петров Пётр Петрович'))

    expect(result).toBe('Петров Пётр Петрович')
  })

  it('recognizes the signature without commas «Фамилия имя отчество»', () => {
    const result = extractFullName(patientSection('Фамилия имя отчество: Петров Пётр Петрович'))

    expect(result).toBe('Петров Пётр Петрович')
  })

  it('recognizes a signature wrapped over two lines', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество\n(при наличии): Иванов Иван Иванович'),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('tolerates small OCR distortions in the signature', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при налиции): Иванов Иван Иванович'),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('matches a distorted label signature with the relaxed threshold', () => {
    const distorted = patientSection('Фамиля имя отчес: Иванов Иван Иванович')

    expect(extractFullName(distorted)).toBe('Иванов Иван Иванович')
    expect(extractFullName(distorted, { headingMatchRelaxation: 0 })).toBeNull()
  })

  it('stops before the next field written on a following line', () => {
    const result = extractFullName(
      patientSection(
        'Фамилия, имя, отчество (при наличии): Иванов Иван Иванович\nДата рождения: 01.01.1980',
      ),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('stops before the next field written on the same line', () => {
    const result = extractFullName(
      patientSection(
        'Фамилия, имя, отчество (при наличии) Иванов Иван Иванович Дата рождения 01.01.1980',
      ),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('returns only the name value rather than the whole patient-info text', () => {
    const result = extractFullName(
      patientSection(
        [
          'Фамилия, имя, отчество (при наличии): Иванов Иван Иванович',
          'Дата рождения: 01.01.1980         Пол: мужской',
          'Регистрация по месту жительства: Москва г.',
          'Количество дней нахождения в медицинской организации: 3 д',
        ].join('\n'),
      ),
    )

    expect(result).toBe('Иванов Иван Иванович')
    expect(result).not.toContain('Дата рождения')
    expect(result).not.toContain('Количество')
  })

  it('stops before an unknown field that sits between the value and the next known field', () => {
    const result = extractFullName(
      patientSection(
        [
          'ФИО: Иванов Иван Иванович',
          'Пол: мужской',
          'СНИЛС: 123-456-789 00',
          'Дата рождения: 01.01.1980',
        ].join('\n'),
      ),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('stops before an unknown label even without a known caption after it', () => {
    const result = extractFullName(
      patientSection(
        ['Фамилия, имя, отчество (при наличии): Иванов Иван Иванович', 'Адрес: г. Москва'].join(
          '\n',
        ),
      ),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('removes technical symbols and collapses extra whitespace', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии) |  Иванов__Иван   Иванович  ||'),
    )

    expect(result).toBe('Иванов Иван Иванович')
  })

  it('keeps a hyphenated surname', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванов-Петров Иван Иванович'),
    )

    expect(result).toBe('Иванов-Петров Иван Иванович')
  })

  it('drops a stray lowercase Latin character after a full Cyrillic name', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна Петровна i'),
    )

    expect(result).toBe('Иванова Анна Петровна')
  })

  it('drops a stray uppercase Latin character after a full Cyrillic name', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна Петровна I'),
    )

    expect(result).toBe('Иванова Анна Петровна')
  })

  it.each([
    ['Иванова Анна Петровна i', 'Иванова Анна Петровна'],
    ['Иванова Анна Петровна I', 'Иванова Анна Петровна'],
    ['Иванова Анна Петровна', 'Иванова Анна Петровна'],
    ['Иванова А. П.', 'Иванова А. П'],
    ['Иванова Анна', 'Иванова Анна'],
    ['Иванова', 'Иванова'],
    ['Иванова-Петрова Анна Сергеевна', 'Иванова-Петрова Анна Сергеевна'],
    ['Иванова Анна-Мария Сергеевна', 'Иванова Анна-Мария Сергеевна'],
  ])('keeps the correct part of %s as %s', (input, expected) => {
    const result = extractFullName(patientSection(`Фамилия, имя, отчество (при наличии): ${input}`))

    expect(result).toBe(expected)
  })

  it('does not clean a foreign name written in Latin', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): John Smith'),
    )

    expect(result).toBe('John Smith')
  })

  it('does not clean a multi-letter Latin token after a full Cyrillic name', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна Петровна Smith'),
    )

    expect(result).toBe('Иванова Анна Петровна Smith')
  })

  it('keeps a stray Latin character when fewer than three full components are recognized', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна i'),
    )

    expect(result).toBe('Иванова Анна i')
  })

  it('returns only the recognized part of a partially readable name', () => {
    const result = extractFullName(
      patientSection('Фамилия, имя, отчество (при наличии): Иванов Иван'),
    )

    expect(result).toBe('Иванов Иван')
  })

  it('returns null when the section is undefined', () => {
    expect(extractFullName(undefined)).toBeNull()
  })

  it('returns null when the section is null', () => {
    expect(extractFullName(null)).toBeNull()
  })

  it('returns null when the section body is empty', () => {
    expect(extractFullName(patientSection(''))).toBeNull()
  })

  it('returns null when the signature is missing', () => {
    expect(extractFullName(patientSection('Иванов Иван Иванович'))).toBeNull()
  })

  it('returns null when the signature has no value', () => {
    expect(extractFullName(patientSection('Фамилия, имя, отчество (при наличии)'))).toBeNull()
  })

  it('returns null when the value consists only of technical symbols', () => {
    expect(
      extractFullName(patientSection('Фамилия, имя, отчество (при наличии) ||| 123')),
    ).toBeNull()
  })

  it('returns null when the value is only single-letter OCR noise', () => {
    expect(
      extractFullName(patientSection('Фамилия, имя, отчество (при наличии): п I В')),
    ).toBeNull()
  })

  it('explains that single-letter noise was rejected as a full name', () => {
    const detail = describeFullNameExtraction(
      patientSection('Фамилия, имя, отчество (при наличии): п I В'),
    )

    expect(detail.value).toBeNull()
    expect(detail.missingReason).toBe('После подписи не распознано значение, похожее на ФИО')
  })

  it('rejects a value that is only the caption leaking into the field', () => {
    expect(
      extractFullName(patientSection('Фамилия, имя, отчество (при наличии): при наличии')),
    ).toBeNull()
  })

  it('keeps a name written with initials even though initials are single letters', () => {
    expect(
      extractFullName(patientSection('Фамилия, имя, отчество (при наличии): Иванов И. И.')),
    ).toBe('Иванов И. И')
  })

  it('keeps a single-token name recognized on its own', () => {
    expect(extractFullName(patientSection('Фамилия, имя, отчество (при наличии): Иванов'))).toBe(
      'Иванов',
    )
  })

  it('does not reject a name that shares a word with an unrelated caption', () => {
    expect(
      extractFullName(patientSection('Фамилия, имя, отчество (при наличии): Год Иван Петрович')),
    ).toBe('Год Иван Петрович')
  })

  it('returns null when the value is cut off by the next field', () => {
    expect(
      extractFullName(
        patientSection('Фамилия, имя, отчество (при наличии)\nДата рождения: 01.01.1980'),
      ),
    ).toBeNull()
  })
})

describe('extractPatientFullName', () => {
  it('locates the patient section and extracts the full name', () => {
    const sections = [
      section('medicalHistory', 'Анамнез заболевания: болеет 5 лет.'),
      patientSection('Фамилия, имя, отчество (при наличии): Иванов Иван Иванович'),
    ]

    expect(extractPatientFullName(sections)).toBe('Иванов Иван Иванович')
  })

  it('returns null when there is no patient section', () => {
    const sections = [section('medicalHistory', 'Анамнез заболевания: болеет 5 лет.')]

    expect(extractPatientFullName(sections)).toBeNull()
  })

  it('returns null for an empty section list', () => {
    expect(extractPatientFullName([])).toBeNull()
  })
})

describe('extractMedicalHistory', () => {
  it('extracts the body of the «Анамнез заболевания» section', () => {
    const sections = [
      section('patientInfo', 'Иванов Иван Иванович'),
      section('medicalHistory', 'Пациент болеет в течение 5 лет.'),
    ]

    expect(extractMedicalHistory(sections)).toBe('Пациент болеет в течение 5 лет.')
  })

  it('keeps the order of paragraphs and sentences', () => {
    const sections = [
      section('medicalHistory', 'Первое предложение.\nВторое предложение.\n\nТретий абзац.'),
    ]

    expect(extractMedicalHistory(sections)).toBe(
      'Первое предложение. Второе предложение.\nТретий абзац.',
    )
  })

  it('joins the lines of one paragraph into a coherent text', () => {
    const sections = [section('medicalHistory', 'Доставлен в\nстационар: в\nплановом порядке…')]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар: в плановом порядке…')
  })

  it('does not shorten or rephrase the content', () => {
    const text =
      'Пациентка страдает артериальной гипертензией с 2010 года. ' +
      'Настоящее ухудшение с 01.01.2024: повышение АД до 180/100 мм рт. ст.'
    const sections = [section('medicalHistory', text)]

    expect(extractMedicalHistory(sections)).toBe(text)
  })

  it('returns null when the section is absent', () => {
    const sections = [
      section('patientInfo', 'Иванов Иван Иванович'),
      section('diagnosis', 'I10 Эссенциальная гипертензия'),
    ]

    expect(extractMedicalHistory(sections)).toBeNull()
  })

  it('returns null for an empty list of sections', () => {
    expect(extractMedicalHistory([])).toBeNull()
  })

  it('returns null when the section body is whitespace only', () => {
    expect(extractMedicalHistory([section('medicalHistory', '   \n\t\n  ')])).toBeNull()
  })

  it('collapses internal whitespace and normalizes line breaks', () => {
    const sections = [section('medicalHistory', 'Пациент   болеет\r\n\r\nв  течение\t5 лет.\n\n')]

    expect(extractMedicalHistory(sections)).toBe('Пациент болеет\nв течение 5 лет.')
  })

  it('preserves a long multi-paragraph history', () => {
    const sections = [
      section(
        'medicalHistory',
        'Анамнез: рос и развивался нормально.\nОпераций не было.\n\n' +
          'Заболевание началось остро.\nГоспитализирован в плановом порядке.',
      ),
    ]

    expect(extractMedicalHistory(sections)).toBe(
      'Анамнез: рос и развивался нормально. Операций не было.\n' +
        'Заболевание началось остро. Госпитализирован в плановом порядке.',
    )
  })

  it('uses the first section when the same type appears twice', () => {
    const sections = [
      section('medicalHistory', 'Первый анамнез.'),
      section('medicalHistory', 'Второй анамнез.'),
    ]

    expect(extractMedicalHistory(sections)).toBe('Первый анамнез.')
  })

  it('never returns the body of a neighbouring section', () => {
    const sections = [
      section('diagnosis', 'I10 Эссенциальная гипертензия'),
      section('patientInfo', 'Фамилия, имя, отчество: Иванов Иван Иванович'),
    ]

    expect(extractMedicalHistory(sections)).toBeNull()
  })

  it('drops a trailing run of fragments without real words', () => {
    const sections = [
      section('medicalHistory', 'Доставлен в стационар в плановом порядке.\n| TY\nEEE RT'),
    ]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар в плановом порядке.')
  })

  it('drops a trailing line made of case-mixed fragments', () => {
    const sections = [section('medicalHistory', 'Доставлен в стационар.\nfI tY')]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар.')
  })

  it('keeps a trailing line that carries a real word', () => {
    const sections = [
      section('medicalHistory', 'Доставлен в стационар.\nНаблюдается у кардиолога.'),
    ]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар. Наблюдается у кардиолога.')
  })

  it('drops a trailing run of low-confidence blocks', () => {
    const text = 'Доставлен в\nстационар: в\nплановом порядке…\n| TY\nfi восстановления\nEEE RT'
    const sections: DocumentSection[] = [
      {
        type: 'medicalHistory',
        title: 'Анамнез заболевания',
        text,
        bounds: { x: 0, y: 0, width: 300, height: 120 },
      },
    ]
    const lines = [
      blockLine('Доставлен в', [block('b0', 'Доставлен', 95), block('b1', 'в', 90)], 0),
      blockLine('стационар: в', [block('b2', 'стационар:', 93), block('b3', 'в', 91)], 1),
      blockLine('плановом порядке…', [block('b4', 'плановом', 92), block('b5', 'порядке…', 88)], 2),
      blockLine('| TY', [block('b6', '|', 20), block('b7', 'TY', 15)], 3),
      blockLine('fi восстановления', [block('b8', 'fi', 30), block('b9', 'восстановления', 40)], 4),
      blockLine('EEE RT', [block('b10', 'EEE', 25), block('b11', 'RT', 18)], 5),
    ]

    expect(extractMedicalHistory(sections, lines)).toBe(
      'Доставлен в стационар: в плановом порядке…',
    )
  })

  it('returns null when the body is nothing but noise', () => {
    const sections = [section('medicalHistory', '| TY\nEEE RT')]

    expect(extractMedicalHistory(sections)).toBeNull()
  })

  it('keeps a trailing date line', () => {
    const sections = [section('medicalHistory', 'Доставлен в стационар.\n01.01.2024')]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар. 01.01.2024')
  })

  it('keeps a trailing measurement that carries digits', () => {
    const sections = [section('medicalHistory', 'Доставлен в стационар.\nАД 180/100')]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар. АД 180/100')
  })

  it('keeps a trailing all-uppercase abbreviation', () => {
    const sections = [section('medicalHistory', 'Доставлен в стационар.\nУЗИ\nЭКГ\nМРТ')]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар. УЗИ ЭКГ МРТ')
  })

  it('keeps a trailing single-letter word', () => {
    const sections = [section('medicalHistory', 'Доставлен в стационар.\nя')]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар. я')
  })

  it('documents that inline junk on the last line is not trimmed', () => {
    const sections = [section('medicalHistory', 'Доставлен в стационар | TY')]

    expect(extractMedicalHistory(sections)).toBe('Доставлен в стационар | TY')
  })

  it('skips a malformed layout line instead of failing', () => {
    const sections = [
      section('medicalHistory', 'Доставлен в стационар.\nНаблюдается у кардиолога.'),
    ]
    const malformed = {
      text: 'Наблюдается у кардиолога.',
      bounds: { x: 0, y: 0, width: 300, height: 12 },
      order: Number.NaN,
      blocks: [
        block('b1', 'Наблюдается', 20),
        block('b2', 'у', 15),
        block('b3', 'кардиолога.', 18),
      ],
    } as unknown as TextLine
    const lines = [
      blockLine('Доставлен в стационар.', [block('b0', 'Доставлен', 95)], 0),
      malformed,
    ]

    expect(extractMedicalHistory(sections, lines)).toBe(
      'Доставлен в стационар. Наблюдается у кардиолога.',
    )
  })

  it('ignores a layout line outside the section bounds', () => {
    const sections: DocumentSection[] = [
      {
        type: 'medicalHistory',
        title: 'Анамнез заболевания',
        text: 'Доставлен в стационар.\nfi tY',
        bounds: { x: 0, y: 0, width: 300, height: 20 },
      },
    ]
    const lines = [
      blockLine('Доставлен в стационар.', [block('b0', 'Доставлен', 95)], 0),
      {
        text: 'fi tY',
        bounds: { x: 0, y: 200, width: 300, height: 12 },
        order: 1,
        blocks: [block('b1', 'fi', 10), block('b2', 'tY', 10)],
      },
    ]

    expect(extractMedicalHistory(sections, lines)).toBe('Доставлен в стационар. fi tY')
  })

  it('starts a new paragraph at a wide vertical gap between layout lines', () => {
    const sections: DocumentSection[] = [
      {
        type: 'medicalHistory',
        title: 'Анамнез заболевания',
        text: 'Первое предложение.\nВторое предложение.',
        bounds: { x: 0, y: 0, width: 300, height: 100 },
      },
    ]
    const lines = [
      blockLine('Первое предложение.', [block('b0', 'Первое', 90)], 0),
      {
        text: 'Второе предложение.',
        bounds: { x: 0, y: 60, width: 300, height: 12 },
        order: 1,
        blocks: [block('b1', 'Второе', 90)],
      },
    ]

    expect(extractMedicalHistory(sections, lines)).toBe('Первое предложение.\nВторое предложение.')
  })

  it('joins lines into one paragraph when the vertical gap is small', () => {
    const sections: DocumentSection[] = [
      {
        type: 'medicalHistory',
        title: 'Анамнез заболевания',
        text: 'Первое предложение.\nВторое предложение.',
        bounds: { x: 0, y: 0, width: 300, height: 100 },
      },
    ]
    const lines = [
      blockLine('Первое предложение.', [block('b0', 'Первое', 90)], 0),
      {
        text: 'Второе предложение.',
        bounds: { x: 0, y: 16, width: 300, height: 12 },
        order: 1,
        blocks: [block('b1', 'Второе', 90)],
      },
    ]

    expect(extractMedicalHistory(sections, lines)).toBe('Первое предложение. Второе предложение.')
  })
})

describe('extractTargetFields', () => {
  const inpatientCaption = 'Количество дней нахождения в медицинской организации'

  it('assembles all four fields from sections and layout lines', () => {
    const sections = [
      patientSection('Фамилия, имя, отчество (при наличии): Иванов Иван Иванович'),
      section('medicalHistory', 'Пациент болеет в течение 5 лет.'),
      section('diagnosis', 'Фибрилляция предсердий, пароксизмальная форма'),
    ]

    expect(
      toExtractionValues(extractTargetFields(sections, [line(inpatientCaption, 0), line('12', 1)])),
    ).toEqual({
      fullName: 'Иванов Иван Иванович',
      medicalHistory: 'Пациент болеет в течение 5 лет.',
      inpatientDays: 12,
      atrialFibrillationType: 'Фибрилляция предсердий, пароксизмальная форма',
    })
  })

  it('reports every field as null when the document carries nothing', () => {
    expect(toExtractionValues(extractTargetFields([], []))).toEqual({
      fullName: null,
      medicalHistory: null,
      inpatientDays: null,
      atrialFibrillationType: null,
    })
  })

  it('keeps the recognized fields when the others are missing', () => {
    const sections = [section('medicalHistory', 'Пациент болеет в течение 5 лет.')]

    expect(toExtractionValues(extractTargetFields(sections, []))).toEqual({
      fullName: null,
      medicalHistory: 'Пациент болеет в течение 5 лет.',
      inpatientDays: null,
      atrialFibrillationType: null,
    })
  })

  it('reports an ambiguous atrial fibrillation wording as null without losing the others', () => {
    const sections = [
      patientSection('ФИО: Иванов Иван Иванович'),
      section('diagnosis', 'Фибрилляция предсердий\nМерцательная аритмия'),
    ]

    const result = toExtractionValues(extractTargetFields(sections, []))

    expect(result.fullName).toBe('Иванов Иван Иванович')
    expect(result.atrialFibrillationType).toBeNull()
  })

  it('does not invent a day count when the layout carries no caption', () => {
    const result = toExtractionValues(
      extractTargetFields([], [line('Сведения о пациенте', 0), line('45', 1)]),
    )

    expect(result.inpatientDays).toBeNull()
  })

  it('forwards the flagged caption orders to the inpatient-days extractor', () => {
    const layout = [line('Количество дней нахождения в медицинской ор', 0), line('9', 1)]

    expect(
      toExtractionValues(extractTargetFields([], layout, { captionOrders: new Set([0]) }))
        .inpatientDays,
    ).toBe(9)
    expect(toExtractionValues(extractTargetFields([], layout)).inpatientDays).toBeNull()
  })

  it('contains a failing layout extractor and keeps the section-only fields', () => {
    const sections = [
      patientSection('Фамилия, имя, отчество: Иванов Иван Иванович'),
      section('medicalHistory', 'Пациент болеет в течение 5 лет.'),
    ]
    const throwingLines = new Proxy([] as TextLine[], {
      get() {
        throw new Error('layout exploded')
      },
    })

    const result = toExtractionValues(extractTargetFields(sections, throwingLines))

    expect(result.fullName).toBe('Иванов Иван Иванович')
    expect(result.medicalHistory).toBeNull()
    expect(result.inpatientDays).toBeNull()
  })
})

describe('describeFullNameExtraction', () => {
  it('reports the value, caption, score and source fragment', () => {
    const detail = describeFullNameExtraction(
      patientSection('Фамилия, имя, отчество (при наличии): Иванов Иван Иванович'),
    )

    expect(detail.value).toBe('Иванов Иван Иванович')
    expect(detail.matchedCaption).toBe('Фамилия, имя, отчество (при наличии)')
    expect(detail.matchScore).toBeGreaterThan(0.85)
    expect(detail.sourceText).toContain('Иванов')
    expect(detail.missingReason).toBeNull()
  })

  it('records the recognized value and the reason when a stray token is dropped', () => {
    const detail = describeFullNameExtraction(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна Петровна i'),
    )

    expect(detail.value).toBe('Иванова Анна Петровна')
    expect(detail.recognizedValue).toBe('Иванова Анна Петровна i')
    expect(detail.cleanupReason).toBe('Удалён посторонний одиночный латинский символ после ФИО')
    expect(detail.sourceText).toContain('Иванова Анна Петровна i')
  })

  it('records every removed token together with its removal reason', () => {
    const detail = describeFullNameExtraction(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна Петровна i'),
    )

    expect(detail.removedTokens).toEqual([
      { token: 'i', reason: 'Удалён посторонний одиночный латинский символ после ФИО' },
    ])
  })

  it('leaves the removed-token list empty when the value is not changed', () => {
    const detail = describeFullNameExtraction(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна Петровна'),
    )

    expect(detail.removedTokens).toEqual([])
  })

  it('leaves the cleanup diagnostics empty when the value is not changed', () => {
    const detail = describeFullNameExtraction(
      patientSection('Фамилия, имя, отчество (при наличии): Иванова Анна Петровна'),
    )

    expect(detail.value).toBe('Иванова Анна Петровна')
    expect(detail.recognizedValue).toBeNull()
    expect(detail.cleanupReason).toBeNull()
  })

  it('explains a missing section', () => {
    const detail = describeFullNameExtraction(null)

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
    expect(detail.reasonCode).toBe('section-not-found')
  })

  it('explains an empty section body', () => {
    const detail = describeFullNameExtraction(patientSection('   '))

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
    expect(detail.reasonCode).toBe('section-empty')
  })

  it('explains a missing signature', () => {
    const detail = describeFullNameExtraction(patientSection('Иванов Иван Иванович'))

    expect(detail.value).toBeNull()
    expect(detail.missingReason).toContain('Подпись')
    expect(detail.reasonCode).toBe('caption-not-found')
  })

  it('explains a found signature without a value', () => {
    const detail = describeFullNameExtraction(
      patientSection('Фамилия, имя, отчество (при наличии):'),
    )

    expect(detail.value).toBeNull()
    expect(detail.reasonCode).toBe('value-not-found')
  })
})

describe('describeMedicalHistoryExtraction', () => {
  it('reports the section body as the value and the source fragment', () => {
    const detail = describeMedicalHistoryExtraction([
      section('medicalHistory', 'Пациент болеет в течение 5 лет.'),
    ])

    expect(detail.value).toBe('Пациент болеет в течение 5 лет.')
    expect(detail.sourceText).toBe('Пациент болеет в течение 5 лет.')
    expect(detail.missingReason).toBeNull()
  })

  it('explains a missing section', () => {
    const detail = describeMedicalHistoryExtraction([])

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
    expect(detail.reasonCode).toBe('section-not-found')
  })

  it('explains an empty section body', () => {
    const detail = describeMedicalHistoryExtraction([section('medicalHistory', '   ')])

    expect(detail.value).toBeNull()
    expect(detail.missingReason).not.toBeNull()
    expect(detail.reasonCode).toBe('section-empty')
  })

  it('cleans the value while keeping the raw source fragment', () => {
    const text = 'Доставлен в\nстационар в плановом порядке.\n| TY'
    const detail = describeMedicalHistoryExtraction([section('medicalHistory', text)])

    expect(detail.value).toBe('Доставлен в стационар в плановом порядке.')
    expect(detail.sourceText).toBe(text)
    expect(detail.missingReason).toBeNull()
  })
})

describe('describeTargetFields', () => {
  it('returns the assembled result together with the snapshot of the same run', () => {
    const sections = [patientSection('Фамилия, имя, отчество: Иванов Иван Иванович')]

    const detail = describeTargetFields(sections, [])

    expect(toExtractionValues(detail.result).fullName).toBe('Иванов Иван Иванович')
    const fullName = detail.snapshot.fields.find((field) => field.key === 'fullName')
    expect(fullName?.sourceText).toContain('Иванов Иван Иванович')
    expect(fullName?.matchedCaption).toBe('Фамилия, имя, отчество')
  })

  it('forwards the caption orders to the inpatient-days extractor', () => {
    const layout = [line('Количестыо дыей ы стыциомаре', 0), line('45', 1)]

    expect(
      toExtractionValues(describeTargetFields([], layout, { captionOrders: new Set([0]) }).result)
        .inpatientDays,
    ).toBe(45)
    expect(toExtractionValues(describeTargetFields([], layout).result).inpatientDays).toBeNull()
  })

  it('isolates a throwing layout extractor and keeps the section-only fields', () => {
    const sections = [
      patientSection('Фамилия, имя, отчество: Иванов Иван Иванович'),
      section('medicalHistory', 'Пациент болеет в течение 5 лет.'),
    ]
    const throwingLines = new Proxy([] as TextLine[], {
      get() {
        throw new Error('layout exploded')
      },
    })

    const detail = describeTargetFields(sections, throwingLines)

    expect(toExtractionValues(detail.result).fullName).toBe('Иванов Иван Иванович')
    expect(toExtractionValues(detail.result).medicalHistory).toBeNull()
    expect(toExtractionValues(detail.result).inpatientDays).toBeNull()
    expect(detail.result.medicalHistory).toMatchObject({ status: 'error' })
    expect(detail.result.inpatientDays).toMatchObject({ status: 'error' })
  })
})

describe('describeFullNameExtraction with layout geometry', () => {
  const lineText = 'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна ° Ta'
  const sectionText =
    'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна °                         Ta'

  /** Build a patient-info section wide enough to contain the layout line. */
  function widePatientSection(text: string): DocumentSection {
    return {
      type: 'patientInfo',
      title: 'Сведения о пациенте',
      text,
      bounds: { x: 0, y: 0, width: 1400, height: 20 },
    }
  }

  /** Build a text block with explicit bounds. */
  function locatedBlock(
    id: string,
    text: string,
    confidence: number | undefined,
    x: number,
    width: number,
  ): TextBlock {
    return { id, text, confidence, bounds: { x, y: 0, width, height: 12 } }
  }

  /**
   * Build the native line of the defect: the name ends at x=674.5, the `°`
   * symbol sits just after it and `Ta` is recognized far to the right.
   */
  function detachedLine(taConfidence: number | undefined, taX: number): TextLine {
    return {
      text: lineText,
      bounds: { x: 0, y: 0, width: 1400, height: 12 },
      order: 11,
      nativeLineId: 'native-line-11',
      blocks: [
        locatedBlock(
          'b0',
          'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна',
          92,
          0,
          674.5,
        ),
        locatedBlock('b1', '°', 0, 690.5, 1),
        locatedBlock('b2', 'Ta', taConfidence, taX, 36),
      ],
    }
  }

  it('drops a detached low-confidence Latin tail and records it', () => {
    const detail = describeFullNameExtraction(widePatientSection(sectionText), {}, [
      detachedLine(17, 1182.5),
    ])

    expect(detail.value).toBe('Иванова Анна Сергеевна')
    expect(detail.recognizedValue).toBe('Иванова Анна Сергеевна Ta')
    expect(detail.cleanupReason).toBe('Пространственно отделённый низкоуверенный фрагмент')
    expect(detail.removedTokens).toEqual([
      { token: 'Ta', reason: 'Пространственно отделённый низкоуверенный фрагмент' },
    ])
    expect(detail.sourceText).toContain('Ta')
    expect(detail.missingReason).toBeNull()
  })

  it('applies the same cleanup through the target-field pipeline', () => {
    const sections = [widePatientSection(sectionText)]
    const lines = [detachedLine(17, 1182.5)]

    expect(toExtractionValues(extractTargetFields(sections, lines)).fullName).toBe(
      'Иванова Анна Сергеевна',
    )

    const detail = describeTargetFields(sections, lines)

    expect(toExtractionValues(detail.result).fullName).toBe('Иванова Анна Сергеевна')
    const fullName = detail.snapshot.fields.find((field) => field.key === 'fullName')
    expect(fullName?.fullNameCleanup?.removedTokens).toEqual([
      { token: 'Ta', reason: 'Пространственно отделённый низкоуверенный фрагмент' },
    ])
  })

  it('keeps the tail when the geometric gap is small', () => {
    const detail = describeFullNameExtraction(widePatientSection(sectionText), {}, [
      detachedLine(17, 700),
    ])

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
    expect(detail.removedTokens).toEqual([])
  })

  it('keeps the tail when its confidence is high', () => {
    const detail = describeFullNameExtraction(widePatientSection(sectionText), {}, [
      detachedLine(90, 1182.5),
    ])

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
  })

  it('keeps the tail when its confidence is unknown', () => {
    const detail = describeFullNameExtraction(widePatientSection(sectionText), {}, [
      detachedLine(undefined, 1182.5),
    ])

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
  })

  it('keeps a long Latin component after the name', () => {
    const longText = 'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна ° Smith'
    const line: TextLine = {
      text: longText,
      bounds: { x: 0, y: 0, width: 1400, height: 12 },
      order: 11,
      nativeLineId: 'native-line-11',
      blocks: [
        locatedBlock(
          'b0',
          'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна',
          92,
          0,
          674.5,
        ),
        locatedBlock('b1', '°', 0, 690.5, 1),
        locatedBlock('b2', 'Smith', 17, 1182.5, 60),
      ],
    }

    const detail = describeFullNameExtraction(widePatientSection(longText), {}, [line])

    expect(detail.value).toBe('Иванова Анна Сергеевна Smith')
    expect(detail.removedTokens).toEqual([])
  })

  it('keeps the tail when the line carries no native identifier', () => {
    const source = detachedLine(17, 1182.5)
    const line: TextLine = {
      text: source.text,
      bounds: source.bounds,
      order: source.order,
      blocks: source.blocks,
    }

    const detail = describeFullNameExtraction(widePatientSection(sectionText), {}, [line])

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
  })

  it('keeps the tail when the blocks carry no coordinates', () => {
    const line: TextLine = {
      text: lineText,
      bounds: { x: 0, y: 0, width: 1400, height: 12 },
      order: 11,
      nativeLineId: 'native-line-11',
      blocks: [
        {
          id: 'b0',
          text: 'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна',
          confidence: 92,
        },
        { id: 'b1', text: '°', confidence: 0 },
        { id: 'b2', text: 'Ta', confidence: 17 },
      ],
    }

    const detail = describeFullNameExtraction(widePatientSection(sectionText), {}, [line])

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
  })

  it('does not treat a meaningful second column as a removable tail', () => {
    const text =
      'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна ° Дата рождения: 01.01.1980'
    const line: TextLine = {
      text,
      bounds: { x: 0, y: 0, width: 1400, height: 12 },
      order: 11,
      nativeLineId: 'native-line-11',
      blocks: [
        locatedBlock(
          'b0',
          'Фамилия, имя, отчество (при наличии): Иванова Анна Сергеевна',
          92,
          0,
          674.5,
        ),
        locatedBlock('b1', '°', 0, 690.5, 1),
        locatedBlock('b2', 'Дата рождения: 01.01.1980', 90, 1182.5, 220),
      ],
    }

    const detail = describeFullNameExtraction(widePatientSection(text), {}, [line])

    expect(detail.value).toBe('Иванова Анна Сергеевна')
    expect(detail.removedTokens).toEqual([])
  })

  it('keeps a partially recognized name with a detached Latin tail', () => {
    const text = 'Фамилия, имя, отчество (при наличии): Иванова Анна °                         Ta'
    const line: TextLine = {
      text: 'Фамилия, имя, отчество (при наличии): Иванова Анна ° Ta',
      bounds: { x: 0, y: 0, width: 1400, height: 12 },
      order: 11,
      nativeLineId: 'native-line-11',
      blocks: [
        locatedBlock('b0', 'Фамилия, имя, отчество (при наличии): Иванова Анна', 92, 0, 400),
        locatedBlock('b1', '°', 0, 416, 1),
        locatedBlock('b2', 'Ta', 17, 900, 36),
      ],
    }

    const detail = describeFullNameExtraction(widePatientSection(text), {}, [line])

    expect(detail.value).toBe('Иванова Анна Ta')
    expect(detail.removedTokens).toEqual([])
  })

  it('keeps a foreign name written in Latin even with a detached tail', () => {
    const text = 'Фамилия, имя, отчество (при наличии): John Smith °                         Ta'
    const line: TextLine = {
      text: 'Фамилия, имя, отчество (при наличии): John Smith ° Ta',
      bounds: { x: 0, y: 0, width: 1400, height: 12 },
      order: 11,
      nativeLineId: 'native-line-11',
      blocks: [
        locatedBlock('b0', 'Фамилия, имя, отчество (при наличии): John Smith', 92, 0, 400),
        locatedBlock('b1', '°', 0, 416, 1),
        locatedBlock('b2', 'Ta', 17, 900, 36),
      ],
    }

    const detail = describeFullNameExtraction(widePatientSection(text), {}, [line])

    expect(detail.value).toBe('John Smith Ta')
  })

  it('keeps the value when the name is spread over several lines', () => {
    const text = 'Фамилия, имя, отчество (при наличии): Иванова Анна\nСергеевна Ta'
    const lines = [
      {
        text: 'Фамилия, имя, отчество (при наличии): Иванова Анна',
        bounds: { x: 0, y: 0, width: 1400, height: 12 },
        order: 11,
        nativeLineId: 'native-line-11',
        blocks: [
          locatedBlock('b0', 'Фамилия, имя, отчество (при наличии): Иванова Анна', 92, 0, 400),
        ],
      },
      {
        text: 'Сергеевна Ta',
        bounds: { x: 0, y: 20, width: 1400, height: 12 },
        order: 12,
        nativeLineId: 'native-line-12',
        blocks: [locatedBlock('b1', 'Сергеевна', 92, 0, 90), locatedBlock('b2', 'Ta', 17, 700, 36)],
      },
    ]

    const detail = describeFullNameExtraction(widePatientSection(text), {}, lines)

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
    expect(detail.removedTokens).toEqual([])
  })

  it('keeps the value when the source line is ambiguous', () => {
    const duplicate: TextLine = detachedLine(17, 1182.5)
    const other: TextLine = { ...detachedLine(17, 1182.5), order: 12 }

    const detail = describeFullNameExtraction(widePatientSection(sectionText), {}, [
      duplicate,
      other,
    ])

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
    expect(detail.removedTokens).toEqual([])
  })

  it('keeps the previous behaviour when no layout lines are provided', () => {
    const detail = describeFullNameExtraction(widePatientSection(sectionText))

    expect(detail.value).toBe('Иванова Анна Сергеевна Ta')
    expect(detail.removedTokens).toEqual([])
  })
})

describe('extractMedicalHistory bottom-interface cleanup', () => {
  /** A fitted panel that covers the bottom-right corner of a 1000x1000 raster. */
  const BAND = {
    rasterWidth: 1000,
    rasterHeight: 1000,
    xFrom: 600,
    xTo: 1000,
    intercept: 950,
    slope: 0,
    sampleCount: 20,
    medianResidual: 0,
    maxResidual: 0,
    upperMedian: 200,
    lowerMedian: 30,
  }

  /** Build a medical-history section with explicit bounds. */
  function boundedSection(text: string, bounds: TextBounds): DocumentSection {
    return { type: 'medicalHistory', title: 'Анамнез заболевания', text, bounds }
  }

  /** Build a layout line with explicit bounds and blocks. */
  function locatedLine(
    text: string,
    order: number,
    bounds: TextBounds,
    blocks: readonly TextBlock[],
  ): TextLine {
    return { text, bounds, order, blocks }
  }

  /** Build a text block with explicit bounds. */
  function locatedBlock(
    id: string,
    text: string,
    confidence: number,
    bounds: TextBounds,
  ): TextBlock {
    return { id, text, confidence, bounds }
  }

  const SECTION_BOUNDS: TextBounds = { x: 0, y: 0, width: 1000, height: 1000 }

  it('removes a standalone clock line that sits on the confirmed panel', () => {
    const sections = [
      boundedSection('Доставлен в стационар в плановом порядке.\n12:18', SECTION_BOUNDS),
    ]
    const lines = [
      locatedLine(
        'Доставлен в стационар в плановом порядке.',
        0,
        { x: 0, y: 900, width: 500, height: 20 },
        [locatedBlock('b0', 'Доставлен', 92, { x: 0, y: 900, width: 200, height: 20 })],
      ),
      locatedLine('12:18', 1, { x: 900, y: 960, width: 80, height: 20 }, [
        locatedBlock('clock', '12:18', 88, { x: 900, y: 960, width: 80, height: 20 }),
      ]),
    ]

    expect(extractMedicalHistory(sections, lines, BAND)).toBe(
      'Доставлен в стационар в плановом порядке.',
    )

    const detail = describeMedicalHistoryExtraction(sections, lines, BAND)
    expect(detail.removedFragments).toHaveLength(1)
    expect(detail.removedFragments?.[0]?.type).toBe('clock-line')
    expect(detail.removedFragments?.[0]?.blockIds).toEqual(['clock'])
    expect(detail.removedFragments?.[0]?.text).toBe('12:18')
    expect(detail.sourceText).toBe('Доставлен в стационар в плановом порядке.\n12:18')
  })

  it('keeps the same clock line when no band is provided', () => {
    const sections = [
      boundedSection('Доставлен в стационар в плановом порядке.\n12:18', SECTION_BOUNDS),
    ]
    const lines = [
      locatedLine(
        'Доставлен в стационар в плановом порядке.',
        0,
        { x: 0, y: 900, width: 500, height: 20 },
        [locatedBlock('b0', 'Доставлен', 92, { x: 0, y: 900, width: 200, height: 20 })],
      ),
      locatedLine('12:18', 1, { x: 900, y: 960, width: 80, height: 20 }, [
        locatedBlock('clock', '12:18', 88, { x: 900, y: 960, width: 80, height: 20 }),
      ]),
    ]

    expect(extractMedicalHistory(sections, lines)).toBe(
      'Доставлен в стационар в плановом порядке.\n12:18',
    )
  })

  it('keeps a standalone time that sits on the light page', () => {
    const sections = [boundedSection('Осмотр.\n12:18', SECTION_BOUNDS)]
    const lines = [
      locatedLine('Осмотр.', 0, { x: 0, y: 900, width: 200, height: 20 }, [
        locatedBlock('b0', 'Осмотр', 92, { x: 0, y: 900, width: 200, height: 20 }),
      ]),
      locatedLine('12:18', 1, { x: 100, y: 900, width: 80, height: 20 }, [
        locatedBlock('clock', '12:18', 88, { x: 100, y: 900, width: 80, height: 20 }),
      ]),
    ]

    expect(extractMedicalHistory(sections, lines, BAND)).toBe('Осмотр. 12:18')
  })

  it('keeps a time, a date and a measurement inside the clinical text', () => {
    const sections = [
      boundedSection('Назначен приём в 12:18.\nДата 01.01.2024.\nАД 180/100.', SECTION_BOUNDS),
    ]

    expect(extractMedicalHistory(sections, [], BAND)).toBe(
      'Назначен приём в 12:18. Дата 01.01.2024. АД 180/100.',
    )
  })

  it('removes a detached low-confidence right run that sits on the panel', () => {
    const bounds: TextBounds = { x: 0, y: 0, width: 1300, height: 1000 }
    const sections = [
      boundedSection('Доставлен в стационар.\nдля восстановления ритма ясно', bounds),
    ]
    const blocks = [
      locatedBlock('b0', 'для', 90, { x: 100, y: 960, width: 60, height: 20 }),
      locatedBlock('b1', 'восстановления', 90, { x: 170, y: 960, width: 200, height: 20 }),
      locatedBlock('b2', 'ритма', 90, { x: 380, y: 960, width: 100, height: 20 }),
      locatedBlock('b3', 'ясно', 20, { x: 1050, y: 960, width: 80, height: 20 }),
    ]
    const lines: TextLine[] = [
      locatedLine('Доставлен в стационар.', 0, { x: 0, y: 900, width: 400, height: 20 }, [
        locatedBlock('c0', 'Доставлен', 92, { x: 0, y: 900, width: 200, height: 20 }),
      ]),
      {
        text: 'для восстановления ритма ясно',
        bounds: { x: 100, y: 960, width: 1030, height: 20 },
        order: 1,
        nativeLineId: 'native-1',
        blocks,
      },
    ]
    const band = { ...BAND, rasterWidth: 1300, xFrom: 1000, xTo: 1300 }

    expect(extractMedicalHistory(sections, lines, band)).toBe(
      'Доставлен в стационар.\nдля восстановления ритма',
    )

    const detail = describeMedicalHistoryExtraction(sections, lines, band)
    expect(detail.removedFragments?.[0]?.type).toBe('detached-ui-run')
    expect(detail.removedFragments?.[0]?.text).toBe('ясно')
    expect(detail.removedFragments?.[0]?.confidence).toBe(20)
  })

  it('keeps the detached run when the whole line lies on the dark background', () => {
    const bounds: TextBounds = { x: 0, y: 0, width: 2000, height: 1000 }
    const sections = [
      boundedSection('Доставлен в стационар.\nдля восстановления ритма ясно', bounds),
    ]
    const blocks = [
      locatedBlock('b0', 'для', 90, { x: 1050, y: 960, width: 60, height: 20 }),
      locatedBlock('b1', 'восстановления', 90, { x: 1120, y: 960, width: 200, height: 20 }),
      locatedBlock('b2', 'ритма', 90, { x: 1330, y: 960, width: 100, height: 20 }),
      locatedBlock('b3', 'ясно', 20, { x: 1600, y: 960, width: 80, height: 20 }),
    ]
    const lines: TextLine[] = [
      locatedLine('Доставлен в стационар.', 0, { x: 0, y: 900, width: 400, height: 20 }, [
        locatedBlock('c0', 'Доставлен', 92, { x: 0, y: 900, width: 200, height: 20 }),
      ]),
      {
        text: 'для восстановления ритма ясно',
        bounds: { x: 1050, y: 960, width: 630, height: 20 },
        order: 1,
        nativeLineId: 'native-1',
        blocks,
      },
    ]
    const band = { ...BAND, rasterWidth: 2000, xFrom: 1000, xTo: 2000 }

    expect(extractMedicalHistory(sections, lines, band)).toBe(
      'Доставлен в стационар.\nдля восстановления ритма ясно',
    )
  })

  it('keeps the leading runs of a native line that carries three spatial runs', () => {
    const bounds: TextBounds = { x: 0, y: 0, width: 2000, height: 1000 }
    const sections = [boundedSection('Осмотр.\nДоставлен стационар плановом порядке ясно', bounds)]
    const blocks = [
      locatedBlock('b0', 'Доставлен', 90, { x: 100, y: 960, width: 120, height: 20 }),
      locatedBlock('b1', 'стационар', 90, { x: 230, y: 960, width: 120, height: 20 }),
      locatedBlock('b2', 'плановом', 90, { x: 600, y: 960, width: 120, height: 20 }),
      locatedBlock('b3', 'порядке', 90, { x: 730, y: 960, width: 120, height: 20 }),
      locatedBlock('b4', 'ясно', 20, { x: 1600, y: 960, width: 80, height: 20 }),
    ]
    const lines: TextLine[] = [
      locatedLine('Осмотр.', 0, { x: 0, y: 900, width: 200, height: 20 }, [
        locatedBlock('c0', 'Осмотр', 92, { x: 0, y: 900, width: 200, height: 20 }),
      ]),
      {
        text: 'Доставлен стационар плановом порядке ясно',
        bounds: { x: 100, y: 960, width: 1580, height: 20 },
        order: 1,
        nativeLineId: 'native-1',
        blocks,
      },
    ]
    const band = { ...BAND, rasterWidth: 2000, xFrom: 1000, xTo: 2000 }

    expect(extractMedicalHistory(sections, lines, band)).toBe(
      'Осмотр.\nДоставлен стационар плановом порядке',
    )
  })

  it('forwards the band through describeTargetFields', () => {
    const sections = [boundedSection('Осмотр завершён.\n12:18', SECTION_BOUNDS)]
    const lines = [
      locatedLine('Осмотр завершён.', 0, { x: 0, y: 900, width: 300, height: 20 }, [
        locatedBlock('b0', 'Осмотр', 92, { x: 0, y: 900, width: 300, height: 20 }),
      ]),
      locatedLine('12:18', 1, { x: 900, y: 960, width: 80, height: 20 }, [
        locatedBlock('clock', '12:18', 88, { x: 900, y: 960, width: 80, height: 20 }),
      ]),
    ]

    const detail = describeTargetFields(sections, lines, { bottomInterfaceBand: BAND })

    expect(toExtractionValues(detail.result).medicalHistory).toBe('Осмотр завершён.')
  })
})
