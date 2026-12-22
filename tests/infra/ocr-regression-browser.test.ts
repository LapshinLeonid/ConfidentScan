import { basename } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_PROCESSING_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DOCUMENT_TEST_ID,
  DOWNLOAD_TEST_ID,
  PAGE_READY_TEST_ID,
  PROCESSING_COMPLETED_ATTRIBUTE,
  PROCESSING_FAILED_ATTRIBUTE,
  PROCESSING_PHASE_ATTRIBUTE,
  PROCESSING_SUCCEEDED_ATTRIBUTE,
  PROCESSING_TOTAL_ATTRIBUTE,
  START_PROCESSING_TEST_ID,
  UploadStageError,
  buildUploadPlan,
  exitCodeForUploadError,
  isLocalRequest,
  runUploadStage,
  verifyUploadOrder,
} from '../../scripts/ocr-regression/browser.mjs'
import type {
  ChromiumLauncherLike,
  UploadNodeLike,
  UploadPlanEntry,
  UploadRequestLike,
} from '../../scripts/ocr-regression/browser.mjs'

interface RejectedFile {
  readonly name: string
  readonly code: string
}

interface ProcessingSnapshot {
  readonly phase: string
  readonly completedCount: number
  readonly totalCount: number
  readonly succeededCount: number
  readonly failedCount: number
}

interface FakeOptions {
  readonly launchError?: Error
  readonly gotoError?: Error
  readonly status?: number
  readonly missingSelectors?: readonly string[]
  readonly setInputFilesError?: Error
  readonly waitForFunctionError?: Error
  readonly clickError?: Error
  readonly downloadClickError?: Error
  readonly processingWaitError?: Error
  readonly downloadEventError?: Error
  readonly saveAsError?: Error
  readonly engineSelectError?: Error
  readonly engineStatusError?: Error
  readonly engineStatus?: string
  readonly perImageDurations?: readonly number[]
  readonly peakMemoryBytes?: number | null
  readonly evaluateError?: Error
  readonly checkError?: Error
  readonly processingSnapshot?: ProcessingSnapshot
  readonly rejectedFiles?: readonly RejectedFile[]
  readonly documentsAfterUpload?: readonly string[]
  readonly emitOnPage?: readonly string[]
  readonly emitOnContext?: readonly string[]
}

interface FakeState {
  readonly gotoUrls: string[]
  readonly gotoOptions: Array<{ waitUntil: string; timeout: number }>
  readonly selectorOptions: Array<{ state: string; timeout: number }>
  readonly functionOptions: Array<{ timeout: number }>
  readonly uploadSelectors: string[]
  readonly clickSelectors: string[]
  readonly selectOptions: Array<{ selector: string; value: string }>
  readonly checkSelectors: string[]
  evaluateCalls: number
  readonly uploadedBatches: string[][]
  readonly waitForEventCalls: string[]
  readonly savedDownloads: string[]
  browserClosed: boolean
}

/** Build a DOM node that answers attribute lookups from the given map. */
const attributeNode = (attributes: Readonly<Record<string, string>>): UploadNodeLike => ({
  getAttribute: (name: string): string | null => attributes[name] ?? null,
})

/**
 * Build a fake Chromium launcher that mimics the Playwright API surface used by
 * the upload stage. Its page echoes the uploaded files back in the same order
 * unless the test overrides the displayed documents or rejected entries.
 */
const createFakeLauncher = (
  options: FakeOptions = {},
): { launcher: ChromiumLauncherLike; state: FakeState } => {
  const state: FakeState = {
    gotoUrls: [],
    gotoOptions: [],
    selectorOptions: [],
    functionOptions: [],
    uploadSelectors: [],
    clickSelectors: [],
    selectOptions: [],
    checkSelectors: [],
    evaluateCalls: 0,
    uploadedBatches: [],
    waitForEventCalls: [],
    savedDownloads: [],
    browserClosed: false,
  }
  const pageListeners: Array<(request: UploadRequestLike) => void> = []
  const contextListeners: Array<(request: UploadRequestLike) => void> = []
  let files: string[] = []

  const emit = (
    listeners: readonly ((request: UploadRequestLike) => void)[],
    requestUrl: string,
  ): void => {
    for (const handler of listeners) {
      handler({ url: () => requestUrl })
    }
  }

  const page = {
    on: (_event: string, handler: (request: UploadRequestLike) => void): void => {
      pageListeners.push(handler)
    },
    goto: (
      url: string,
      gotoOptions: { waitUntil: string; timeout: number },
    ): { status: () => number } => {
      state.gotoUrls.push(url)
      state.gotoOptions.push(gotoOptions)
      for (const requestUrl of options.emitOnPage ?? []) {
        emit(pageListeners, requestUrl)
      }
      for (const requestUrl of options.emitOnContext ?? []) {
        emit(contextListeners, requestUrl)
      }
      if (options.gotoError !== undefined) {
        throw options.gotoError
      }
      return { status: () => options.status ?? 200 }
    },
    waitForSelector: (
      selector: string,
      selectorOptions: { state: string; timeout: number },
    ): void => {
      state.selectorOptions.push(selectorOptions)
      if (options.missingSelectors?.some((testId) => selector.includes(testId))) {
        throw new Error(`missing selector: ${selector}`)
      }
    },
    setInputFiles: (selector: string, paths: readonly string[]): void => {
      state.uploadSelectors.push(selector)
      state.uploadedBatches.push([...paths])
      if (options.setInputFilesError !== undefined) {
        throw options.setInputFilesError
      }
      files = [...paths]
    },
    selectOption: (selector: string, value: string): void => {
      state.selectOptions.push({ selector, value })
      if (options.engineSelectError !== undefined) {
        throw options.engineSelectError
      }
    },
    check: (selector: string): void => {
      state.checkSelectors.push(selector)
      if (options.checkError !== undefined) {
        throw options.checkError
      }
    },
    click: (selector: string): void => {
      state.clickSelectors.push(selector)
      if (selector.includes(DOWNLOAD_TEST_ID) && options.downloadClickError !== undefined) {
        throw options.downloadClickError
      }
      if (options.clickError !== undefined) {
        throw options.clickError
      }
    },
    waitForEvent: (event: string): Promise<{ saveAs: (path: string) => void }> => {
      state.waitForEventCalls.push(event)
      if (options.downloadEventError !== undefined) {
        return Promise.reject(options.downloadEventError)
      }
      return Promise.resolve({
        saveAs: (path: string): void => {
          state.savedDownloads.push(path)
          if (options.saveAsError !== undefined) {
            throw options.saveAsError
          }
        },
      })
    },
    waitForFunction: (_fn: unknown, arg: unknown, functionOptions: { timeout: number }): void => {
      state.functionOptions.push(functionOptions)
      const shape = (arg ?? {}) as Record<string, unknown>
      const isUploadWait = 'documentTestId' in shape
      const isEngineWait = 'attribute' in shape && 'ready' in shape
      const isProcessingWait = 'phaseAttribute' in shape
      if (isProcessingWait && options.processingWaitError !== undefined) {
        throw options.processingWaitError
      }
      if (isUploadWait && options.waitForFunctionError !== undefined) {
        throw options.waitForFunctionError
      }
      if (isEngineWait && options.engineStatusError !== undefined) {
        throw options.engineStatusError
      }
    },
    evaluate: (): unknown => {
      state.evaluateCalls += 1
      if (options.evaluateError !== undefined) {
        throw options.evaluateError
      }
      const snapshot = options.processingSnapshot ?? {
        phase: 'completed',
        completedCount: files.length,
        totalCount: files.length,
        succeededCount: files.length,
        failedCount: 0,
      }
      return Promise.resolve({
        perImageDurations: options.perImageDurations ?? files.map(() => 5),
        peakMemoryBytes: options.peakMemoryBytes ?? 1_000_000,
        snapshot,
        totalProcessingMs: 42,
      })
    },
    $$eval: (
      selector: string,
      pageFunction: (nodes: readonly UploadNodeLike[], arg?: unknown) => unknown,
      arg?: unknown,
    ): unknown => {
      if (selector.includes('batch-upload-rejected')) {
        const nodes = (options.rejectedFiles ?? []).map((file) =>
          attributeNode({ 'data-file-name': file.name, 'data-error-code': file.code }),
        )
        return pageFunction(nodes, arg)
      }
      if (selector.includes('processing-progress')) {
        const snapshot = options.processingSnapshot ?? {
          phase: 'completed',
          completedCount: files.length,
          totalCount: files.length,
          succeededCount: files.length,
          failedCount: 0,
        }
        const node = attributeNode({
          [PROCESSING_PHASE_ATTRIBUTE]: snapshot.phase,
          [PROCESSING_COMPLETED_ATTRIBUTE]: String(snapshot.completedCount),
          [PROCESSING_TOTAL_ATTRIBUTE]: String(snapshot.totalCount),
          [PROCESSING_SUCCEEDED_ATTRIBUTE]: String(snapshot.succeededCount),
          [PROCESSING_FAILED_ATTRIBUTE]: String(snapshot.failedCount),
        })
        return pageFunction([node], arg)
      }
      if (selector.includes('ocr-engine-status')) {
        const node = attributeNode({ 'data-status': options.engineStatus ?? 'ready' })
        return pageFunction([node], arg)
      }
      const names = options.documentsAfterUpload ?? files.map((path) => basename(path))
      const nodes = names.map((name) => attributeNode({ 'data-file-name': name }))
      return pageFunction(nodes, arg)
    },
  }

  const context = {
    on: (_event: string, handler: (request: UploadRequestLike) => void): void => {
      contextListeners.push(handler)
    },
    newPage: () => page,
  }
  const browser = {
    newContext: () => context,
    close: (): void => {
      state.browserClosed = true
    },
  }
  const launcher = {
    launch: () => {
      if (options.launchError !== undefined) {
        throw options.launchError
      }
      return browser
    },
  }

  return { launcher: launcher as unknown as ChromiumLauncherLike, state }
}

const plan: readonly UploadPlanEntry[] = [
  { file: 'a.jpg', path: '/data/images/a.jpg' },
  { file: 'b.png', path: '/data/images/b.png' },
]

/** Run an action and return the stable code of the error it raised. */
const codeOf = (action: () => unknown): string => {
  try {
    action()
  } catch (error) {
    if (error instanceof UploadStageError) {
      return error.code
    }
    throw error
  }
  throw new Error('expected the action to throw')
}

describe('scripts/ocr-regression/browser.mjs plan', () => {
  it('builds the upload plan in workbook order', () => {
    const built = buildUploadPlan({
      rows: [{ file: 'b.png' }, { file: 'a.jpg' }],
      imagesDir: '/data/images',
    })

    expect(built).toEqual([
      { file: 'b.png', path: '/data/images/b.png' },
      { file: 'a.jpg', path: '/data/images/a.jpg' },
    ])
  })
})

describe('scripts/ocr-regression/browser.mjs order verification', () => {
  it('accepts a matching order', () => {
    expect(() => verifyUploadOrder(['a.jpg', 'b.png'], ['a.jpg', 'b.png'])).not.toThrow()
  })

  it('rejects a reordered batch', () => {
    expect(codeOf(() => verifyUploadOrder(['a.jpg', 'b.png'], ['b.png', 'a.jpg']))).toBe(
      'order_mismatch',
    )
  })

  it('rejects a batch of a different size', () => {
    expect(codeOf(() => verifyUploadOrder(['a.jpg'], []))).toBe('order_mismatch')
  })
})

describe('scripts/ocr-regression/browser.mjs exit codes', () => {
  it('maps regressions to code 1', () => {
    expect(exitCodeForUploadError(new UploadStageError('order_mismatch', 'x'))).toBe(1)
    expect(exitCodeForUploadError(new UploadStageError('upload_rejected', 'x'))).toBe(1)
  })

  it('maps an invalid reference set to code 2', () => {
    expect(exitCodeForUploadError(new UploadStageError('dataset_rejected', 'x'))).toBe(2)
  })

  it('maps infrastructure failures to code 3', () => {
    expect(exitCodeForUploadError(new UploadStageError('browser_launch_failed', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('app_unreachable', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('selector_missing', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('upload_input_failed', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('external_resource', 'x'))).toBe(3)
  })
})

describe('scripts/ocr-regression/browser.mjs local resources', () => {
  it('accepts same-origin and in-memory requests', () => {
    expect(isLocalRequest('https://app.test/assets/worker.js', 'https://app.test')).toBe(true)
    expect(isLocalRequest('data:image/png;base64,AAAA', 'https://app.test')).toBe(true)
    expect(isLocalRequest('blob:https://app.test/1234', 'https://app.test')).toBe(true)
    expect(isLocalRequest('about:blank', 'https://app.test')).toBe(true)
  })

  it('rejects external requests', () => {
    expect(isLocalRequest('https://cdn.example.com/tesseract.wasm', 'https://app.test')).toBe(false)
    expect(isLocalRequest('https://other.test/asset', 'https://app.test')).toBe(false)
  })

  it('treats an unparseable URL as external', () => {
    expect(isLocalRequest('not a url', 'https://app.test')).toBe(false)
    expect(isLocalRequest('', 'https://app.test')).toBe(false)
  })
})

describe('scripts/ocr-regression/browser.mjs upload stage', () => {
  it('uploads the whole batch at once and returns the verified order', async () => {
    const { launcher, state } = createFakeLauncher()

    const result = await runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher })

    expect(state.gotoUrls).toEqual(['https://app.test'])
    expect(state.uploadSelectors).toEqual(['[data-testid="batch-upload-input"]'])
    expect(state.uploadedBatches).toEqual([['/data/images/a.jpg', '/data/images/b.png']])
    expect(state.clickSelectors).toEqual(['[data-testid="batch-start-processing"]'])
    expect(result.uploadedFiles).toEqual(['a.jpg', 'b.png'])
    expect(result.processedCount).toBe(2)
    expect(result.succeededCount).toBe(2)
    expect(result.failedCount).toBe(0)
    expect(state.browserClosed).toBe(true)
  })

  it('passes the built-in default timeout to the page when none is provided', async () => {
    const { launcher, state } = createFakeLauncher()

    await runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher })

    expect(state.gotoOptions).toEqual([
      { waitUntil: 'domcontentloaded', timeout: DEFAULT_TIMEOUT_MS },
    ])
    expect(state.selectorOptions).toEqual([
      { state: 'attached', timeout: DEFAULT_TIMEOUT_MS },
      { state: 'attached', timeout: DEFAULT_TIMEOUT_MS },
      { state: 'attached', timeout: DEFAULT_TIMEOUT_MS },
    ])
    expect(state.functionOptions).toEqual([
      { timeout: DEFAULT_TIMEOUT_MS },
      { timeout: DEFAULT_PROCESSING_TIMEOUT_MS },
    ])
  })

  it('passes an explicit timeout to the page', async () => {
    const { launcher, state } = createFakeLauncher()

    await runUploadStage({ appUrl: 'https://app.test', plan, timeoutMs: 1234, chromium: launcher })

    expect(state.gotoOptions).toEqual([{ waitUntil: 'domcontentloaded', timeout: 1234 }])
    expect(state.selectorOptions).toEqual([
      { state: 'attached', timeout: 1234 },
      { state: 'attached', timeout: 1234 },
      { state: 'attached', timeout: 1234 },
    ])
    expect(state.functionOptions).toEqual([
      { timeout: 1234 },
      { timeout: DEFAULT_PROCESSING_TIMEOUT_MS },
    ])
  })

  it('passes an explicit processing timeout to the page', async () => {
    const { launcher, state } = createFakeLauncher()

    await runUploadStage({
      appUrl: 'https://app.test',
      plan,
      processingTimeoutMs: 4321,
      chromium: launcher,
    })

    expect(state.functionOptions).toEqual([{ timeout: DEFAULT_TIMEOUT_MS }, { timeout: 4321 }])
  })

  it('fails when the browser cannot start', async () => {
    const { launcher } = createFakeLauncher({ launchError: new Error('no browser') })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'browser_launch_failed' })
  })

  it('fails when the application is unreachable and still closes the browser', async () => {
    const { launcher, state } = createFakeLauncher({ gotoError: new Error('refused') })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'app_unreachable' })
    expect(state.browserClosed).toBe(true)
  })

  it('fails when the server answers with an error status', async () => {
    const { launcher } = createFakeLauncher({ status: 502 })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'app_unreachable' })
  })

  it('fails when a selector is missing and still closes the browser', async () => {
    const { launcher, state } = createFakeLauncher({ missingSelectors: [PAGE_READY_TEST_ID] })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'selector_missing' })
    expect(state.browserClosed).toBe(true)
  })

  it('reports a failure to fill the file input without claiming the selector changed', async () => {
    const { launcher } = createFakeLauncher({ setInputFilesError: new Error('stale') })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'upload_input_failed' })
  })

  it('fails when the batch does not settle in time', async () => {
    const { launcher, state } = createFakeLauncher({ waitForFunctionError: new Error('timeout') })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'upload_timeout' })
    expect(state.browserClosed).toBe(true)
  })

  it('reports a processing rejection as a regression', async () => {
    const { launcher, state } = createFakeLauncher({
      rejectedFiles: [{ name: 'broken.png', code: 'decode_failed' }],
    })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'upload_rejected' })
    expect(state.browserClosed).toBe(true)
  })

  it('reports a policy rejection as a configuration error', async () => {
    const { launcher, state } = createFakeLauncher({
      rejectedFiles: [{ name: 'huge.png', code: 'file_too_large' }],
    })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'dataset_rejected' })
    expect(state.browserClosed).toBe(true)
  })

  it('fails when the interface reorders the batch', async () => {
    const { launcher } = createFakeLauncher({ documentsAfterUpload: ['b.png', 'a.jpg'] })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'order_mismatch' })
  })

  it('fails when the page requests an external resource', async () => {
    const { launcher } = createFakeLauncher({
      emitOnPage: ['https://cdn.example.com/tesseract-core.wasm'],
    })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'external_resource' })
  })

  it('fails when a worker requests an external resource through the context', async () => {
    const { launcher } = createFakeLauncher({
      emitOnContext: ['https://cdn.example.com/tesseract-core.wasm'],
    })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'external_resource' })
  })

  it('keeps the document list test id in sync with the interface contract', () => {
    expect(DOCUMENT_TEST_ID).toBe('batch-upload-document')
  })
})

describe('scripts/ocr-regression/browser.mjs processing stage', () => {
  it('starts the run and waits for the whole batch to finish', async () => {
    const { launcher, state } = createFakeLauncher()

    const result = await runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher })

    expect(state.clickSelectors).toEqual(['[data-testid="batch-start-processing"]'])
    expect(result.processedCount).toBe(2)
    expect(result.failedCount).toBe(0)
  })

  it('accepts a finished batch even when a document failed processing', async () => {
    const { launcher } = createFakeLauncher({
      processingSnapshot: {
        phase: 'completed',
        completedCount: 2,
        totalCount: 2,
        succeededCount: 1,
        failedCount: 1,
      },
    })

    const result = await runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher })

    // The batch contract keeps processing the rest of the batch, so the stage
    // succeeds and reports the individual failure instead of skipping it.
    expect(result.processedCount).toBe(2)
    expect(result.succeededCount).toBe(1)
    expect(result.failedCount).toBe(1)
  })

  it('fails when the start control is missing and still closes the browser', async () => {
    const { launcher, state } = createFakeLauncher({
      missingSelectors: [START_PROCESSING_TEST_ID],
    })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'processing_start_failed' })
    expect(state.browserClosed).toBe(true)
  })

  it('fails when the start control cannot be activated', async () => {
    const { launcher } = createFakeLauncher({ clickError: new Error('disabled') })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'processing_start_failed' })
  })

  it('fails when the batch is not processed within the timeout', async () => {
    const { launcher, state } = createFakeLauncher({
      processingWaitError: new Error('timeout'),
    })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'processing_timeout' })
    expect(state.browserClosed).toBe(true)
  })

  it('fails when the application reports a whole-batch failure', async () => {
    const { launcher } = createFakeLauncher({
      processingSnapshot: {
        phase: 'failed',
        completedCount: 0,
        totalCount: 2,
        succeededCount: 0,
        failedCount: 0,
      },
    })

    await expect(
      runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher }),
    ).rejects.toMatchObject({ code: 'processing_failed' })
  })

  it('maps processing regressions to code 1 and a missing start control to code 3', () => {
    expect(exitCodeForUploadError(new UploadStageError('processing_timeout', 'x'))).toBe(1)
    expect(exitCodeForUploadError(new UploadStageError('processing_failed', 'x'))).toBe(1)
    expect(exitCodeForUploadError(new UploadStageError('processing_start_failed', 'x'))).toBe(3)
  })

  it('keeps the processing test ids in sync with the interface contract', () => {
    expect(START_PROCESSING_TEST_ID).toBe('batch-start-processing')
    expect(PROCESSING_PHASE_ATTRIBUTE).toBe('data-phase')
    expect(PROCESSING_COMPLETED_ATTRIBUTE).toBe('data-completed-count')
    expect(PROCESSING_TOTAL_ATTRIBUTE).toBe('data-total-count')
    expect(PROCESSING_SUCCEEDED_ATTRIBUTE).toBe('data-succeeded-count')
    expect(PROCESSING_FAILED_ATTRIBUTE).toBe('data-failed-count')
  })
})

describe('scripts/ocr-regression/browser.mjs download stage', () => {
  it('downloads the produced workbook and saves it unmodified', async () => {
    const { launcher, state } = createFakeLauncher()

    const result = await runUploadStage({
      appUrl: 'https://app.test',
      plan,
      downloadPath: '/reports/run-1/actual-20260102-030405.xlsx',
      chromium: launcher,
    })

    expect(state.waitForEventCalls).toEqual(['download'])
    expect(state.clickSelectors).toEqual([
      '[data-testid="batch-start-processing"]',
      '[data-testid="export-download"]',
    ])
    expect(state.savedDownloads).toEqual(['/reports/run-1/actual-20260102-030405.xlsx'])
    expect(result.processedCount).toBe(2)
  })

  it('skips the download when no destination is provided', async () => {
    const { launcher, state } = createFakeLauncher()

    await runUploadStage({ appUrl: 'https://app.test', plan, chromium: launcher })

    expect(state.waitForEventCalls).toEqual([])
    expect(state.savedDownloads).toEqual([])
  })

  it('fails when the download control is missing', async () => {
    const { launcher, state } = createFakeLauncher({ missingSelectors: [DOWNLOAD_TEST_ID] })

    await expect(
      runUploadStage({
        appUrl: 'https://app.test',
        plan,
        downloadPath: '/reports/run-1/actual.xlsx',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'download_selector_missing' })
    expect(state.browserClosed).toBe(true)
  })

  it('fails when the download control cannot be activated', async () => {
    const { launcher } = createFakeLauncher({ downloadClickError: new Error('disabled') })

    await expect(
      runUploadStage({
        appUrl: 'https://app.test',
        plan,
        downloadPath: '/reports/run-1/actual.xlsx',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'download_start_failed' })
  })

  it('fails when the application does not trigger a download', async () => {
    const { launcher, state } = createFakeLauncher({
      downloadEventError: new Error('timeout'),
    })

    await expect(
      runUploadStage({
        appUrl: 'https://app.test',
        plan,
        downloadPath: '/reports/run-1/actual.xlsx',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'download_timeout' })
    expect(state.browserClosed).toBe(true)
  })

  it('fails when the downloaded file cannot be stored', async () => {
    const { launcher } = createFakeLauncher({ saveAsError: new Error('disk full') })

    await expect(
      runUploadStage({
        appUrl: 'https://app.test',
        plan,
        downloadPath: '/reports/run-1/actual.xlsx',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'download_failed' })
  })

  it('maps a missing download to a regression and a broken control to infrastructure', () => {
    expect(exitCodeForUploadError(new UploadStageError('download_timeout', 'x'))).toBe(1)
    expect(exitCodeForUploadError(new UploadStageError('download_selector_missing', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('download_start_failed', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('download_failed', 'x'))).toBe(3)
  })

  it('keeps the download test id in sync with the interface contract', () => {
    expect(DOWNLOAD_TEST_ID).toBe('export-download')
  })
})

describe('scripts/ocr-regression/browser.mjs fixed product policy', () => {
  it('drives the product interface without touching engine or diagnostics controls', async () => {
    const { launcher, state } = createFakeLauncher()

    await runUploadStage({
      appUrl: 'https://app.test',
      plan,
      downloadPath: '/reports/run-1/actual.xlsx',
      chromium: launcher,
    })

    // The product interface fixes the engine and preprocessing policy and
    // offers no diagnostics control, so the stage never selects an option or
    // checks a box: it only starts the run and downloads the workbook.
    expect(state.selectOptions).toEqual([])
    expect(state.checkSelectors).toEqual([])
    expect(state.clickSelectors).toEqual([
      '[data-testid="batch-start-processing"]',
      '[data-testid="export-download"]',
    ])
  })

  it('maps a probe configuration mismatch to infrastructure', () => {
    expect(exitCodeForUploadError(new UploadStageError('configuration_mismatch', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('probe_page_unavailable', 'x'))).toBe(3)
    expect(exitCodeForUploadError(new UploadStageError('probe_upload_failed', 'x'))).toBe(3)
  })
})
