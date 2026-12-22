import { describe, expect, it } from 'vitest'

import type {
  OCRDocumentBlockBinding,
  OCRLineSliceRequest,
  OCRLineSliceResult,
  OCRRecognitionAlignmentStep,
} from '@confidentscan/ocr-core'

import {
  DIAGNOSIS_LINE_RETRY_MARGIN_THICKNESS,
  DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION,
  runDiagnosisLineRetry,
  type DiagnosisLineRetryInput,
  type DiagnosisLineRetryRecord,
} from '../helpers/appBrowserModules.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import { observeLeadingIcdCode } from '@/application/services/AtrialFibrillationExtractor.ts'
import type { DiagnosisRecoveryProbeResult } from '@/application/services/AtrialFibrillationExtractor.ts'
import type { OCRDocument } from '@/domain/ocr/OCRDocument.ts'

const BLOCK_ID = 'block-0'
const HEADING_ID = 'block-heading'

const BLOCK_TEXT = 'Основное заболевание: 148 2 фибрилляция предсердий'

/** Build a trivial alignment where every UTF-16 unit is `stepPerChar` time steps. */
function alignmentFor(
  text: string,
  stepPerChar = 10,
): {
  readonly alignment: OCRRecognitionAlignmentStep[]
  readonly timeSteps: number
} {
  const alignment = Array.from({ length: text.length }, (_unused, index) => ({
    offset: index,
    length: 1,
    startStep: index * stepPerChar,
    endStepExclusive: (index + 1) * stepPerChar,
  }))
  return { alignment, timeSteps: text.length * stepPerChar }
}

/** Build a first-pass line binding for one block. */
function bindingFor(
  text: string,
  overrides: Partial<OCRDocumentBlockBinding['line']['geometry']> = {},
  stepPerChar = 10,
): OCRDocumentBlockBinding {
  const { alignment, timeSteps } = alignmentFor(text, stepPerChar)
  return {
    blockId: BLOCK_ID,
    line: {
      index: 0,
      text,
      confidence: 0.9,
      alignment,
      timeSteps,
      geometry: { x: 100, y: 200, width: 1200, height: 40, ...overrides },
    },
  }
}

/** Build a diagnosis section that points at the given body block. */
function diagnosisSection(bodyBlockIds: readonly string[] = [BLOCK_ID]): DocumentSection {
  return {
    type: 'diagnosis',
    title: 'Заключительный клинический диагноз',
    text: BLOCK_TEXT,
    bounds: { x: 100, y: 200, width: 1200, height: 40 },
    provenance: { headingBlockIds: [HEADING_ID], bodyBlockIds: [...bodyBlockIds] },
  }
}

/** Build a document whose single body block carries the damaged line. */
function documentFor(text = BLOCK_TEXT, blocks?: OCRDocument['blocks']): OCRDocument {
  return {
    imageWidth: 2000,
    imageHeight: 3000,
    text,
    blocks: blocks ?? [
      {
        id: BLOCK_ID,
        text,
        confidence: 0.9,
        bounds: { x: 100, y: 200, width: 1200, height: 40 },
      },
    ],
  }
}

/** Build a `candidate-only` recovery with the single expected pair. */
function recoveryFor(
  overrides: Partial<DiagnosisRecoveryProbeResult> = {},
): DiagnosisRecoveryProbeResult {
  return {
    status: 'candidate-only',
    reason: 'candidate-formed',
    strictOutcome: 'no-term',
    candidate: 'фибрилляция предсердий',
    matches: [
      {
        tokens: ['фибрилляция', 'предсердий'],
        stems: ['фибрилляц', 'предсерд'],
        distances: [1, 1],
        clauseIndex: 0,
      },
    ],
    codeEvidence: 'normalizable-i48',
    ...overrides,
  }
}

/** Build the full input, letting a test override any part. */
function inputFor(overrides: Partial<DiagnosisLineRetryInput> = {}): DiagnosisLineRetryInput {
  const text = overrides.document?.text ?? BLOCK_TEXT
  return {
    sections: [diagnosisSection()],
    document: documentFor(text),
    standardValue: null,
    recovery: recoveryFor(),
    bindings: [bindingFor(text)],
    ...overrides,
  }
}

/** A slice result with sensible defaults. */
function sliceResult(
  request: OCRLineSliceRequest,
  overrides: Partial<OCRLineSliceResult> = {},
): OCRLineSliceResult {
  return {
    id: request.id,
    blockId: request.blockId,
    coordinateSpace: 'original-image',
    bounds: { x: 100, y: 200, width: 400, height: 40 },
    inputWidth: 320,
    inputHeight: 48,
    text: null,
    alignment: [],
    rotation: null,
    recognized: false,
    refused: false,
    inferenceAttempted: true,
    reason: 'no-text',
    ...overrides,
  }
}

/** Build a fake reader that records requests and answers from a table. */
function fakeReader(answers: Readonly<Record<string, Partial<OCRLineSliceResult>>>): {
  readonly reader: (
    requests: readonly OCRLineSliceRequest[],
  ) => Promise<readonly OCRLineSliceResult[]>
  readonly calls: OCRLineSliceRequest[][]
} {
  const calls: OCRLineSliceRequest[][] = []
  const reader = (
    requests: readonly OCRLineSliceRequest[],
  ): Promise<readonly OCRLineSliceResult[]> => {
    calls.push([...requests])
    return Promise.resolve(
      requests.map((request) =>
        sliceResult(request, { recognized: true, reason: null, ...answers[request.id] }),
      ),
    )
  }
  return { reader, calls }
}

/** Locate a substring in the fixture line, failing the test when it is absent. */
function at(text: string, needle: string): number {
  const index = text.indexOf(needle)
  expect(index).toBeGreaterThanOrEqual(0)
  return index
}

describe('observeLeadingIcdCode', () => {
  it('observes a canonical full code', () => {
    expect(observeLeadingIcdCode('I48.2 фибрилляция предсердий')).toEqual({
      status: 'observed-i48',
      code: 'I48.2',
    })
  })

  it('normalizes a damaged but recoverable full code', () => {
    expect(observeLeadingIcdCode('148 2 фибрилляция предсердий')).toEqual({
      status: 'normalizable-i48',
      code: 'I48.2',
    })
  })

  it('observes a full code behind a recognized service label', () => {
    expect(observeLeadingIcdCode('Основное заболевание: I48.2 фибрилляция')).toEqual({
      status: 'observed-i48',
      code: 'I48.2',
    })
  })

  it('does not truncate a longer sequence with an extra digit', () => {
    expect(observeLeadingIcdCode('I48.21 фибрилляция')).toEqual({
      status: 'unresolved',
      code: null,
    })
  })

  it('does not truncate a longer sequence with an extra dot', () => {
    expect(observeLeadingIcdCode('I48.2.0 фибрилляция')).toEqual({
      status: 'unresolved',
      code: null,
    })
  })

  it('does not truncate a code continued by a digit-like homoglyph', () => {
    expect(observeLeadingIcdCode('I48.2З фибрилляция')).toEqual({
      status: 'unresolved',
      code: null,
    })
  })

  it('distinguishes an incomplete code', () => {
    expect(observeLeadingIcdCode('I48 фибрилляция')).toEqual({ status: 'unresolved', code: null })
  })

  it('distinguishes a complete foreign code', () => {
    expect(observeLeadingIcdCode('I10.9 гипертоническая болезнь')).toEqual({
      status: 'other-complete-code',
      code: 'I10.9',
    })
  })

  it('reports an absent code', () => {
    expect(observeLeadingIcdCode('фибрилляция предсердий')).toEqual({
      status: 'absent',
      code: null,
    })
  })
})

describe('runDiagnosisLineRetry guard', () => {
  it('refuses without cropping when the ordinary value is present', async () => {
    const { reader, calls } = fakeReader({})
    const record = await runDiagnosisLineRetry(inputFor({ standardValue: 'I48.2 ...' }), reader)

    expect(record.status).toBe('not-applicable')
    expect(record.reason).toBe('strict-value-present')
    expect(calls).toHaveLength(0)
    expect(record.requestedCount).toBe(0)
  })

  it('refuses when the recovery is not candidate-only', async () => {
    const { reader } = fakeReader({})
    const record = await runDiagnosisLineRetry(
      inputFor({ recovery: recoveryFor({ status: 'ambiguous', reason: 'competing-spans' }) }),
      reader,
    )

    expect(record.status).toBe('not-applicable')
    expect(record.reason).toBe('recovery-not-candidate-only')
  })

  it('refuses when provenance is lost', async () => {
    const { reader } = fakeReader({})
    const section: DocumentSection = {
      type: 'diagnosis',
      title: 'Заключительный клинический диагноз',
      text: BLOCK_TEXT,
      bounds: { x: 0, y: 0, width: 10, height: 10 },
    }
    const record = await runDiagnosisLineRetry(inputFor({ sections: [section] }), reader)

    expect(record.status).toBe('not-applicable')
    expect(record.reason).toBe('missing-provenance')
  })

  it('refuses when several body blocks carry the pair', async () => {
    const { reader } = fakeReader({})
    const blocks: OCRDocument['blocks'] = [
      {
        id: BLOCK_ID,
        text: BLOCK_TEXT,
        bounds: { x: 100, y: 200, width: 1200, height: 40 },
      },
      {
        id: 'block-1',
        text: 'фибрилляция предсердий',
        bounds: { x: 100, y: 260, width: 400, height: 40 },
      },
    ]
    const record = await runDiagnosisLineRetry(
      inputFor({
        sections: [diagnosisSection([BLOCK_ID, 'block-1'])],
        document: documentFor(BLOCK_TEXT, blocks),
      }),
      reader,
    )

    expect(record.status).toBe('skipped')
    expect(record.reason).toBe('multiple-source-blocks')
  })
})

describe('runDiagnosisLineRetry plan', () => {
  it('runs three fragments for a unique synthetic candidate', async () => {
    const { reader, calls } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { text: '148 2 фибрилляция предсердий' },
      'code-prefix': { text: '148 2 фибрилляция' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)

    expect(record.status).toBe('completed')
    expect(record.schemaVersion).toBe(DIAGNOSIS_LINE_RETRY_SCHEMA_VERSION)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.map((request) => request.id)).toEqual([
      'full-line',
      'diagnosis-body',
      'code-prefix',
    ])
    expect(record.requestedCount).toBe(3)
    expect(record.inferenceCount).toBe(3)
    expect(record.skippedCount).toBe(0)
    expect(record.variants.map((variant) => variant.status)).toEqual([
      'recognized',
      'recognized',
      'recognized',
    ])
    expect(record.selectedBlockId).toBe(BLOCK_ID)
    expect(record.firstPassOutcome).toBe('no-term')
  })

  it('derives the split boundaries from the CTC alignment, not the text length', async () => {
    const { reader, calls } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { text: '148 2 фибрилляция предсердий' },
      'code-prefix': { text: '148 2 фибрилляция' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const requests = calls[0] ?? []
    const body = requests.find((request) => request.id === 'diagnosis-body')
    const prefix = requests.find((request) => request.id === 'code-prefix')

    const startOffset = at(BLOCK_TEXT, '148')
    const pairEnd = at(BLOCK_TEXT, 'предсердий') + 'предсердий'.length
    const thirdTokenEnd = at(BLOCK_TEXT, 'фибрилляция') + 'фибрилляция'.length
    const margin = (DIAGNOSIS_LINE_RETRY_MARGIN_THICKNESS * 40) / 1200

    expect(record.margin).toBeCloseTo(margin, 10)
    expect(body?.start).toBeCloseTo(Math.max(0, startOffset / BLOCK_TEXT.length - margin), 10)
    expect(body?.end).toBeCloseTo(Math.min(1, pairEnd / BLOCK_TEXT.length + margin), 10)
    expect(prefix?.end).toBeCloseTo(Math.min(1, thirdTokenEnd / BLOCK_TEXT.length + margin), 10)
    expect(prefix?.end).toBeLessThan(body?.end ?? 0)
  })

  it('reports complete evidence when a phrase and a full code are read together', async () => {
    const { reader } = fakeReader({
      'full-line': { text: 'I48.2 фибрилляция предсердий' },
      'diagnosis-body': { text: 'I48.2 фибрилляция предсердий' },
      'code-prefix': { text: 'I48.2 фибрилляция' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const fullLine = record.variants.find((variant) => variant.id === 'full-line')

    expect(fullLine?.evidence).toBe('complete')
    expect(fullLine?.observedCodeStatus).toBe('observed-i48')
    expect(fullLine?.strictDiagnosticValue).toContain('фибрилляция предсердий')
    expect(record.disagreement).toBe(false)
  })

  it('keeps a strictly recognized phrase without a code as partial evidence', async () => {
    const { reader } = fakeReader({
      'full-line': { text: 'фибрилляция предсердий' },
      'diagnosis-body': { text: 'фибрилляция предсердий' },
      'code-prefix': { text: 'фибрилляция' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')

    expect(body?.strictDiagnosticValue).not.toBeNull()
    expect(body?.observedCodeStatus).toBe('absent')
    expect(body?.evidence).toBe('partial')
  })

  it('reports complete evidence for a normalizable full code matched by the phrase', async () => {
    const { reader } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { text: '148 2 фибрилляция предсердий' },
      'code-prefix': { text: '148 2' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const fullLine = record.variants.find((variant) => variant.id === 'full-line')

    expect(fullLine?.observedCodeStatus).toBe('normalizable-i48')
    expect(fullLine?.observedCode).toBe('I48.2')
    expect(fullLine?.evidence).toBe('complete')
  })

  it('keeps evidence partial when the full code and the strict phrase come from different clauses', async () => {
    const { reader } = fakeReader({
      'full-line': { text: 'I48.2 гипертоническая болезнь; фибрилляция предсердий' },
      'diagnosis-body': { text: 'I48.2 гипертоническая болезнь; фибрилляция предсердий' },
      'code-prefix': { text: 'I48.2' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const fullLine = record.variants.find((variant) => variant.id === 'full-line')

    expect(fullLine?.observedCode).toBe('I48.2')
    expect(fullLine?.strictDiagnosticValue).not.toBeNull()
    expect(fullLine?.evidence).toBe('partial')
  })

  it('keeps evidence partial when the strict phrase carries a different I48 code', async () => {
    const { reader } = fakeReader({
      'full-line': { text: 'I48.2 гипертоническая болезнь; I48.0 фибрилляция предсердий' },
      'diagnosis-body': { text: 'I48.2 гипертоническая болезнь; I48.0 фибрилляция предсердий' },
      'code-prefix': { text: 'I48.2' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const fullLine = record.variants.find((variant) => variant.id === 'full-line')

    expect(fullLine?.observedCode).toBe('I48.2')
    expect(fullLine?.evidence).toBe('partial')
  })

  it('keeps a code from another fragment and a phrase as separate partial evidence', async () => {
    const { reader } = fakeReader({
      'full-line': { text: 'фибрилляция предсердий' },
      'diagnosis-body': { text: 'фибрилляция предсердий' },
      'code-prefix': { text: 'I48.2' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')
    const prefix = record.variants.find((variant) => variant.id === 'code-prefix')

    expect(body?.evidence).toBe('partial')
    expect(prefix?.evidence).toBe('partial')
    expect(prefix?.strictDiagnosticValue).toBeNull()
    expect(prefix?.observedCode).toBe('I48.2')
  })

  it('flags disagreement instead of picking the best code', async () => {
    const { reader } = fakeReader({
      'full-line': { text: 'I48.2 фибрилляция предсердий' },
      'diagnosis-body': { text: 'I10.9 фибрилляция предсердий' },
      'code-prefix': { text: 'I48.2' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)

    expect(record.disagreement).toBe(true)
  })

  it('records a failed crop without inventing evidence', async () => {
    const { reader } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { recognized: false, text: null, reason: 'no-text' },
      'code-prefix': { text: '148 2 фибрилляция' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')

    expect(record.status).toBe('completed')
    expect(body?.status).toBe('failed')
    expect(body?.reason).toBe('crop-failed')
    expect(body?.evidence).toBe('none')
    // A failure after the model call keeps the geometry and the raster size the
    // reader provided and is still counted as one attempted inference.
    expect(body?.inferenceAttempted).toBe(true)
    expect(body?.inputWidth).toBe(320)
    expect(body?.inputHeight).toBe(48)
    expect(record.inferenceCount).toBe(3)
  })

  it('marks a refused request as refused without spending a new inference', async () => {
    const { reader } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': {
        recognized: false,
        text: null,
        refused: true,
        inferenceAttempted: false,
        inputWidth: 0,
        inputHeight: 0,
        bounds: null,
        rotation: null,
        reason: 'the additional recognition budget is exhausted',
      },
      'code-prefix': { text: '148 2 фибрилляция' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')

    expect(record.status).toBe('completed')
    expect(body?.status).toBe('refused')
    expect(body?.reason).toBe('crop-refused')
    expect(body?.inferenceAttempted).toBe(false)
    // A refusal is not a measured inference, so the counts differ on purpose.
    expect(record.requestedCount).toBe(3)
    expect(record.inferenceCount).toBe(2)
  })

  it('records the coordinate space and inference flag of a recognized variant', async () => {
    const { reader } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { text: '148 2 фибрилляция предсердий' },
      'code-prefix': { text: '148 2 фибрилляция' },
    })

    const record = await runDiagnosisLineRetry(inputFor(), reader)
    const fullLine = record.variants.find((variant) => variant.id === 'full-line')

    expect(fullLine?.coordinateSpace).toBe('original-image')
    expect(fullLine?.inferenceAttempted).toBe(true)
  })

  it('reports a technical error when the reader omits a request result', async () => {
    const reader = (requests: readonly OCRLineSliceRequest[]) =>
      Promise.resolve(
        requests
          .filter((request) => request.id !== 'diagnosis-body')
          .map((request) => sliceResult(request, { recognized: true, reason: null })),
      )

    const record = await runDiagnosisLineRetry(inputFor(), reader)

    expect(record.status).toBe('error')
    expect(record.reason).toBe('error')
    expect(record.inferenceCount).toBeNull()
  })

  it('reports a technical error when the reader repeats a result id', async () => {
    const reader = (requests: readonly OCRLineSliceRequest[]) => {
      const first = requests[0]
      if (first === undefined) {
        return Promise.resolve([])
      }
      return Promise.resolve([
        sliceResult(first, { recognized: true, reason: null }),
        sliceResult(first, { recognized: true, reason: null }),
      ])
    }

    const record = await runDiagnosisLineRetry(inputFor(), reader)

    expect(record.status).toBe('error')
    expect(record.inferenceCount).toBeNull()
  })

  it('reports a technical error when a result is attributed to another block', async () => {
    const reader = (requests: readonly OCRLineSliceRequest[]) =>
      Promise.resolve(
        requests.map((request) =>
          sliceResult(request, {
            recognized: true,
            reason: null,
            blockId: request.blockId === BLOCK_ID ? 'block-99' : request.blockId,
          }),
        ),
      )

    const record = await runDiagnosisLineRetry(inputFor(), reader)

    expect(record.status).toBe('error')
    expect(record.inferenceCount).toBeNull()
  })

  it('marks an identical interval as a duplicate without a second inference', async () => {
    const text = 'Основное заболевание: фибрилляция предсердий пароксизмальная'
    const { reader, calls } = fakeReader({
      'full-line': { text: 'фибрилляция предсердий пароксизмальная' },
      'diagnosis-body': { text: 'фибрилляция предсердий' },
    })

    const record = await runDiagnosisLineRetry(
      inputFor({
        sections: [diagnosisSection()],
        document: documentFor(text),
        bindings: [bindingFor(text)],
      }),
      reader,
    )
    const prefix = record.variants.find((variant) => variant.id === 'code-prefix')

    expect(calls[0]?.map((request) => request.id)).toEqual(['full-line', 'diagnosis-body'])
    expect(prefix?.status).toBe('duplicate')
    expect(prefix?.reason).toBe('duplicate-interval')
    expect(prefix?.rawText).toBe('фибрилляция предсердий')
    // A duplicate never spends a second inference.
    expect(prefix?.inferenceAttempted).toBe(false)
    expect(record.requestedCount).toBe(2)
    expect(record.inferenceCount).toBe(2)
    expect(record.skippedCount).toBe(1)
  })

  it('runs one inference when the clamped body interval equals the full line', async () => {
    const { reader, calls } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
    })
    const binding = bindingFor(BLOCK_TEXT, { height: 4000 })

    const record = await runDiagnosisLineRetry(inputFor({ bindings: [binding] }), reader)
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')
    const prefix = record.variants.find((variant) => variant.id === 'code-prefix')

    expect(calls[0]?.map((request) => request.id)).toEqual(['full-line'])
    expect(body?.status).toBe('duplicate')
    expect(body?.reason).toBe('duplicate-interval')
    expect(body?.rawText).toBe('148 2 фибрилляция предсердий')
    expect(prefix?.status).toBe('duplicate')
    expect(record.requestedCount).toBe(1)
    expect(record.inferenceCount).toBe(1)
    expect(record.skippedCount).toBe(2)
  })
})

describe('runDiagnosisLineRetry skips', () => {
  it('keeps only the full-line repeat when the split alignment is missing', async () => {
    const text = BLOCK_TEXT
    const { reader, calls } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
    })
    const binding: OCRDocumentBlockBinding = {
      blockId: BLOCK_ID,
      line: {
        index: 0,
        text,
        alignment: [],
        timeSteps: 0,
        geometry: { x: 100, y: 200, width: 1200, height: 40 },
      },
    }

    const record = await runDiagnosisLineRetry(inputFor({ bindings: [binding] }), reader)
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')
    const prefix = record.variants.find((variant) => variant.id === 'code-prefix')

    expect(calls).toHaveLength(1)
    expect(calls[0]?.map((request) => request.id)).toEqual(['full-line'])
    expect(body?.status).toBe('skipped')
    expect(body?.reason).toBe('missing-alignment')
    expect(prefix?.reason).toBe('missing-alignment')
  })

  it('skips the split variants when the separator is absent', async () => {
    const text = 'Основное заболевание 148 2 фибрилляция предсердий'
    const { reader, calls } = fakeReader({ 'full-line': { text: '148 2 фибрилляция предсердий' } })

    const record = await runDiagnosisLineRetry(
      inputFor({ document: documentFor(text), bindings: [bindingFor(text)] }),
      reader,
    )
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')

    expect(calls[0]?.map((request) => request.id)).toEqual(['full-line'])
    expect(body?.reason).toBe('separator-absent')
  })

  it('never guesses an ambiguous separator', async () => {
    const text = 'Диагноз: основное: 148 2 фибрилляция предсердий'
    const { reader, calls } = fakeReader({ 'full-line': { text: '148 2 фибрилляция предсердий' } })

    const record = await runDiagnosisLineRetry(
      inputFor({ document: documentFor(text), bindings: [bindingFor(text)] }),
      reader,
    )
    const prefix = record.variants.find((variant) => variant.id === 'code-prefix')

    expect(calls[0]?.map((request) => request.id)).toEqual(['full-line'])
    expect(prefix?.reason).toBe('separator-ambiguous')
  })

  it('skips the code prefix when there are too few tokens', async () => {
    const text = 'Основное заболевание: фибрилляция предсердий'
    const { reader, calls } = fakeReader({
      'full-line': { text: 'фибрилляция предсердий' },
      'diagnosis-body': { text: 'фибрилляция предсердий' },
    })

    const record = await runDiagnosisLineRetry(
      inputFor({ document: documentFor(text), bindings: [bindingFor(text)] }),
      reader,
    )
    const prefix = record.variants.find((variant) => variant.id === 'code-prefix')

    expect(calls[0]?.map((request) => request.id)).toEqual(['full-line', 'diagnosis-body'])
    expect(prefix?.reason).toBe('insufficient-tokens')
  })

  it('skips the split when the alignment omits the first glyph after the separator', async () => {
    const text = 'Основное заболевание: 148 2 фибрилляция предсердий'
    const firstGlyph = at(text, '148')
    const { alignment, timeSteps } = alignmentFor(text)
    const broken = alignment.filter((step) => step.offset !== firstGlyph)
    const binding: OCRDocumentBlockBinding = {
      blockId: BLOCK_ID,
      line: {
        index: 0,
        text,
        alignment: broken,
        timeSteps,
        geometry: { x: 100, y: 200, width: 1200, height: 40 },
      },
    }
    const { reader, calls } = fakeReader({ 'full-line': { text: '148 2 фибрилляция предсердий' } })

    const record = await runDiagnosisLineRetry(
      inputFor({ document: documentFor(text), bindings: [binding] }),
      reader,
    )
    const body = record.variants.find((variant) => variant.id === 'diagnosis-body')
    const prefix = record.variants.find((variant) => variant.id === 'code-prefix')

    expect(calls[0]?.map((request) => request.id)).toEqual(['full-line'])
    expect(body?.status).toBe('skipped')
    expect(body?.reason).toBe('missing-alignment')
    expect(prefix?.status).toBe('skipped')
    expect(prefix?.reason).toBe('missing-alignment')
  })
})

describe('runDiagnosisLineRetry geometry', () => {
  it('uses the oriented thickness for the margin of a rotated line', async () => {
    const { reader } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { text: '148 2 фибрилляция предсердий' },
      'code-prefix': { text: '148 2 фибрилляция' },
    })
    const binding = bindingFor(BLOCK_TEXT, {
      rotated: true,
      rotation: { angle: 0.1, length: 1200, thickness: 60 },
    })
    const document = documentFor(BLOCK_TEXT, [
      {
        id: BLOCK_ID,
        text: BLOCK_TEXT,
        confidence: 0.9,
        bounds: { x: 100, y: 200, width: 1200, height: 60 },
        rotation: { angle: 0.1, length: 1200, thickness: 60 },
      },
    ])

    const record = await runDiagnosisLineRetry(inputFor({ bindings: [binding], document }), reader)

    // The source geometry is taken from the mapped original-image block.
    expect(record.sourceGeometry?.coordinateSpace).toBe('original-image')
    expect(record.sourceGeometry?.rotated).toBe(true)
    expect(record.sourceGeometry?.rotation?.thickness).toBe(60)
    // The margin keeps using the working-image binding extents as a fraction.
    expect(record.margin).toBeCloseTo((DIAGNOSIS_LINE_RETRY_MARGIN_THICKNESS * 60) / 1200, 10)
  })

  it('keeps the source geometry in original-image pixels when the working image is scaled', async () => {
    const { reader } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { text: '148 2 фибрилляция предсердий' },
      'code-prefix': { text: '148 2 фибрилляция' },
    })
    // The binding line is in working-image pixels, half the original scale.
    const binding = bindingFor(BLOCK_TEXT, { x: 50, y: 100, width: 600, height: 20 })
    // The mapped document block is the same line in original-image pixels.
    const document = documentFor(BLOCK_TEXT, [
      {
        id: BLOCK_ID,
        text: BLOCK_TEXT,
        confidence: 0.9,
        bounds: { x: 100, y: 200, width: 1200, height: 40 },
      },
    ])

    const record = await runDiagnosisLineRetry(inputFor({ bindings: [binding], document }), reader)

    expect(record.sourceGeometry).toMatchObject({
      coordinateSpace: 'original-image',
      x: 100,
      y: 200,
      width: 1200,
      height: 40,
    })
    // The interval and margin still come from the working-image binding.
    expect(record.margin).toBeCloseTo((DIAGNOSIS_LINE_RETRY_MARGIN_THICKNESS * 20) / 600, 10)
  })
})

describe('runDiagnosisLineRetry purity', () => {
  it('does not mutate its inputs', async () => {
    const input = inputFor()
    const snapshot = JSON.parse(JSON.stringify(input)) as DiagnosisLineRetryInput
    const { reader } = fakeReader({
      'full-line': { text: '148 2 фибрилляция предсердий' },
      'diagnosis-body': { text: '148 2 фибрилляция предсердий' },
      'code-prefix': { text: '148 2 фибрилляция' },
    })

    await runDiagnosisLineRetry(input, reader)

    expect(JSON.parse(JSON.stringify(input))).toEqual(snapshot)
  })

  it('reports an error status when the reader throws', async () => {
    const reader = (): Promise<readonly OCRLineSliceResult[]> => Promise.reject(new Error('boom'))
    const record: DiagnosisLineRetryRecord = await runDiagnosisLineRetry(inputFor(), reader)

    expect(record.status).toBe('error')
    expect(record.reason).toBe('error')
    // The reader threw, so the inference fact is unknown rather than a
    // fabricated zero.
    expect(record.inferenceCount).toBeNull()
  })
})
