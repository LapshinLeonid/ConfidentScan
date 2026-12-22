import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type {
  ChromiumLauncherLike,
  UploadPlanEntry,
  UploadRequestLike,
} from '../../scripts/ocr-regression/browser.mjs'
import {
  RECOGNITION_PROBE_PAGE_PATH,
  RECOGNITION_PROBE_RESULT_MARKER,
  recognitionProbeUrl,
  runProbeStage,
} from '../../scripts/ocr-regression/probe.mjs'
import { startToolingServer } from '../../scripts/ocr-regression/tooling-server.mjs'

interface FakeOptions {
  readonly launchError?: Error
  readonly gotoError?: Error
  readonly status?: number
  readonly readyError?: Error
  readonly uploadError?: Error
  readonly evaluateError?: Error
  readonly appliedEngineId?: string
  readonly appliedPreprocessing?: boolean
  readonly appliedLayoutMode?: string
  readonly downloadEventError?: Error
  readonly saveAsError?: Error
  readonly emitOnPage?: readonly string[]
}

interface FakeState {
  readonly gotoUrls: string[]
  readonly uploads: string[][]
  readonly evaluateArgs: unknown[]
  readonly savedDownloads: string[]
  browserClosed: boolean
}

/** Build a fake Chromium launcher that mimics the probe-page API surface. */
const createFakeLauncher = (
  options: FakeOptions = {},
): { launcher: ChromiumLauncherLike; state: FakeState } => {
  const state: FakeState = {
    gotoUrls: [],
    uploads: [],
    evaluateArgs: [],
    savedDownloads: [],
    browserClosed: false,
  }
  const pageListeners: Array<(request: UploadRequestLike) => void> = []
  const contextListeners: Array<(request: UploadRequestLike) => void> = []
  let files: string[] = []

  const emit = (
    listeners: readonly ((request: UploadRequestLike) => void)[],
    url: string,
  ): void => {
    for (const handler of listeners) {
      handler({ url: () => url })
    }
  }

  const page = {
    on: (_event: string, handler: (request: UploadRequestLike) => void): void => {
      pageListeners.push(handler)
    },
    goto: (url: string): { status: () => number } => {
      state.gotoUrls.push(url)
      for (const requestUrl of options.emitOnPage ?? []) {
        emit(pageListeners, requestUrl)
        emit(contextListeners, requestUrl)
      }
      if (options.gotoError !== undefined) {
        throw options.gotoError
      }
      return { status: () => options.status ?? 200 }
    },
    waitForFunction: (): void => {
      if (options.readyError !== undefined) {
        throw options.readyError
      }
    },
    setInputFiles: (selector: string, paths: readonly string[]): void => {
      state.uploads.push([selector, ...paths])
      if (options.uploadError !== undefined) {
        throw options.uploadError
      }
      files = [...paths]
    },
    evaluate: (_fn: unknown, arg: unknown): Promise<unknown> => {
      state.evaluateArgs.push(arg)
      if (typeof arg === 'string') {
        return Promise.resolve(undefined)
      }
      if (options.evaluateError !== undefined) {
        return Promise.reject(options.evaluateError)
      }
      return Promise.resolve({
        marker: RECOGNITION_PROBE_RESULT_MARKER,
        appVersion: '0.0.0-test',
        appCommit: 'unknown',
        engineId: options.appliedEngineId ?? (arg as { engineId: string }).engineId,
        preprocessingEnabled:
          options.appliedPreprocessing ??
          (arg as { preprocessingEnabled: boolean }).preprocessingEnabled,
        layoutMode: options.appliedLayoutMode ?? (arg as { layoutMode: string }).layoutMode,
        processedCount: files.length,
        succeededCount: files.length,
        failedCount: 0,
        initializationMs: 12,
        totalProcessingMs: 34,
        perImageDurations: files.map(() => 5),
        peakMemoryBytes: 2_000_000,
      })
    },
    waitForEvent: (): Promise<{ saveAs: (path: string) => void }> => {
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

describe('scripts/ocr-regression/probe.mjs page URL', () => {
  it('resolves the recognition-probe page against the application base URL', () => {
    expect(recognitionProbeUrl('https://app.test')).toBe(
      `https://app.test/${RECOGNITION_PROBE_PAGE_PATH}`,
    )
  })
})

describe('scripts/ocr-regression/probe.mjs stage', () => {
  it('runs a research variant with an explicit configuration and captures its artifacts', async () => {
    const { launcher, state } = createFakeLauncher()

    const result = await runProbeStage({
      appUrl: 'https://app.test',
      plan,
      engineId: 'tesseract',
      preprocessingEnabled: false,
      layoutMode: 'geometric',
      downloadPath: '/reports/run-1/actual.xlsx',
      diagnosticsPath: '/protected/diagnostics.txt',
      chromium: launcher,
    })

    expect(state.gotoUrls).toEqual([`https://app.test/${RECOGNITION_PROBE_PAGE_PATH}`])
    expect(state.uploads).toEqual([
      ['#recognition-probe-files', '/data/images/a.jpg', '/data/images/b.png'],
    ])
    expect(state.evaluateArgs[0]).toMatchObject({
      engineId: 'tesseract',
      preprocessingEnabled: false,
      layoutMode: 'geometric',
    })
    expect(state.savedDownloads).toEqual([
      '/reports/run-1/actual.xlsx',
      '/protected/diagnostics.txt',
    ])
    expect(result.engineId).toBe('tesseract')
    expect(result.processedCount).toBe(2)
    expect(result.performance.perImageDurations).toEqual([5, 5])
    expect(state.browserClosed).toBe(true)
  })

  it('reports an engine the deployment does not offer as unavailable', async () => {
    const { launcher, state } = createFakeLauncher({
      evaluateError: new Error('engine not offered'),
    })

    await expect(
      runProbeStage({
        appUrl: 'https://app.test',
        plan,
        engineId: 'paddleocr',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'engine_unavailable' })
    expect(state.browserClosed).toBe(true)
  })

  it('fails when the applied configuration disagrees with the requested one', async () => {
    const { launcher } = createFakeLauncher({ appliedEngineId: 'paddleocr' })

    await expect(
      runProbeStage({
        appUrl: 'https://app.test',
        plan,
        engineId: 'tesseract',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'configuration_mismatch' })
  })

  it('fails when the deployment does not contain the probe page', async () => {
    const { launcher } = createFakeLauncher({ readyError: new Error('no marker') })

    await expect(
      runProbeStage({
        appUrl: 'https://app.test',
        plan,
        engineId: 'paddleocr',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'probe_page_unavailable' })
  })

  it('fails when the probe page cannot be opened', async () => {
    const { launcher } = createFakeLauncher({ gotoError: new Error('refused') })

    await expect(
      runProbeStage({
        appUrl: 'https://app.test',
        plan,
        engineId: 'paddleocr',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'probe_page_unreachable' })
  })

  it('fails when the page requests an external resource', async () => {
    const { launcher } = createFakeLauncher({
      emitOnPage: ['https://cdn.example.com/paddleocr.onnx'],
    })

    await expect(
      runProbeStage({
        appUrl: 'https://app.test',
        plan,
        engineId: 'paddleocr',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'external_resource' })
  })

  it('fails when a probe download cannot be stored', async () => {
    const { launcher } = createFakeLauncher({ saveAsError: new Error('disk full') })

    await expect(
      runProbeStage({
        appUrl: 'https://app.test',
        plan,
        engineId: 'paddleocr',
        downloadPath: '/reports/run-1/actual.xlsx',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'download_failed' })
  })

  it('fails when the probe page never triggers a download', async () => {
    const { launcher } = createFakeLauncher({ downloadEventError: new Error('timeout') })

    await expect(
      runProbeStage({
        appUrl: 'https://app.test',
        plan,
        engineId: 'paddleocr',
        downloadPath: '/reports/run-1/actual.xlsx',
        chromium: launcher,
      }),
    ).rejects.toMatchObject({ code: 'download_timeout' })
  })
})

const toolingRoots: string[] = []

/** Create a tooling directory with the probe page and one local asset. */
const createToolingDir = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-tooling-'))
  toolingRoots.push(root)
  mkdirSync(join(root, 'scripts', 'ocr-dump'), { recursive: true })
  writeFileSync(join(root, 'scripts', 'ocr-dump', 'recognition-probe.html'), '<!doctype html>')
  writeFileSync(join(root, 'scripts', 'ocr-dump', 'detector-probe.html'), '<!doctype html>')
  writeFileSync(join(root, 'probe-asset.js'), 'export default 1')
  return root
}

afterEach(() => {
  while (toolingRoots.length > 0) {
    const root = toolingRoots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('scripts/ocr-regression/tooling-server.mjs', () => {
  it('serves the tooling bundle locally and fails when the directory is missing', async () => {
    const dir = createToolingDir()
    const server = await startToolingServer({ dir, proxyOrigin: 'https://app.test' })
    try {
      const response = await fetch(new URL('probe-asset.js', server.url))
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('export default 1')

      const missing = await fetch(new URL('nope.js', server.url))
      expect(missing.status).toBe(404)
    } finally {
      await server.close()
    }

    await expect(
      startToolingServer({ dir: join(dir, 'missing'), proxyOrigin: 'https://app.test' }),
    ).rejects.toThrow(/tooling bundle directory not found/)
  })

  it('serves the probe page from the tooling bundle on a loopback address', async () => {
    const dir = createToolingDir()
    const { launcher, state } = createFakeLauncher()

    await runProbeStage({
      appUrl: 'https://app.test',
      plan,
      engineId: 'paddleocr',
      probeDir: dir,
      downloadPath: '/reports/run-1/actual.xlsx',
      chromium: launcher,
    })

    expect(state.gotoUrls).toHaveLength(1)
    expect(state.gotoUrls[0]).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/scripts\/ocr-dump\/recognition-probe\.html$/,
    )
  })

  it('serves both diagnostic pages from the tooling bundle', async () => {
    const dir = createToolingDir()
    const server = await startToolingServer({ dir, proxyOrigin: 'https://app.test' })
    try {
      for (const page of ['recognition-probe.html', 'detector-probe.html']) {
        const response = await fetch(new URL(`scripts/ocr-dump/${page}`, server.url))
        expect(response.status).toBe(200)
      }
    } finally {
      await server.close()
    }
  })

  it('proxies the OCR runtime asset paths to the deployed application origin', async () => {
    const upstream = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      res.end(`upstream:${req.url}`)
    })
    await new Promise<void>((resolveListen) => upstream.listen(0, '127.0.0.1', resolveListen))
    const upstreamAddress = upstream.address()
    const upstreamPort =
      typeof upstreamAddress === 'object' && upstreamAddress !== null ? upstreamAddress.port : 0

    const dir = createToolingDir()
    const server = await startToolingServer({
      dir,
      proxyOrigin: `http://127.0.0.1:${upstreamPort}`,
    })
    try {
      const proxied = await fetch(new URL('paddleocr/model.onnx', server.url))
      expect(proxied.status).toBe(200)
      expect(await proxied.text()).toBe('upstream:/paddleocr/model.onnx')

      // A path that is neither local nor a proxied asset prefix is not served.
      const other = await fetch(new URL('tessdata/rus.traineddata.gz', server.url))
      expect(await other.text()).toBe('upstream:/tessdata/rus.traineddata.gz')
    } finally {
      await server.close()
      await new Promise<void>((resolveClose) => upstream.close(() => resolveClose()))
    }
  })
})
