import { afterEach, describe, expect, it, vi } from 'vitest'

import { createOCRWorker } from '../../../apps/ocr-reader/src/infrastructure/workers/createOCRWorker.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('reader createOCRWorker', () => {
  it('creates a module worker pointing at the reader worker entry', () => {
    const worker = {} as Worker
    const workerFactory = vi.fn(() => worker)

    const created = createOCRWorker({ workerFactory, name: 'custom-name' })

    expect(created).toBe(worker)
    expect(workerFactory).toHaveBeenCalledTimes(1)
    const [url, options] = workerFactory.mock.calls[0] as unknown as [URL, WorkerOptions]
    expect(url.pathname.endsWith('/ocr.worker.ts')).toBe(true)
    expect(options).toEqual({ type: 'module', name: 'custom-name' })
  })

  it('uses the browser Worker constructor by default', () => {
    const constructed: Array<{ url: URL; options: WorkerOptions }> = []
    class FakeWorker {
      constructor(url: URL, options: WorkerOptions) {
        constructed.push({ url, options })
      }
    }
    vi.stubGlobal('Worker', FakeWorker)

    const worker = createOCRWorker()

    expect(worker).toBeInstanceOf(FakeWorker)
    expect(constructed).toHaveLength(1)
    expect(constructed[0]?.url.pathname.endsWith('/ocr.worker.ts')).toBe(true)
    expect(constructed[0]?.options).toEqual({ type: 'module', name: 'ocr-worker' })
  })

  it('derives the worker name from the engine identifier', () => {
    const worker = {} as Worker
    const workerFactory = vi.fn(() => worker)

    createOCRWorker({ workerFactory, engineId: 'paddleocr' })

    const [, options] = workerFactory.mock.calls[0] as unknown as [URL, WorkerOptions]
    expect(options).toEqual({ type: 'module', name: 'ocr-worker-paddleocr' })
  })
})
