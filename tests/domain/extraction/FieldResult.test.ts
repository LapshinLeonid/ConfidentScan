import { describe, expect, it } from 'vitest'

import {
  FIELD_REASON_CODES,
  FIELD_RESULT_STATUSES,
  FIELD_WARNING_CODES,
  ambiguousField,
  extractedField,
  extractorFailureField,
  invalidField,
  isFieldReasonCode,
  isFieldResultStatus,
  isFieldWarningCode,
  notFoundField,
  unsuccessfulField,
  upstreamFailureField,
  type FieldEvidence,
  type FieldResult,
} from '@/domain/extraction/index.ts'

const evidence: FieldEvidence = {
  section: 'patientInfo',
  lineOrders: [3],
  blockIds: ['b1'],
  geometry: {
    basis: 'source-scale-canonical-px',
    bounds: { x: 10, y: 20, width: 100, height: 12 },
  },
  precision: 'exact',
}

describe('field result statuses and reason codes', () => {
  it('lists exactly the five statuses', () => {
    expect(FIELD_RESULT_STATUSES).toEqual([
      'extracted',
      'not_found',
      'ambiguous',
      'invalid',
      'error',
    ])
  })

  it('exposes a stable machine reason code for every unsuccessful outcome', () => {
    expect(FIELD_REASON_CODES).toEqual([
      'value-not-found',
      'section-not-found',
      'section-empty',
      'caption-not-found',
      'diagnosis-term-not-found',
      'diagnosis-term-negated',
      'ambiguous-result',
      'invalid-candidate',
      'extractor-failure',
      'upstream-stage-failure',
    ])
  })

  it('lists the warning codes', () => {
    expect(FIELD_WARNING_CODES).toContain('match-score-is-similarity')
    expect(FIELD_WARNING_CODES).toContain('ocr-confidence-unavailable')
  })

  it('guards the status, reason and warning codes', () => {
    expect(isFieldResultStatus('extracted')).toBe(true)
    expect(isFieldResultStatus('unknown')).toBe(false)
    expect(isFieldReasonCode('value-not-found')).toBe(true)
    expect(isFieldReasonCode('section-not-found')).toBe(true)
    expect(isFieldReasonCode('section-empty')).toBe(true)
    expect(isFieldReasonCode('caption-not-found')).toBe(true)
    expect(isFieldReasonCode('diagnosis-term-not-found')).toBe(true)
    expect(isFieldReasonCode('diagnosis-term-negated')).toBe(true)
    expect(isFieldReasonCode('made-up')).toBe(false)
    expect(isFieldWarningCode('source-geometry-unavailable')).toBe(true)
    expect(isFieldWarningCode('made-up')).toBe(false)
  })
})

describe('field result factories', () => {
  it('builds an extracted field that carries a real value', () => {
    const result = extractedField('Иванов Иван Иванович', { evidence: [evidence] })

    expect(result.status).toBe('extracted')
    expect(result.value).toBe('Иванов Иван Иванович')
    expect(result.evidence).toEqual([evidence])
  })

  it('keeps a numeric zero as a real extracted value', () => {
    const result = extractedField(0)

    expect(result.status).toBe('extracted')
    expect(result.value).toBe(0)
  })

  it('builds a not_found field with a null value and a reason', () => {
    const result = notFoundField('Раздел не найден')

    expect(result.status).toBe('not_found')
    expect(result.value).toBeNull()
    expect(result.reasonCode).toBe('value-not-found')
    expect(result.message).toBe('Раздел не найден')
  })

  it('keeps value-not-found as the general not_found reason by default', () => {
    expect(notFoundField('Общая причина').reasonCode).toBe('value-not-found')
  })

  it('stores a concrete not_found reason passed to the factory', () => {
    const reasons = [
      'section-not-found',
      'section-empty',
      'caption-not-found',
      'diagnosis-term-not-found',
      'diagnosis-term-negated',
    ] as const

    for (const reasonCode of reasons) {
      const result = notFoundField('Конкретная причина', { reasonCode })

      expect(result.status).toBe('not_found')
      expect(result.value).toBeNull()
      expect(result.reasonCode).toBe(reasonCode)
      expect(isFieldReasonCode(result.reasonCode)).toBe(true)
    }
  })

  it('carries warnings and evidence together with a concrete reason', () => {
    const result = notFoundField('Подпись не найдена', {
      reasonCode: 'caption-not-found',
      warnings: [{ code: 'source-fragment-unavailable', message: 'Нет фрагмента' }],
      evidence: [evidence],
    })

    expect(result.reasonCode).toBe('caption-not-found')
    expect(result.warnings).toHaveLength(1)
    expect(result.evidence).toEqual([evidence])
  })

  it('builds an ambiguous field', () => {
    const result = ambiguousField('Неоднозначный результат')

    expect(result.status).toBe('ambiguous')
    expect(result.value).toBeNull()
    expect(result.reasonCode).toBe('ambiguous-result')
  })

  it('builds an invalid field for a rejected candidate', () => {
    const result = invalidField('Кандидат отклонён проверкой')

    expect(result.status).toBe('invalid')
    expect(result.value).toBeNull()
    expect(result.reasonCode).toBe('invalid-candidate')
  })

  it('builds an error field for a thrown extractor', () => {
    const result = extractorFailureField('Экстрактор упал')

    expect(result.status).toBe('error')
    expect(result.value).toBeNull()
    expect(result.reasonCode).toBe('extractor-failure')
  })

  it('distinguishes an upstream stage failure from a thrown extractor', () => {
    const upstream = upstreamFailureField('Предшествующий этап завершился ошибкой')
    const extractor = extractorFailureField('Экстрактор упал')

    expect(upstream.status).toBe('error')
    expect(upstream.value).toBeNull()
    expect(upstream.reasonCode).toBe('upstream-stage-failure')
    expect(upstream.reasonCode).not.toBe(extractor.reasonCode)
  })

  it('records no evidence for an upstream stage failure', () => {
    const result = upstreamFailureField('Предшествующий этап завершился ошибкой')

    expect(result.evidence).toEqual([])
    expect(result.warnings).toEqual([])
  })

  it('accepts an explicit unsuccessful status with its reason', () => {
    const result = unsuccessfulField('invalid', 'invalid-candidate', 'Отклонено', {
      warnings: [{ code: 'match-score-is-similarity', message: 'Это сходство подписи' }],
    })

    expect(result.status).toBe('invalid')
    expect(result.reasonCode).toBe('invalid-candidate')
    expect(result.warnings).toHaveLength(1)
  })
})

describe('field result independence', () => {
  it('returns a fresh object on every call', () => {
    const first = notFoundField('Причина')
    const second = notFoundField('Причина')

    expect(first).not.toBe(second)
    expect(first).toEqual(second)
  })

  it('copies the evidence and warning arrays so a result owns them', () => {
    const warnings = [{ code: 'source-geometry-unavailable' as const, message: 'Нет геометрии' }]
    const sourceEvidence = [evidence]
    const result = extractedField('Значение', { warnings, evidence: sourceEvidence })

    expect(result.warnings).not.toBe(warnings)
    expect(result.evidence).not.toBe(sourceEvidence)
    expect(result.warnings).toEqual(warnings)
    expect(result.evidence).toEqual(sourceEvidence)
  })
})

describe('field result evidence honesty', () => {
  it('represents missing geometry with an explicit unavailable precision', () => {
    const unavailable: FieldEvidence = {
      section: 'medicalHistory',
      lineOrders: [],
      blockIds: [],
      geometry: null,
      precision: 'unavailable',
    }

    expect(unavailable.geometry).toBeNull()
    expect(unavailable.precision).toBe('unavailable')
  })

  it('warns that a caption match score is a similarity, not an extraction confidence', () => {
    const result = extractedField('Пароксизмальная', {
      warnings: [
        {
          code: 'match-score-is-similarity',
          message: 'Оценка совпадения подписи не является достоверностью извлечения',
        },
      ],
    })

    expect(result.warnings.map((warning) => warning.code)).toContain('match-score-is-similarity')
  })

  it('warns honestly when an OCR confidence is unavailable', () => {
    const result = notFoundField('Значение не найдено', {
      warnings: [{ code: 'ocr-confidence-unavailable', message: 'Достоверность OCR недоступна' }],
    })

    expect(result.warnings.map((warning) => warning.code)).toContain('ocr-confidence-unavailable')
  })
})

describe('field result type invariants', () => {
  it('narrows the union on the status', () => {
    const buildResult = (): FieldResult<string> => extractedField('Значение')
    const result = buildResult()

    if (result.status === 'extracted') {
      expect(result.value).toBe('Значение')
    } else {
      expect(result.value).toBeNull()
      expect(result.reasonCode.length).toBeGreaterThan(0)
    }
  })

  it('rejects an extracted field without a value at the type level', () => {
    // @ts-expect-error an extracted field must carry a value of type T
    const missingValue: FieldResult<string> = {
      status: 'extracted',
      value: null,
      warnings: [],
      evidence: [],
    }
    void missingValue
  })

  it('rejects an unsuccessful field that carries a value at the type level', () => {
    // @ts-expect-error an unsuccessful field must carry a null value
    const failedWithValue: FieldResult<string> = {
      status: 'not_found',
      value: 'Значение',
      reasonCode: 'value-not-found',
      message: 'Не найдено',
      warnings: [],
      evidence: [],
    }
    void failedWithValue
  })
})
