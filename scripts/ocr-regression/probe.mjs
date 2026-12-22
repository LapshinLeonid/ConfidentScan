// Playwright stage of the OCR research and diagnostic runs.
//
// The Medical Parser production interface fixes its recognition policy to
// PaddleOCR with image preprocessing enabled and offers no engine, preprocessing
// or diagnostics control. Comparative runs (several engines) and the manual
// diagnostic dump therefore cannot drive the product interface. This stage
// drives the unlisted recognition-probe page of the same production build
// instead: the page reuses the very same production services
// (`createMedicalParserServices`) with an explicitly requested engine,
// preprocessing mode and layout mode, so no OCR pipeline, extraction or
// diagnostic code is duplicated here.
//
// The stage uploads the whole batch through the probe page's file input, runs
// the recognition with the requested configuration, captures the produced
// workbook and the diagnostic report through the browser's own download stream
// and stores them unmodified at the requested paths. All diagnostics mention
// file names, selectors and engine identifiers only; they never contain
// recognised medical values.

// The readiness predicate is serialized and evaluated inside the page, where
// `window` is a global that this Node module does not otherwise see.
/* global window */

import {
  DEFAULT_ENGINE_INIT_TIMEOUT_MS,
  DEFAULT_PROCESSING_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  UploadStageError,
  isLocalRequest,
} from './browser.mjs'
import { startToolingServer } from './tooling-server.mjs'

/**
 * Path of the recognition-probe page relative to the application base URL.
 *
 * Mirrors the Vite input emitted from `apps/medical-parser/scripts/ocr-dump/`.
 */
export const RECOGNITION_PROBE_PAGE_PATH = 'scripts/ocr-dump/recognition-probe.html'

/**
 * Identifier of the file input the probe page exposes to Playwright.
 *
 * Mirrors `RECOGNITION_PROBE_FILE_INPUT_ID` of `recognition-probe-entry.ts`; the
 * constant is repeated here because this stage is a plain Node module and cannot
 * import the TypeScript page entry.
 */
export const RECOGNITION_PROBE_FILE_INPUT_ID = 'recognition-probe-files'

/**
 * Readiness marker of the probe page.
 *
 * Mirrors `RECOGNITION_PROBE_READY_MARKER` of `recognition-probe-entry.ts`. The
 * marker separates a real probe page from the SPA fallback: a deployment that
 * does not contain the probe answers the probe URL with the application shell,
 * which never sets the marker.
 */
export const RECOGNITION_PROBE_READY_MARKER = 'recognition-probe-ready'

/** Result marker carried by a successful probe run. */
export const RECOGNITION_PROBE_RESULT_MARKER = 'recognition-probe-result'

/**
 * Default layout mode the probe requests when the caller does not choose one.
 *
 * It matches the fixed Medical Parser layout source, so a research run defaults
 * to the shipped structure policy.
 */
export const DEFAULT_PROBE_LAYOUT_MODE = 'tesseract'

/**
 * Default preprocessing mode the probe requests when the caller does not choose
 * one. It matches the fixed Medical Parser preprocessing policy.
 */
export const DEFAULT_PROBE_PREPROCESSING_ENABLED = true

/**
 * Options of {@link runProbeStage}.
 *
 * Declared only in the type declarations; this JSDoc keeps the runtime module
 * self-documenting.
 *
 * @typedef {object} RunProbeStageOptions
 * @property {string} appUrl Base URL of the deployed application.
 * @property {Array<{file: string, path: string}>} plan Ordered upload plan.
 * @property {string} engineId Identifier of the OCR engine to recognize with.
 * @property {boolean} [preprocessingEnabled] Whether image preprocessing runs.
 * @property {string} [layoutMode] Layout source to reconstruct structure with.
 * @property {string} [downloadPath] Absolute path the workbook is saved to.
 * @property {string} [diagnosticsPath] Absolute path the diagnostic report is
 *   saved to. The report carries recognised text, so the runner only sets it for
 *   a protected directory.
 * @property {number} [timeoutMs] Navigation and selector timeout.
 * @property {number} [processingTimeoutMs] Recognition timeout.
 * @property {number} [engineInitTimeoutMs] Engine initialization timeout.
 * @property {object} [chromium] Playwright Chromium launcher.
 */

/**
 * Import the Chromium launcher from Playwright.
 *
 * The dependency is imported lazily so that unit tests of the pure helpers and
 * of the orchestration with an injected launcher do not require the Playwright
 * browser binaries.
 *
 * Returns:
 *   The Playwright Chromium launcher.
 *
 * Raises:
 *   UploadStageError: When Playwright is not installed.
 */
async function loadChromium() {
  try {
    const playwright = await import('playwright-core')
    return playwright.chromium
  } catch {
    throw new UploadStageError(
      'browser_launch_failed',
      'Не удалось загрузить Playwright. Установите зависимости и браузеры Playwright.',
    )
  }
}

/**
 * Resolve the absolute URL of the probe page from the application base URL.
 *
 * Args:
 *   appUrl: Base URL of the deployed application.
 *
 * Returns:
 *   The absolute URL of the recognition-probe page.
 */
export function recognitionProbeUrl(appUrl) {
  return new URL(RECOGNITION_PROBE_PAGE_PATH, appUrl).href
}

/**
 * Run a promise with a hard time limit.
 *
 * Args:
 *   promise: Promise to bound.
 *   timeoutMs: Time limit in milliseconds.
 *   code: Error code to raise on timeout.
 *   message: Human-readable timeout explanation.
 *
 * Returns:
 *   The resolved value.
 *
 * Raises:
 *   UploadStageError: When the promise does not settle within the limit.
 */
function withTimeout(promise, timeoutMs, code, message) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new UploadStageError(code, message)), timeoutMs)
  })

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Run the whole probe stage against the deployed application.
 *
 * A fresh browser is launched in headless mode, the probe page is opened and
 * every image of the plan is handed to the probe page's file input as one
 * batch. The probe then recognizes the batch with the requested engine,
 * preprocessing mode and layout mode, and the produced workbook and diagnostic
 * report are captured and stored. The browser is always closed, whether the
 * stage succeeds or fails.
 *
 * Args:
 *   options: Stage configuration described by {@link RunProbeStageOptions}.
 *
 * Returns:
 *   The number of processed, succeeded and failed documents, the configuration
 *   that was actually applied and the measured performance.
 *
 * Raises:
 *   UploadStageError: When the browser cannot start, the probe page is
 *     unavailable, a file cannot be uploaded, the run fails, the requested and
 *     applied configurations disagree, a download cannot be stored or an
 *     external resource is requested.
 */
export async function runProbeStage({
  appUrl,
  plan,
  engineId,
  preprocessingEnabled = DEFAULT_PROBE_PREPROCESSING_ENABLED,
  layoutMode = DEFAULT_PROBE_LAYOUT_MODE,
  probeDir,
  probeBaseUrl,
  downloadPath,
  diagnosticsPath,
  timeoutMs,
  processingTimeoutMs,
  engineInitTimeoutMs,
  chromium,
}) {
  const launcher = chromium ?? (await loadChromium())

  // The probe page is a tooling-only entry point. When a tooling bundle
  // directory is provided it is served from a loopback server, so the probe is
  // never published by the production web server; otherwise an explicit probe
  // base URL (or the application URL, for tests and local development) is used.
  let toolingServer = null
  let resolvedProbeBaseUrl = probeBaseUrl ?? appUrl
  if (probeDir !== undefined) {
    try {
      toolingServer = await startToolingServer({ dir: probeDir, proxyOrigin: appUrl })
      resolvedProbeBaseUrl = toolingServer.url
    } catch {
      throw new UploadStageError(
        'probe_tooling_unavailable',
        `Не удалось запустить локальный сервер инструментальной сборки из '${probeDir}'.`,
      )
    }
  }

  let browser
  try {
    browser = await launcher.launch({ headless: true })
  } catch {
    if (toolingServer !== null) {
      await toolingServer.close()
    }
    throw new UploadStageError(
      'browser_launch_failed',
      'Не удалось запустить браузер Playwright. Проверьте, что браузеры установлены.',
    )
  }

  try {
    return await runProbeOnBrowser(browser, {
      probeBaseUrl: resolvedProbeBaseUrl,
      plan,
      engineId,
      preprocessingEnabled,
      layoutMode,
      downloadPath,
      diagnosticsPath,
      timeoutMs,
      processingTimeoutMs,
      engineInitTimeoutMs,
    })
  } finally {
    try {
      await browser.close()
    } catch {
      // The primary failure, if any, is reported by the caller; a failing close
      // must not mask it.
    }
    if (toolingServer !== null) {
      await toolingServer.close()
    }
  }
}

/**
 * Drive an already launched browser through the probe scenario.
 *
 * Args:
 *   browser: Launched Playwright browser.
 *   options: Resolved stage configuration.
 *
 * Returns:
 *   The processing counts, the applied configuration and the measured
 *   performance.
 *
 * Raises:
 *   UploadStageError: On any failure of the stage.
 */
async function runProbeOnBrowser(browser, options) {
  const {
    probeBaseUrl,
    plan,
    engineId,
    preprocessingEnabled,
    layoutMode,
    downloadPath,
    diagnosticsPath,
    timeoutMs,
    processingTimeoutMs,
    engineInitTimeoutMs,
  } = options

  const navigationTimeout = timeoutMs ?? DEFAULT_TIMEOUT_MS
  const runTimeout =
    (engineInitTimeoutMs ?? DEFAULT_ENGINE_INIT_TIMEOUT_MS) +
    (processingTimeoutMs ?? DEFAULT_PROCESSING_TIMEOUT_MS)

  const url = recognitionProbeUrl(probeBaseUrl)
  const probeOrigin = new URL(probeBaseUrl).origin
  if (new URL(url).origin !== probeOrigin) {
    throw new UploadStageError(
      'probe_origin_mismatch',
      'Страница диагностики разрешилась в другой origin, отличный от источника диагностики.',
    )
  }

  const context = await browser.newContext()
  try {
    const page = await context.newPage()

    let externalResourceError = null
    const trackRequest = (request) => {
      if (externalResourceError === null && !isLocalRequest(request.url(), probeOrigin)) {
        externalResourceError = new UploadStageError(
          'external_resource',
          `Приложение запросило внешний ресурс '${new URL(request.url()).origin}'. OCR-ресурсы должны загружаться локально.`,
        )
      }
    }
    context.on('request', trackRequest)
    page.on('request', trackRequest)

    await navigateProbePage(page, url, navigationTimeout)
    await waitForProbeReady(page, navigationTimeout)
    await setProbeFiles(
      page,
      plan.map((entry) => entry.path),
      navigationTimeout,
    )

    const summary = await evaluateProbe(
      page,
      { engineId, preprocessingEnabled, layoutMode },
      runTimeout,
    )

    verifyAppliedConfiguration(summary, { engineId, preprocessingEnabled, layoutMode })

    if (externalResourceError !== null) {
      throw externalResourceError
    }

    if (downloadPath !== undefined) {
      await captureDownload(page, 'exportRecognitionWorkbook', downloadPath, navigationTimeout)
    }

    if (diagnosticsPath !== undefined) {
      await captureDownload(
        page,
        'exportRecognitionDiagnostics',
        diagnosticsPath,
        navigationTimeout,
      )
    }

    if (externalResourceError !== null) {
      throw externalResourceError
    }

    return {
      engineId: summary.engineId,
      preprocessingEnabled: summary.preprocessingEnabled,
      layoutMode: summary.layoutMode,
      processedCount: summary.processedCount,
      succeededCount: summary.succeededCount,
      failedCount: summary.failedCount,
      performance: {
        initializationMs: summary.initializationMs,
        totalProcessingMs: summary.totalProcessingMs,
        peakMemoryBytes: summary.peakMemoryBytes,
        perImageDurations: summary.perImageDurations,
      },
    }
  } finally {
    try {
      await context.close()
    } catch {
      // The primary failure, if any, is reported by the caller; a failing close
      // must not mask it.
    }
  }
}

/**
 * Open the probe page.
 *
 * Args:
 *   page: Playwright page.
 *   url: Absolute URL of the probe page.
 *   timeoutMs: Navigation timeout in milliseconds.
 *
 * Raises:
 *   UploadStageError: When navigation fails or the server answers with an error.
 */
async function navigateProbePage(page, url, timeoutMs) {
  let response
  try {
    response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
  } catch {
    throw new UploadStageError('probe_page_unreachable', `Не удалось открыть страницу '${url}'.`)
  }

  if (typeof response?.status === 'function' && response.status() >= 400) {
    throw new UploadStageError(
      'probe_page_unreachable',
      `Страница '${url}' ответила статусом ${response.status()}.`,
    )
  }
}

/**
 * Wait until the probe page reports readiness.
 *
 * Args:
 *   page: Playwright page.
 *   timeoutMs: Readiness timeout in milliseconds.
 *
 * Raises:
 *   UploadStageError: When the marker does not appear in time.
 */
async function waitForProbeReady(page, timeoutMs) {
  try {
    await page.waitForFunction(
      (expected) =>
        window.__RECOGNITION_PROBE_READY__ === true &&
        window.__RECOGNITION_PROBE_MARKER__ === expected,
      RECOGNITION_PROBE_READY_MARKER,
      { timeout: timeoutMs },
    )
  } catch {
    throw new UploadStageError(
      'probe_page_unavailable',
      'Страница диагностики не сообщила о готовности: возможно, в развёрнутой сборке нет точки входа диагностики.',
    )
  }
}

/**
 * Hand the document paths to the probe page's file input.
 *
 * Args:
 *   page: Playwright page.
 *   paths: Absolute paths of the original uploads, in plan order.
 *   timeoutMs: Timeout in milliseconds.
 *
 * Raises:
 *   UploadStageError: When the input does not accept the files.
 */
async function setProbeFiles(page, paths, timeoutMs) {
  try {
    await page.setInputFiles(`#${RECOGNITION_PROBE_FILE_INPUT_ID}`, paths, { timeout: timeoutMs })
  } catch {
    throw new UploadStageError(
      'probe_upload_failed',
      'Страница диагностики не приняла пути документов.',
    )
  }
}

/**
 * Run the recognition in the page and return its technical summary.
 *
 * Args:
 *   page: Playwright page.
 *   config: Engine, preprocessing and layout configuration to run with.
 *   timeoutMs: Finite limit for the whole run in milliseconds.
 *
 * Returns:
 *   The summary object the page's `runRecognitionProbe` resolved to.
 *
 * Raises:
 *   UploadStageError: When the page does not expose the runner, the runner
 *     fails or the run does not finish within the limit.
 */
async function evaluateProbe(page, config, timeoutMs) {
  const run = page.evaluate(async (probeConfig) => {
    if (typeof window.runRecognitionProbe !== 'function') {
      throw new Error('The probe page did not expose its runner')
    }
    return await window.runRecognitionProbe(probeConfig)
  }, config)

  let summary
  try {
    summary = await withTimeout(
      run,
      timeoutMs,
      'processing_timeout',
      `Движок '${config.engineId}' не завершил распознавание за ${timeoutMs} мс.`,
    )
  } catch (error) {
    if (error instanceof UploadStageError) {
      throw error
    }
    throw new UploadStageError(
      'engine_unavailable',
      `Движок '${config.engineId}' недоступен в развёрнутой сборке или не смог запуститься: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (
    summary === null ||
    typeof summary !== 'object' ||
    summary.marker !== RECOGNITION_PROBE_RESULT_MARKER
  ) {
    throw new UploadStageError(
      'probe_failed',
      'Страница диагностики вернула результат неизвестного формата.',
    )
  }

  return summary
}

/**
 * Check that the applied configuration equals the requested one.
 *
 * A research run must never present the results of the fixed product policy as
 * the results of another requested engine, so a mismatch is reported as a clear
 * failure instead of being hidden.
 *
 * Args:
 *   summary: Summary returned by the probe page.
 *   requested: Configuration the stage asked the probe page to run.
 *
 * Raises:
 *   UploadStageError: When the applied and requested configurations disagree.
 */
function verifyAppliedConfiguration(summary, requested) {
  if (
    summary.engineId !== requested.engineId ||
    summary.preprocessingEnabled !== requested.preprocessingEnabled ||
    summary.layoutMode !== requested.layoutMode
  ) {
    throw new UploadStageError(
      'configuration_mismatch',
      `Запрошенная конфигурация (движок '${requested.engineId}', предобработка ${requested.preprocessingEnabled ? 'включена' : 'выключена'}, разметка '${requested.layoutMode}') не совпала с фактически использованной (движок '${summary.engineId}', предобработка ${summary.preprocessingEnabled ? 'включена' : 'выключена'}, разметка '${summary.layoutMode}').`,
    )
  }
}

/**
 * Trigger a probe download and store it unmodified.
 *
 * Args:
 *   page: Playwright page.
 *   exportName: Name of the `window` export function to call.
 *   downloadPath: Absolute path the download is saved to.
 *   timeout: Timeout for the download, in milliseconds.
 *
 * Raises:
 *   UploadStageError: When the export is missing, the download does not start
 *     within the timeout or cannot be stored.
 */
async function captureDownload(page, exportName, downloadPath, timeout) {
  const downloadPromise = page.waitForEvent('download', { timeout })
  downloadPromise.catch(() => {})

  try {
    await page.evaluate((name) => {
      const exporter = window[name]
      if (typeof exporter !== 'function') {
        throw new Error(`The probe page did not expose '${name}'`)
      }
      exporter()
    }, exportName)
  } catch {
    throw new UploadStageError(
      'download_start_failed',
      `Не удалось активировать выгрузку '${exportName}' на странице диагностики.`,
    )
  }

  let download
  try {
    download = await downloadPromise
  } catch {
    throw new UploadStageError(
      'download_timeout',
      `Страница диагностики не инициировала скачивание за ${timeout} мс.`,
    )
  }

  try {
    await download.saveAs(downloadPath)
  } catch {
    throw new UploadStageError(
      'download_failed',
      `Не удалось сохранить скачанный файл в '${downloadPath}'.`,
    )
  }
}
