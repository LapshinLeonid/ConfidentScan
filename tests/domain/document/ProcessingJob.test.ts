import { describe, expect, it } from 'vitest'

import type { Document } from '@/domain/document/Document.ts'
import {
  isProcessingJob,
  isProcessingJobResult,
  isProcessingJobResultStatus,
  isProcessingJobStatus,
  PROCESSING_JOB_RESULT_STATUSES,
  PROCESSING_JOB_STATUSES,
  summarizeProcessingJob,
  type ProcessingJobResult,
} from '@/domain/document/ProcessingJob.ts'
import type { ExtractionResult } from '@/domain/extraction/ExtractionResult.ts'
import { makeExtractionResult } from '../../helpers/extractionResultFixtures.ts'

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
  status: 'uploaded',
}

const extraction: ExtractionResult = makeExtractionResult({
  fullName: 'Иванов Иван Иванович',
  inpatientDays: 7,
})

describe('PROCESSING_JOB_STATUSES', () => {
  it('exposes the documented job statuses', () => {
    expect(PROCESSING_JOB_STATUSES).toEqual(['pending', 'processing', 'completed', 'failed'])
  })
})

describe('PROCESSING_JOB_RESULT_STATUSES', () => {
  it('exposes the documented result statuses', () => {
    expect(PROCESSING_JOB_RESULT_STATUSES).toEqual(['completed', 'failed'])
  })
})

describe('isProcessingJobStatus', () => {
  it.each(PROCESSING_JOB_STATUSES)('accepts the known status %s', (status) => {
    expect(isProcessingJobStatus(status)).toBe(true)
  })

  it('rejects an unknown status', () => {
    expect(isProcessingJobStatus('recognizing')).toBe(false)
  })

  it('rejects values that are not strings', () => {
    expect(isProcessingJobStatus(undefined)).toBe(false)
    expect(isProcessingJobStatus(null)).toBe(false)
    expect(isProcessingJobStatus(1)).toBe(false)
  })
})

describe('isProcessingJobResultStatus', () => {
  it.each(PROCESSING_JOB_RESULT_STATUSES)('accepts the known status %s', (status) => {
    expect(isProcessingJobResultStatus(status)).toBe(true)
  })

  it('rejects an unknown status', () => {
    expect(isProcessingJobResultStatus('pending')).toBe(false)
  })
})

describe('isProcessingJobResult', () => {
  it('accepts a completed result', () => {
    expect(
      isProcessingJobResult({
        documentId: 'doc-1',
        status: 'completed',
        extractionResult: extraction,
      }),
    ).toBe(true)
  })

  it('accepts a failed result', () => {
    expect(
      isProcessingJobResult({ documentId: 'doc-1', status: 'failed', errorMessage: 'boom' }),
    ).toBe(true)
  })

  it('rejects a missing document identifier', () => {
    expect(isProcessingJobResult({ status: 'completed' })).toBe(false)
  })

  it('rejects an unknown status', () => {
    expect(isProcessingJobResult({ documentId: 'doc-1', status: 'pending' })).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isProcessingJobResult(undefined)).toBe(false)
    expect(isProcessingJobResult(null)).toBe(false)
    expect(isProcessingJobResult('doc-1')).toBe(false)
  })
})

describe('isProcessingJob', () => {
  it('accepts an empty pending job', () => {
    expect(isProcessingJob({ id: 'job-1', documents: [], status: 'pending', results: [] })).toBe(
      true,
    )
  })

  it('accepts a job with documents and results', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [document],
        status: 'completed',
        results: [{ documentId: 'doc-1', status: 'completed' }],
      }),
    ).toBe(true)
  })

  it('rejects a job with an invalid result', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [],
        status: 'completed',
        results: [{ documentId: 'doc-1' }],
      }),
    ).toBe(false)
  })

  it('accepts a failed job that carries a reason', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [],
        status: 'failed',
        results: [],
        errorMessage: 'engine unavailable',
      }),
    ).toBe(true)
  })

  it('rejects a job whose reason is not a string', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [],
        status: 'failed',
        results: [],
        errorMessage: 42,
      }),
    ).toBe(false)
  })

  it('rejects a non-array documents field', () => {
    expect(isProcessingJob({ id: 'job-1', documents: null, status: 'pending', results: [] })).toBe(
      false,
    )
  })

  it('accepts a job that records the preprocessing mode', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [],
        status: 'completed',
        results: [],
        preprocessingEnabled: false,
      }),
    ).toBe(true)
  })

  it('rejects a job whose preprocessing mode is not a boolean', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [],
        status: 'completed',
        results: [],
        preprocessingEnabled: 'yes',
      }),
    ).toBe(false)
  })

  it('accepts a job that records the layout mode', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [],
        status: 'completed',
        results: [],
        layoutMode: 'tesseract',
      }),
    ).toBe(true)
  })

  it('rejects a job whose layout mode is not a known mode', () => {
    expect(
      isProcessingJob({
        id: 'job-1',
        documents: [],
        status: 'completed',
        results: [],
        layoutMode: 'native',
      }),
    ).toBe(false)
  })

  it('rejects values that are not objects', () => {
    expect(isProcessingJob(undefined)).toBe(false)
    expect(isProcessingJob(null)).toBe(false)
    expect(isProcessingJob([])).toBe(false)
  })
})

describe('summarizeProcessingJob', () => {
  it('returns zero counts for an empty result list', () => {
    expect(summarizeProcessingJob([])).toEqual({ total: 0, completed: 0, failed: 0 })
  })

  it('counts completed and failed results', () => {
    const results: readonly ProcessingJobResult[] = [
      { documentId: 'a', status: 'completed' },
      { documentId: 'b', status: 'failed', errorMessage: 'boom' },
      { documentId: 'c', status: 'completed' },
    ]

    expect(summarizeProcessingJob(results)).toEqual({ total: 3, completed: 2, failed: 1 })
  })

  it('does not mutate its input', () => {
    const results: readonly ProcessingJobResult[] = [{ documentId: 'a', status: 'failed' }]
    const snapshot = [...results]

    summarizeProcessingJob(results)

    expect(results).toEqual(snapshot)
  })
})
