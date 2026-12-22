import { describe, expect, it, vi } from 'vitest'

import type {
  OCRAdditionalCropReader,
  OCRAdditionalCropResult,
  OCRRecognitionLine,
} from '@confidentscan/ocr-core'

import {
  createDiagnosisPrefixRetryStrategy,
  isMedicalPrefixRetryEnrichment,
  type MedicalPrefixRetryEnrichment,
} from '@/domain/ocr/DiagnosisPrefixRetryStrategy.ts'

/** Build a trivial alignment where every UTF-16 unit is one confident step. */
const alignmentFor = (text: string) =>
  Array.from({ length: text.length }, (_unused, index) => ({
    offset: index,
    length: 1,
    startStep: index,
    endStepExclusive: index + 1,
    confidence: 0.95,
  }))

const LINE = 'Основное заболевание: 48 2 Персистирующая форма атипичного трепетания предсердий'
const CANONICAL = 'Основное заболевание: I48.2 Персистирующая форма трепетания предсердий'
const ORDINARY = 'Обычная строка документа'
const CROP_FIRST = 'Основное заболевание: I48 2 Персистирующая'
const CROP_SECOND = 'Основное заболевание: I48 2 Персистирующая форма'

/** Build a neutral first-pass line at the given reading-order index. */
const line = (index: number, text: string): OCRRecognitionLine => ({
  index,
  text,
  alignment: alignmentFor(text),
  timeSteps: text.length,
  geometry: { x: 100, y: 200, width: 1200, height: 30 },
})

/** Build a re-read crop result with the given identifier and text. */
const cropResult = (id: string, text: string | null): OCRAdditionalCropResult => ({
  id,
  bounds: { x: 100, y: 200, width: 300, height: 30 },
  inputWidth: 160,
  inputHeight: 48,
  text,
  alignment: text === null ? [] : alignmentFor(text),
  recognized: text !== null,
  reason: text === null ? 'the retry crop produced no text' : null,
})

/** Read the enrichment payload the strategy attached to a line, if any. */
const enrichmentOf = (
  results: readonly { readonly lineIndex: number; readonly evidence: unknown }[],
  lineIndex: number,
): MedicalPrefixRetryEnrichment | undefined => {
  const result = results.find((entry) => entry.lineIndex === lineIndex)
  return result && isMedicalPrefixRetryEnrichment(result.evidence) ? result.evidence : undefined
}

describe('createDiagnosisPrefixRetryStrategy', () => {
  it('leaves unrelated lines untouched and spends no crop', async () => {
    const recognizeCrops = vi.fn<OCRAdditionalCropReader>()
    const strategy = createDiagnosisPrefixRetryStrategy()

    const results = await strategy.apply({
      lines: [line(0, ORDINARY)],
      recognizeCrops,
    })

    expect(results).toEqual([])
    expect(recognizeCrops).not.toHaveBeenCalled()
  })

  it('reports the actual skip reason of a diagnosis-like line that does not qualify', async () => {
    const recognizeCrops = vi.fn<OCRAdditionalCropReader>()
    const strategy = createDiagnosisPrefixRetryStrategy()

    const results = await strategy.apply({
      lines: [line(0, CANONICAL)],
      recognizeCrops,
    })

    expect(enrichmentOf(results, 0)).toEqual({
      prefixRetrySkippedReason: 'the line does not open with an incomplete 48 prefix',
    })
    expect(recognizeCrops).not.toHaveBeenCalled()
  })

  it('re-reads two bounded crops and confirms the recovered code', async () => {
    const recognizeCrops = vi.fn<OCRAdditionalCropReader>((requests) =>
      Promise.resolve(
        requests.map((request) =>
          cropResult(request.id, request.id === 'first-word' ? CROP_FIRST : CROP_SECOND),
        ),
      ),
    )
    const strategy = createDiagnosisPrefixRetryStrategy()

    const results = await strategy.apply({
      lines: [line(0, LINE)],
      recognizeCrops,
    })

    expect(recognizeCrops).toHaveBeenCalledTimes(1)
    const requests = recognizeCrops.mock.calls[0]?.[0] ?? []
    expect(requests.map((request) => request.id)).toEqual(['first-word', 'second-word'])

    const enrichment = enrichmentOf(results, 0)
    expect(enrichment?.prefixRetry?.status).toBe('confirmed')
    expect(enrichment?.prefixRetry?.confirmedCode).toBe('I48 2')
    expect(enrichment?.prefixRetry?.crops).toHaveLength(2)
    // The evidence records the re-read bounds, in original-image pixels.
    expect(enrichment?.prefixRetry?.crops[0]?.bounds).toEqual({
      x: 100,
      y: 200,
      width: 300,
      height: 30,
    })
    expect(enrichment?.prefixRetry?.crops[0]?.leadingGlyphConfidence).toBeCloseTo(0.95)
  })

  it('attributes nothing when more than one block qualifies', async () => {
    const recognizeCrops = vi.fn<OCRAdditionalCropReader>()
    const strategy = createDiagnosisPrefixRetryStrategy()

    const results = await strategy.apply({
      lines: [line(0, LINE), line(1, LINE)],
      recognizeCrops,
    })

    expect(recognizeCrops).not.toHaveBeenCalled()
    for (const index of [0, 1]) {
      expect(enrichmentOf(results, index)).toEqual({
        prefixRetrySkippedReason: 'multiple qualifying diagnosis blocks; retry not attributed',
      })
    }
  })

  it('keeps the first-pass result when a re-read crop fails', async () => {
    const recognizeCrops = vi.fn<OCRAdditionalCropReader>((requests) =>
      Promise.resolve(requests.map((request) => cropResult(request.id, null))),
    )
    const strategy = createDiagnosisPrefixRetryStrategy()

    const results = await strategy.apply({
      lines: [line(0, LINE)],
      recognizeCrops,
    })

    const enrichment = enrichmentOf(results, 0)
    expect(enrichment?.prefixRetry?.status).toBe('rejected')
    expect(enrichment?.prefixRetry?.confirmedCode).toBeNull()
    expect(enrichment?.prefixRetry?.crops.every((crop) => !crop.recognized)).toBe(true)
  })

  it('restores the skip reason on candidates when the retry fails unexpectedly', async () => {
    const recognizeCrops = vi.fn<OCRAdditionalCropReader>(() =>
      Promise.reject(new Error('crop reader exploded')),
    )
    const reportWarning = vi.fn<(message: string) => void>()
    const strategy = createDiagnosisPrefixRetryStrategy()

    const results = await strategy.apply({
      lines: [line(0, LINE), line(1, ORDINARY)],
      recognizeCrops,
      reportWarning,
    })

    // The candidate keeps the first-pass result and the restored skip reason;
    // the raw recognition is never rewritten and no evidence is fabricated.
    expect(enrichmentOf(results, 0)).toEqual({
      prefixRetrySkippedReason: 'unexpected retry failure; first pass retained',
    })
    // An unrelated line receives no medical enrichment at all.
    expect(results.find((entry) => entry.lineIndex === 1)).toBeUndefined()
    // The failure is reported as a diagnostic warning without leaking text.
    expect(reportWarning).toHaveBeenCalledTimes(1)
    expect(reportWarning.mock.calls[0]?.[0]).toContain('unexpected retry failure')
  })
})

describe('isMedicalPrefixRetryEnrichment', () => {
  it('accepts an evidence payload and a skip reason payload', () => {
    expect(
      isMedicalPrefixRetryEnrichment({
        prefixRetry: { status: 'confirmed', reason: null, crops: [] },
      }),
    ).toBe(true)
    expect(
      isMedicalPrefixRetryEnrichment({ prefixRetrySkippedReason: 'the block is rotated' }),
    ).toBe(true)
  })

  it('rejects unrelated and malformed payloads', () => {
    expect(isMedicalPrefixRetryEnrichment(undefined)).toBe(false)
    expect(isMedicalPrefixRetryEnrichment(null)).toBe(false)
    expect(isMedicalPrefixRetryEnrichment('text')).toBe(false)
    expect(isMedicalPrefixRetryEnrichment({})).toBe(false)
    expect(isMedicalPrefixRetryEnrichment({ prefixRetry: { status: 'unknown', crops: [] } })).toBe(
      false,
    )
    expect(isMedicalPrefixRetryEnrichment({ prefixRetrySkippedReason: 7 })).toBe(false)
  })
})
