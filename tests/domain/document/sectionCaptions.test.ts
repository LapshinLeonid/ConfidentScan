import { describe, expect, it } from 'vitest'

import { DOCUMENT_SECTION_TYPES } from '@/domain/document/DocumentSection.ts'
import {
  DOCUMENT_FIELD_KEYS,
  FIELD_CAPTIONS,
  FIELD_MATCH_THRESHOLD,
  SECTION_CAPTIONS,
  SECTION_MATCH_THRESHOLD,
  captionSimilarity,
  headingCaptionSimilarity,
  isDocumentFieldKey,
  matchCaption,
  matchFieldCaption,
  matchHeadingCaption,
  matchLeadingCaption,
  matchSectionCaption,
  matchSectionCaptionBlock,
  normalizeCaption,
  spacelessCaption,
  spacelessCaptionSimilarity,
} from '@/domain/document/sectionCaptions.ts'

describe('SECTION_CAPTIONS', () => {
  it('covers every document section type', () => {
    for (const type of DOCUMENT_SECTION_TYPES) {
      expect(SECTION_CAPTIONS[type].length).toBeGreaterThan(0)
    }
    expect(Object.keys(SECTION_CAPTIONS).sort()).toEqual([...DOCUMENT_SECTION_TYPES].sort())
  })

  it('lists the canonical captions from the structure specification', () => {
    expect(SECTION_CAPTIONS.patientInfo).toContain('Сведения о пациенте')
    expect(SECTION_CAPTIONS.diagnosis).toContain('Заключительный клинический диагноз')
    expect(SECTION_CAPTIONS.medicalHistory).toContain('Анамнез заболевания')
  })

  it('does not list the inpatient-days field signature as a section', () => {
    expect(Object.keys(SECTION_CAPTIONS)).not.toContain('inpatientDays')
  })
})

describe('FIELD_CAPTIONS', () => {
  it('covers every document field key', () => {
    for (const key of DOCUMENT_FIELD_KEYS) {
      expect(FIELD_CAPTIONS[key].length).toBeGreaterThan(0)
    }
    expect(Object.keys(FIELD_CAPTIONS).sort()).toEqual([...DOCUMENT_FIELD_KEYS].sort())
  })

  it('lists the canonical signatures from the field specification', () => {
    expect(FIELD_CAPTIONS.fullName).toContain('Фамилия, имя, отчество (при наличии)')
    expect(FIELD_CAPTIONS.birthDate).toContain('Дата рождения')
    expect(FIELD_CAPTIONS.inpatientDays).toContain(
      'Количество дней нахождения в медицинской организации',
    )
    expect(FIELD_CAPTIONS.medicalHistory).toContain('Анамнез заболевания')
    expect(FIELD_CAPTIONS.diagnosis).toContain('Заключительный клинический диагноз')
  })
})

describe('normalizeCaption', () => {
  it('lowercases and collapses whitespace', () => {
    expect(normalizeCaption('  Анамнез   ЗАБОЛЕВАНИЯ \n')).toBe('анамнез заболевания')
  })

  it('drops punctuation and quotes', () => {
    expect(normalizeCaption('«Фамилия, имя, отчество (при наличии)»')).toBe(
      'фамилия имя отчество при наличии',
    )
  })

  it('folds ё to е', () => {
    expect(normalizeCaption('проведённых')).toBe('проведенных')
  })

  it('folds Latin homoglyphs and digit look-alikes to Cyrillic', () => {
    expect(normalizeCaption('забoлевания')).toBe('заболевания')
    expect(normalizeCaption('диагн0з')).toBe('диагноз')
    expect(normalizeCaption('из3естный')).toBe('иззестный')
  })

  it('folds the additional Latin homoglyphs b and s', () => {
    expect(normalizeCaption('bрач')).toBe('врач')
    expect(normalizeCaption('sтационар')).toBe('стационар')
  })

  it('folds the additional Latin homoglyphs n and u', () => {
    expect(normalizeCaption('nациент')).toBe('пациент')
    expect(normalizeCaption('заболеванuе')).toBe('заболевание')
  })

  it('returns an empty string for text without letters or digits', () => {
    expect(normalizeCaption('   ---  ')).toBe('')
  })
})

describe('spacelessCaption', () => {
  it('removes every space from a normalized caption', () => {
    expect(spacelessCaption('  Дата   рождения \n')).toBe('датарождения')
  })
})

describe('captionSimilarity', () => {
  it('returns 1 for identical captions regardless of case and spacing', () => {
    expect(captionSimilarity('Анамнез  заболевания', 'анамнез заболевания')).toBe(1)
  })

  it('returns 1 when only OCR homoglyphs differ', () => {
    expect(captionSimilarity('Анамнез забoлевания', 'Анамнез заболевания')).toBe(1)
  })

  it('returns 0 when either caption is empty', () => {
    expect(captionSimilarity('', 'анамнез заболевания')).toBe(0)
    expect(captionSimilarity('анамнез заболевания', '   ')).toBe(0)
  })

  it('scores unrelated captions below the match threshold', () => {
    expect(captionSimilarity('Дата выписки', 'Дата рождения')).toBeLessThan(FIELD_MATCH_THRESHOLD)
  })
})

describe('spacelessCaptionSimilarity', () => {
  it('returns 1 when captions differ only in whitespace', () => {
    expect(spacelessCaptionSimilarity('Дата рождения', 'Датарождения')).toBe(1)
    expect(spacelessCaptionSimilarity('Анамнез  заболевания', 'Анамнеззаболевания')).toBe(1)
  })

  it('returns 0 when either caption is empty', () => {
    expect(spacelessCaptionSimilarity('', 'анамнез заболевания')).toBe(0)
    expect(spacelessCaptionSimilarity('анамнез заболевания', '   ')).toBe(0)
  })

  it('scores unrelated captions below the match threshold', () => {
    expect(spacelessCaptionSimilarity('Дата выписки', 'Дата рождения')).toBeLessThan(
      FIELD_MATCH_THRESHOLD,
    )
  })
})

describe('headingCaptionSimilarity', () => {
  it('raises the score when OCR misplaced a space', () => {
    const caption = 'Заключительный клинический диагноз'
    const recognized = 'Заключительный клиническийдиагноз'

    expect(headingCaptionSimilarity(recognized, caption)).toBe(1)
    expect(headingCaptionSimilarity(recognized, caption)).toBeGreaterThan(
      captionSimilarity(recognized, caption),
    )
  })

  it('never scores below the whitespace-sensitive comparison', () => {
    expect(headingCaptionSimilarity('Анамнез заболевания', 'Анамнез болезни')).toBe(
      captionSimilarity('Анамнез заболевания', 'Анамнез болезни'),
    )
  })
})

describe('matchSectionCaption', () => {
  it.each([
    ['Сведения о пациенте', 'patientInfo'],
    ['Заключительный клинический диагноз', 'diagnosis'],
    ['Анамнез заболевания', 'medicalHistory'],
  ] as const)('matches the canonical caption %s', (caption, expected) => {
    expect(matchSectionCaption(caption)).toBe(expected)
  })

  it('matches alternative phrasings and abbreviations', () => {
    expect(matchSectionCaption('Сведения о больном')).toBe('patientInfo')
    expect(matchSectionCaption('Заключительный диагноз')).toBe('diagnosis')
    expect(matchSectionCaption('История болезни')).toBe('medicalHistory')
  })

  it('never matches an inpatient-days field signature as a section', () => {
    expect(matchSectionCaption('Количество дней нахождения в медицинской организации')).toBeNull()
    expect(matchSectionCaption('Количество койко-дней')).toBeNull()
    expect(matchSectionCaption('Количество дней в стационаре')).toBeNull()
  })

  it('is robust to case and surrounding whitespace', () => {
    expect(matchSectionCaption('   АНАМНЕЗ   ЗАБОЛЕВАНИЯ ')).toBe('medicalHistory')
  })

  it('is robust to Latin homoglyphs introduced by OCR', () => {
    expect(matchSectionCaption('Сведeния о пациенте')).toBe('patientInfo')
    expect(matchSectionCaption('Анамнез забoлевания')).toBe('medicalHistory')
    expect(matchSectionCaption('Заключительный клинический диагнoз')).toBe('diagnosis')
  })

  it('is robust to a single dropped character', () => {
    expect(matchSectionCaption('Анамнез заблевания')).toBe('medicalHistory')
  })

  it('does not match a heading merged with trailing text without layout evidence', () => {
    expect(matchSectionCaption('Анамнез заболевания                Ё   В   =   zo')).toBeNull()
    expect(matchSectionCaption('Анамнез заболевания Название-Района')).toBeNull()
  })

  it('does not match a bare heading word', () => {
    expect(matchSectionCaption('Анамнез')).toBeNull()
  })

  it('does not match a signature followed by short real words', () => {
    expect(matchSectionCaption('Пациент 45 лет')).toBeNull()
    expect(matchSectionCaption('История болезни 20 лет')).toBeNull()
    expect(matchSectionCaption('Клинический диагноз ИБС')).toBeNull()
  })

  it('matches a heading split across lines and without a colon', () => {
    expect(matchSectionCaption('Анамнез\nзаболевания')).toBe('medicalHistory')
    expect(matchSectionCaption('Анамнез заболевания:')).toBe('medicalHistory')
  })

  it('does not match unrelated headings', () => {
    expect(matchSectionCaption('Место работы')).toBeNull()
    expect(matchSectionCaption('Сведения о родственниках')).toBeNull()
    expect(matchSectionCaption('Анамнез жизни')).toBeNull()
    expect(matchSectionCaption('Диагноз при поступлении')).toBeNull()
    expect(matchSectionCaption('')).toBeNull()
  })

  it('does not classify ordinary medical text as a heading', () => {
    expect(matchSectionCaption('Анамнез жизни не отягощён')).toBeNull()
    expect(matchSectionCaption('Пациент болеет.')).toBeNull()
    expect(matchSectionCaption('Доставлен в стационар в плановом порядке')).toBeNull()
    expect(matchSectionCaption('Жалобы на одышку при нагрузке')).toBeNull()
    expect(matchSectionCaption('Общее состояние удовлетворительное')).toBeNull()
  })
})

describe('matchSectionCaptionBlock', () => {
  it('returns the block that reproduces a caption in full', () => {
    expect(matchSectionCaptionBlock(['№ 12345', 'Анамнез заболевания', 'стр. 2'])).toEqual({
      index: 1,
      key: 'medicalHistory',
      caption: 'Анамнез заболевания',
      score: 1,
    })
  })

  it('matches a caption distorted by OCR homoglyphs', () => {
    expect(matchSectionCaptionBlock(['Анамнез забoлевания'])?.key).toBe('medicalHistory')
  })

  it('skips a single-word block even when it equals a caption alias', () => {
    // A detector block carries a whole line, so a one-word block is a
    // word-level fragment rather than a heading.
    expect(matchSectionCaptionBlock(['Пациент'])).toBeNull()
    expect(matchSectionCaptionBlock(['Анамнез', 'заболевания'])).toBeNull()
  })

  it('skips empty and whitespace-only blocks', () => {
    expect(matchSectionCaptionBlock(['', '   ', '\n'])).toBeNull()
  })

  it('returns null when no block reproduces a caption', () => {
    expect(matchSectionCaptionBlock(['№ 12345', 'стр. 2', 'Пациент болеет.'])).toBeNull()
  })

  it('keeps the highest-scoring block when several match', () => {
    const match = matchSectionCaptionBlock(['Анамнез заболевания', 'Анамнез заблевания'])

    expect(match?.index).toBe(0)
    expect(match?.score).toBe(1)
  })

  it('honours a custom threshold', () => {
    const block = 'Анамнез заблевания'

    expect(matchSectionCaptionBlock([block])?.key).toBe('medicalHistory')
    expect(matchSectionCaptionBlock([block], 0.99)).toBeNull()
  })
})

describe('matchFieldCaption', () => {
  it.each([
    ['Фамилия, имя, отчество (при наличии)', 'fullName'],
    ['Дата рождения', 'birthDate'],
    ['Количество дней нахождения в медицинской организации', 'inpatientDays'],
    ['Анамнез заболевания', 'medicalHistory'],
    ['Заключительный клинический диагноз', 'diagnosis'],
  ] as const)('matches the canonical signature %s', (caption, expected) => {
    expect(matchFieldCaption(caption)).toBe(expected)
  })

  it('matches abbreviations and shortened signatures', () => {
    expect(matchFieldCaption('ФИО')).toBe('fullName')
    expect(matchFieldCaption('Ф.И.О.')).toBe('fullName')
    expect(matchFieldCaption('Ф. И. О.')).toBe('fullName')
    expect(matchFieldCaption('Фамилия, имя, отчество')).toBe('fullName')
    expect(matchFieldCaption('Количество койко-дней')).toBe('inpatientDays')
  })

  it('matches the abbreviated inpatient-days signatures', () => {
    expect(matchFieldCaption('Дней в стационаре')).toBe('inpatientDays')
    expect(matchFieldCaption('Количество койко-дней, проведённых в стационаре')).toBe(
      'inpatientDays',
    )
  })

  it('is robust to OCR noise', () => {
    expect(matchFieldCaption('Фамилия, имя, отчество (при наличии)')).toBe('fullName')
    expect(matchFieldCaption('Дата рoждения')).toBe('birthDate')
    expect(matchFieldCaption('Анамнез забoлевания')).toBe('medicalHistory')
  })

  it('does not match a signature merged with trailing text on the same line', () => {
    expect(matchFieldCaption('Анамнез заболевания            Ё   В   =   zo')).toBeNull()
  })

  it('does not match unrelated signatures', () => {
    expect(matchFieldCaption('Дата выписки')).toBeNull()
    expect(matchFieldCaption('Дата госпитализации')).toBeNull()
    expect(matchFieldCaption('Место работы')).toBeNull()
    expect(matchFieldCaption('Количество палат')).toBeNull()
    expect(matchFieldCaption('')).toBeNull()
  })
})

describe('matchCaption', () => {
  const captions = {
    first: ['первая подпись'],
    second: ['вторая подпись'],
  } as const

  it('returns the best match with its key, caption and score', () => {
    const match = matchCaption('первая подпись', captions, 0.85)

    expect(match).toEqual({ key: 'first', caption: 'первая подпись', score: 1 })
  })

  it('returns null when the score is below the threshold', () => {
    expect(matchCaption('что-то другое', captions, 0.85)).toBeNull()
  })

  it('returns null when two keys are equally similar', () => {
    const ambiguous = {
      first: ['дубликат подписи'],
      second: ['дубликат подписи'],
    } as const

    expect(matchCaption('дубликат подписи', ambiguous, 0.85)).toBeNull()
  })

  it('returns null when a second key also reaches the threshold', () => {
    const ambiguous = {
      first: ['анамнез болезни'],
      second: ['анамнез болезнь'],
    } as const

    expect(matchCaption('анамнез болезни', ambiguous, 0.85)).toBeNull()
  })

  it('accepts a score exactly at the threshold and rejects it just above', () => {
    const captions = { target: ['анамнез заболевания'] } as const
    const candidate = 'анамнез заболеваний'
    const score = captionSimilarity(candidate, 'анамнез заболевания')

    expect(matchCaption(candidate, captions, score)).toEqual({
      key: 'target',
      caption: 'анамнез заболевания',
      score,
    })
    expect(matchCaption(candidate, captions, score + 0.01)).toBeNull()
  })
})

describe('matchHeadingCaption', () => {
  const captions = { medicalHistory: ['анамнез заболевания'] } as const

  it('matches a caption whose spaces OCR dropped', () => {
    expect(matchHeadingCaption('Анамнеззаболевания', captions, 0.85)?.key).toBe('medicalHistory')
  })

  it('matches a caption the whitespace-sensitive comparison rejects', () => {
    const recognized = 'Анамнеззаболеванuяxxxx'

    expect(captionSimilarity(recognized, 'анамнез заболевания')).toBeLessThan(0.8)
    expect(matchCaption(recognized, captions, 0.8)).toBeNull()
    expect(matchHeadingCaption(recognized, captions, 0.8)?.key).toBe('medicalHistory')
  })

  it('returns null when the score is below the threshold', () => {
    expect(matchHeadingCaption('что-то другое', captions, 0.85)).toBeNull()
  })
})

describe('matchLeadingCaption', () => {
  it('matches a caption that opens the text and ignores the trailing content', () => {
    expect(
      matchLeadingCaption(
        'Анамнез заболевания                Ё   В   =   zo',
        SECTION_CAPTIONS,
        SECTION_MATCH_THRESHOLD,
      ),
    ).toEqual({ key: 'medicalHistory', caption: 'Анамнез заболевания', score: 1 })

    expect(
      matchLeadingCaption(
        'Анамнез заболевания Название-Района',
        SECTION_CAPTIONS,
        SECTION_MATCH_THRESHOLD,
      )?.key,
    ).toBe('medicalHistory')
  })

  it('matches a caption whose words OCR merged together', () => {
    expect(
      matchLeadingCaption('Анамнеззаболевания далее', SECTION_CAPTIONS, SECTION_MATCH_THRESHOLD)
        ?.key,
    ).toBe('medicalHistory')
  })

  it('tolerates OCR noise inside the opening caption', () => {
    expect(
      matchLeadingCaption('Анамнез заблевания далее', SECTION_CAPTIONS, SECTION_MATCH_THRESHOLD)
        ?.key,
    ).toBe('medicalHistory')
  })

  it('does not match when the caption is not at the start of the text', () => {
    expect(
      matchLeadingCaption(
        'В анамнезе заболевания далее',
        SECTION_CAPTIONS,
        SECTION_MATCH_THRESHOLD,
      ),
    ).toBeNull()
  })

  it('does not match a caption without a tail', () => {
    expect(
      matchLeadingCaption('Анамнез заболевания', SECTION_CAPTIONS, SECTION_MATCH_THRESHOLD),
    ).toBeNull()
  })

  it('returns null when two sections open the text', () => {
    const ambiguous = {
      first: ['анамнез'],
      second: ['анамнез'],
    } as const

    expect(matchLeadingCaption('анамнез заболевания', ambiguous, 0.85)).toBeNull()
  })
})

describe('match thresholds', () => {
  it('uses conservative thresholds that reject weak matches', () => {
    expect(SECTION_MATCH_THRESHOLD).toBeGreaterThanOrEqual(0.8)
    expect(FIELD_MATCH_THRESHOLD).toBeGreaterThanOrEqual(0.8)
  })
})

describe('isDocumentFieldKey', () => {
  it.each(DOCUMENT_FIELD_KEYS)('accepts the known key %s', (key) => {
    expect(isDocumentFieldKey(key)).toBe(true)
  })

  it('rejects unknown or non-string values', () => {
    expect(isDocumentFieldKey('unknown')).toBe(false)
    expect(isDocumentFieldKey(undefined)).toBe(false)
    expect(isDocumentFieldKey(null)).toBe(false)
    expect(isDocumentFieldKey(42)).toBe(false)
  })
})
