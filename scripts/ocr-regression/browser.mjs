// Playwright stage of the OCR regression scenario.
//
// This module drives a headless browser against an already deployed production
// build: it opens the application by URL, uploads every image of the validated
// test set through the real `input[type=file]` element as a single batch and
// verifies that the interface kept the upload order. It never imports the OCR
// code of the application and never calls it directly, so the scenario follows
// the same user path a human would take.
//
// The Medical Parser production interface fixes its recognition policy to
// PaddleOCR with image preprocessing enabled and offers no engine, preprocessing
// or diagnostics control. This stage therefore only drives the product
// scenario: it never selects an engine and never enables diagnostics through
// the interface. Comparative runs and diagnostic collection use the separate
// recognition-probe stage (`scripts/ocr-regression/probe.mjs`).
//
// Once the batch has reached the interface in a known order, the stage starts
// the recognition run through the real «Запустить распознавание» control and
// waits for the whole batch to finish. The wait relies on the explicit state
// the interface publishes through the progress element, never on a fixed
// `sleep`, and it distinguishes a finished batch from a hang or a partial
// result. The stage then triggers the real «Скачать Excel» control, captures
// the download and stores the produced workbook at the requested path without
// opening or modifying it. Comparing the fields is the responsibility of the
// follow-up work.
//
// All diagnostics mention file names, selectors and row positions only. They
// never contain recognised medical values.

// The predicate handed to `page.waitForFunction` is serialized and evaluated
// inside the browser, where `document` is a global that this Node module does
// not otherwise see.
/* global document */

import { join } from 'node:path'

/**
 * Default timeout for navigation, selector waits and batch settling, in
 * milliseconds. Overridable through `OCR_REGRESSION_TIMEOUT_MS`.
 */
export const DEFAULT_TIMEOUT_MS = 60_000

/**
 * Default timeout for the batch processing stage, in milliseconds.
 *
 * The OCR run is much slower than navigation or upload: the first run also
 * downloads and initializes the local Tesseract.js models. The value is
 * therefore larger than {@link DEFAULT_TIMEOUT_MS} and is overridable through
 * `OCR_REGRESSION_PROCESSING_TIMEOUT_MS`.
 */
export const DEFAULT_PROCESSING_TIMEOUT_MS = 300_000

/**
 * Default timeout for the engine initialization wait, in milliseconds.
 *
 * Loading an OCR engine is a cold, heavy operation: the engine module, its
 * WASM runtime and its language or ONNX models are fetched from the
 * application origin and compiled before the engine reports readiness. On a
 * resource-constrained deployment this can take much longer than navigation,
 * so the wait must not be bounded by {@link DEFAULT_TIMEOUT_MS}. The value is
 * therefore on the scale of {@link DEFAULT_PROCESSING_TIMEOUT_MS} and is
 * overridable through `OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS`.
 */
export const DEFAULT_ENGINE_INIT_TIMEOUT_MS = 300_000

/** `data-testid` of the root element of the batch processing page. */
export const PAGE_READY_TEST_ID = 'batch-processing-page'

/** `data-testid` of the hidden `input[type=file]` upload control. */
export const UPLOAD_INPUT_TEST_ID = 'batch-upload-input'

/** `data-testid` of an accepted document entry in the upload list. */
export const DOCUMENT_TEST_ID = 'batch-upload-document'

/** `data-testid` of a rejected file entry in the upload list. */
export const REJECTED_TEST_ID = 'batch-upload-rejected'

/** Attribute that carries the file name of an upload list entry. */
export const FILE_NAME_ATTRIBUTE = 'data-file-name'

/** Attribute that carries the rejection code of a rejected upload entry. */
export const ERROR_CODE_ATTRIBUTE = 'data-error-code'

/** `data-testid` of the control that starts the recognition run. */
export const START_PROCESSING_TEST_ID = 'batch-start-processing'

/** `data-testid` of the control that downloads the produced workbook. */
export const DOWNLOAD_TEST_ID = 'export-download'

/** `data-testid` of the overall batch progress bar. */
export const PROCESSING_PROGRESS_TEST_ID = 'processing-progress'

/** Attribute that carries the phase of the batch run. */
export const PROCESSING_PHASE_ATTRIBUTE = 'data-phase'

/** Attribute that carries the number of documents processed so far. */
export const PROCESSING_COMPLETED_ATTRIBUTE = 'data-completed-count'

/** Attribute that carries the total number of documents in the batch. */
export const PROCESSING_TOTAL_ATTRIBUTE = 'data-total-count'

/** Attribute that carries the number of successfully processed documents. */
export const PROCESSING_SUCCEEDED_ATTRIBUTE = 'data-succeeded-count'

/** Attribute that carries the number of documents that failed processing. */
export const PROCESSING_FAILED_ATTRIBUTE = 'data-failed-count'

/**
 * Rejection codes that describe a violation of the documented upload policy
 * (batch size, file size, pixel count, format) rather than a processing
 * failure. Such a rejection means the reference set itself is invalid, so it is
 * reported as a configuration error, not as a regression.
 */
export const CONFIGURATION_REJECTION_CODES = [
  'batch_limit_exceeded',
  'file_too_large',
  'image_too_large',
  'empty_file',
  'unsupported_format',
]

/**
 * Error raised when the browser stage cannot complete.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class UploadStageError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'UploadStageError'
    this.code = code
  }
}

/**
 * Map an upload-stage failure onto the exit code of the scenario.
 *
 * A rejected document, a changed upload order, a batch that is not processed
 * within the timeout or a batch that the application aborts is a regression
 * (`1`); a reference set that violates the upload policy is a configuration
 * error (`2`); a missing browser, an unreachable application, a changed
 * selector, a start control that cannot be activated, a download that cannot
 * be stored or an external OCR resource is an infrastructure failure (`3`). A
 * download the application never triggers is a regression (`1`).
 *
 * A research or diagnostic failure — an unavailable engine, an unreachable or
 * missing recognition-probe page, a requested configuration the run did not
 * apply or a diagnostic download that cannot be stored — is an infrastructure
 * failure (`3`): the deployment does not offer the entry point or the engine
 * the scenario asked for, so the report marks it as explicitly unavailable.
 *
 * Args:
 *   error: Failure raised by {@link runUploadStage}.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export function exitCodeForUploadError(error) {
  switch (error.code) {
    case 'upload_rejected':
    case 'order_mismatch':
    case 'processing_timeout':
    case 'processing_failed':
    case 'download_timeout':
      return 1
    case 'dataset_rejected':
      return 2
    case 'processing_start_failed':
    case 'download_selector_missing':
    case 'download_start_failed':
    case 'download_failed':
    case 'engine_unavailable':
    case 'engine_init_failed':
    case 'configuration_mismatch':
    case 'probe_page_unreachable':
    case 'probe_page_unavailable':
    case 'probe_tooling_unavailable':
    case 'probe_upload_failed':
    case 'probe_origin_mismatch':
    case 'probe_failed':
      return 3
    default:
      return 3
  }
}

/**
 * Build the ordered upload plan from a validated dataset.
 *
 * The plan follows the workbook row order, because that is the order the
 * scenario uses to match the uploaded documents with their reference rows.
 *
 * Args:
 *   dataset: Dataset returned by `validateDataset`.
 *
 * Returns:
 *   One entry per reference row, with the file name and its absolute path.
 */
export function buildUploadPlan(dataset) {
  return dataset.rows.map((row) => ({
    file: row.file,
    path: join(dataset.imagesDir, row.file),
  }))
}

/**
 * Check that the interface kept the planned upload order.
 *
 * Args:
 *   expectedFiles: File names in the order they were handed to the input.
 *   observedFiles: File names in the order the interface displays them.
 *
 * Raises:
 *   UploadStageError: When the counts differ or a position does not match.
 */
export function verifyUploadOrder(expectedFiles, observedFiles) {
  if (expectedFiles.length !== observedFiles.length) {
    throw new UploadStageError(
      'order_mismatch',
      `Порядок загрузки нарушен: ожидалось документов ${expectedFiles.length}, интерфейс показывает ${observedFiles.length}.`,
    )
  }

  for (let index = 0; index < expectedFiles.length; index += 1) {
    if (expectedFiles[index] !== observedFiles[index]) {
      throw new UploadStageError(
        'order_mismatch',
        `Порядок загрузки нарушен в позиции ${index + 1}: ожидался '${expectedFiles[index]}', интерфейс показывает '${observedFiles[index]}'.`,
      )
    }
  }
}

/**
 * Check whether a request targets the application itself.
 *
 * Same-origin requests and in-memory schemes (`data:`, `blob:`, `about:`) are
 * local. Everything else is an external resource, which the scenario forbids:
 * the OCR runtime assets (WASM, language models) must be served by the
 * application, never by a CDN or a cloud OCR service.
 *
 * Args:
 *   requestUrl: URL of the request as reported by the browser.
 *   appUrl: Base URL of the deployed application.
 *
 * Returns:
 *   `true` when the request is served locally.
 */
export function isLocalRequest(requestUrl, appUrl) {
  let parsed
  try {
    parsed = new URL(requestUrl)
  } catch {
    // A guard whose job is to forbid everything that is not proven local must
    // not fail open: an unparseable URL is treated as external.
    return false
  }

  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') {
    return true
  }

  return parsed.origin === new URL(appUrl).origin
}

/**
 * Run the whole upload and processing stage against the deployed application.
 *
 * A fresh browser is launched in headless mode, the application is opened and
 * every image of the plan is handed to the real file input as one batch. The
 * stage then waits until the interface has accounted for every file and checks
 * that the displayed order matches the plan. Finally it starts the recognition
 * run through the real start control and waits until the whole batch has been
 * processed, so a hang or a partial result fails the stage instead of passing
 * silently. The browser is always closed, whether the stage succeeds or fails.
 *
 * Args:
 *   options: Stage configuration described by
 *     {@link RunUploadStageOptions}.
 *
 * Returns:
 *   The uploaded file names in their verified order together with the outcome
 *   of the processing run.
 *
 * Raises:
 *   UploadStageError: When the browser cannot start, the application is
 *     unreachable, a selector is missing, a file is rejected, the order
 *     changes, the batch does not settle in time, the recognition run cannot be
 *     started, the batch is not processed within the timeout, the whole batch
 *     fails or an external resource is requested.
 */
export async function runUploadStage({
  appUrl,
  plan,
  timeoutMs,
  processingTimeoutMs,
  downloadPath,
  chromium,
}) {
  const timeout = timeoutMs ?? DEFAULT_TIMEOUT_MS
  const processingTimeout = processingTimeoutMs ?? DEFAULT_PROCESSING_TIMEOUT_MS
  const launcher = chromium ?? (await loadChromium())

  let browser
  try {
    browser = await launcher.launch({ headless: true })
  } catch {
    throw new UploadStageError(
      'browser_launch_failed',
      'Не удалось запустить браузер Playwright. Проверьте, что браузеры установлены.',
    )
  }

  try {
    return await runUploadOnBrowser(browser, {
      appUrl,
      plan,
      timeout,
      processingTimeout,
      downloadPath,
    })
  } finally {
    try {
      await browser.close()
    } catch {
      // The primary failure, if any, is reported by the caller; a failing close
      // must not mask it.
    }
  }
}

/**
 * Options of {@link runUploadStage}.
 *
 * Declared only in the type declarations; this JSDoc keeps the runtime module
 * self-documenting.
 *
 * @typedef {object} RunUploadStageOptions
 * @property {string} appUrl Base URL of the deployed application.
 * @property {Array<{file: string, path: string}>} plan Ordered upload plan.
 * @property {number} [timeoutMs] Timeout of the navigation, selector waits and
 *   batch settling, in milliseconds.
 * @property {number} [processingTimeoutMs] Timeout of the recognition run, in
 *   milliseconds.
 * @property {string} [downloadPath] Absolute path the produced workbook is
 *   saved to. When set, the stage downloads the workbook through the real
 *   export control after the batch finished. The runner always sets it.
 * @property {object} [chromium] Playwright Chromium launcher; defaults to
 *   `playwright-core`.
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
 * Drive an already launched browser through the upload scenario.
 *
 * Args:
 *   browser: Launched Playwright browser.
 *   options: Stage options described by {@link RunUploadOnBrowserOptions}.
 *
 * Returns:
 *   The uploaded file names in their verified order together with the outcome
 *   of the processing run.
 *
 * Raises:
 *   UploadStageError: On any failure of the stage.
 */
async function runUploadOnBrowser(browser, options) {
  const { appUrl, plan, timeout, processingTimeout, downloadPath } = options
  const context = await browser.newContext()
  const page = await context.newPage()

  let externalResourceError = null
  const trackRequest = (request) => {
    if (externalResourceError === null && !isLocalRequest(request.url(), appUrl)) {
      externalResourceError = new UploadStageError(
        'external_resource',
        `Приложение запросило внешний ресурс '${new URL(request.url()).origin}'. OCR-ресурсы должны загружаться локально.`,
      )
    }
  }

  // Requests issued by the OCR Web Worker are attributed to the browser
  // context rather than the page, so the guard is registered on both.
  context.on('request', trackRequest)
  page.on('request', trackRequest)

  await navigate(page, appUrl, timeout)
  await waitForSelector(page, PAGE_READY_TEST_ID, timeout)

  await waitForSelector(page, UPLOAD_INPUT_TEST_ID, timeout)
  await uploadFiles(page, plan, timeout)

  const rejected = await readRejectedEntries(page)
  if (rejected.length > 0) {
    const names = rejected.map((entry) => entry.name).join(', ')
    const isConfigurationError = rejected.some((entry) =>
      CONFIGURATION_REJECTION_CODES.includes(entry.code),
    )
    if (isConfigurationError) {
      throw new UploadStageError(
        'dataset_rejected',
        `Приложение отклонило ${rejected.length} файл(ов) как не соответствующих политике загрузки: ${names}. Проверьте входной набор.`,
      )
    }
    throw new UploadStageError(
      'upload_rejected',
      `Приложение отклонило ${rejected.length} файл(ов): ${names}.`,
    )
  }

  const observed = await readFileNames(page, DOCUMENT_TEST_ID)
  verifyUploadOrder(
    plan.map((entry) => entry.file),
    observed,
  )

  // Fail before starting a potentially long OCR run when the upload already
  // pulled a resource from outside the application.
  if (externalResourceError !== null) {
    throw externalResourceError
  }

  const processing = await runProcessingStage(page, observed.length, timeout, processingTimeout)

  if (externalResourceError !== null) {
    throw externalResourceError
  }

  if (downloadPath !== undefined) {
    await runDownloadStage(page, downloadPath, timeout)

    if (externalResourceError !== null) {
      throw externalResourceError
    }
  }

  return {
    uploadedFiles: observed,
    processedCount: processing.processedCount,
    succeededCount: processing.succeededCount,
    failedCount: processing.failedCount,
  }
}

/**
 * Open the application and fail with a clear error when it is unreachable.
 *
 * Args:
 *   page: Playwright page.
 *   appUrl: Base URL of the deployed application.
 *   timeout: Timeout in milliseconds.
 *
 * Raises:
 *   UploadStageError: When navigation fails or the server answers with an
 *     error status.
 */
async function navigate(page, appUrl, timeout) {
  let response
  try {
    response = await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout })
  } catch {
    throw new UploadStageError(
      'app_unreachable',
      `Приложение недоступно по адресу '${appUrl}': страница не открылась.`,
    )
  }

  if (typeof response?.status === 'function' && response.status() >= 400) {
    throw new UploadStageError(
      'app_unreachable',
      `Приложение ответило статусом ${response.status()} по адресу '${appUrl}'.`,
    )
  }
}

/**
 * Wait for a `data-testid` element to become available.
 *
 * Args:
 *   page: Playwright page.
 *   testId: Value of the `data-testid` attribute to wait for.
 *   timeout: Timeout in milliseconds.
 *
 * Raises:
 *   UploadStageError: When the element does not appear in time.
 */
async function waitForSelector(page, testId, timeout) {
  try {
    await page.waitForSelector(`[data-testid="${testId}"]`, { state: 'attached', timeout })
  } catch {
    throw new UploadStageError(
      'selector_missing',
      `Не найден элемент интерфейса '${testId}'. Возможно, селекторы изменились.`,
    )
  }
}

/**
 * Hand every image of the plan to the file input as one batch.
 *
 * Args:
 *   page: Playwright page.
 *   plan: Ordered upload plan.
 *   timeout: Timeout in milliseconds.
 *
 * Raises:
 *   UploadStageError: When the input cannot accept the files or the batch does
 *     not settle in time.
 */
async function uploadFiles(page, plan, timeout) {
  const selector = `[data-testid="${UPLOAD_INPUT_TEST_ID}"]`
  const paths = plan.map((entry) => entry.path)

  try {
    await page.setInputFiles(selector, paths)
  } catch {
    throw new UploadStageError(
      'upload_input_failed',
      `Не удалось передать файлы в элемент загрузки '${UPLOAD_INPUT_TEST_ID}': элемент недоступен, отключён, изменился селектор или путь к изображению некорректен.`,
    )
  }

  try {
    await page.waitForFunction(
      ({ documentTestId, rejectedTestId, expected }) => {
        const accepted = document.querySelectorAll(`[data-testid="${documentTestId}"]`).length
        const rejected = document.querySelectorAll(`[data-testid="${rejectedTestId}"]`).length
        return accepted + rejected >= expected
      },
      {
        documentTestId: DOCUMENT_TEST_ID,
        rejectedTestId: REJECTED_TEST_ID,
        expected: paths.length,
      },
      { timeout },
    )
  } catch {
    throw new UploadStageError(
      'upload_timeout',
      `Интерфейс не подтвердил загрузку ${paths.length} документ(ов) за ${timeout} мс.`,
    )
  }
}

/**
 * Read the file names of every upload list entry of a given kind.
 *
 * Args:
 *   page: Playwright page.
 *   testId: `data-testid` of the list entries to read.
 *
 * Returns:
 *   The file names in their displayed order.
 */
async function readFileNames(page, testId) {
  return page.$$eval(
    `[data-testid="${testId}"]`,
    (nodes, attribute) => nodes.map((node) => node.getAttribute(attribute) ?? ''),
    FILE_NAME_ATTRIBUTE,
  )
}

/**
 * Read the file names and rejection codes of the rejected upload entries.
 *
 * Args:
 *   page: Playwright page.
 *
 * Returns:
 *   One entry per rejected file, in display order, with its name and the
 *   application's rejection code.
 */
async function readRejectedEntries(page) {
  return page.$$eval(`[data-testid="${REJECTED_TEST_ID}"]`, (nodes) =>
    nodes.map((node) => ({
      name: node.getAttribute('data-file-name') ?? '',
      code: node.getAttribute('data-error-code') ?? '',
    })),
  )
}

/**
 * Start the recognition run and wait for the whole batch to be processed.
 *
 * The start control is activated exactly like a user would activate it, and
 * the wait then observes the explicit state the interface publishes through
 * the progress element. A batch that reaches a terminal phase with every
 * document accounted for is accepted even when some documents failed
 * individually, because the batch contract keeps processing the rest of the
 * batch after a per-document failure. A whole-batch failure, a partial result
 * or a hang is reported as an error.
 *
 * Args:
 *   page: Playwright page.
 *   expectedCount: Number of documents that must be accounted for.
 *   controlTimeout: Timeout for the start control to become available, in
 *     milliseconds.
 *   timeout: Timeout of the recognition run, in milliseconds.
 *
 * Returns:
 *   The processing outcome described by {@link ProcessingOutcome}.
 *
 * Raises:
 *   UploadStageError: When the run cannot be started, the batch is not
 *     processed within the timeout or the application aborts the whole batch.
 */
async function runProcessingStage(page, expectedCount, controlTimeout, timeout) {
  await startProcessing(page, controlTimeout)

  const snapshot = await waitForProcessing(page, expectedCount, timeout)

  assertProcessingOutcome(snapshot, expectedCount)

  return {
    processedCount: snapshot.completedCount,
    succeededCount: snapshot.succeededCount,
    failedCount: snapshot.failedCount,
  }
}

/**
 * Check that a batch reached a terminal, complete state.
 *
 * Args:
 *   snapshot: Progress snapshot read after the wait, or `null` when the
 *     interface never published one.
 *   expectedCount: Number of documents that must be accounted for.
 *
 * Raises:
 *   UploadStageError: When the batch failed as a whole or did not finish.
 */
function assertProcessingOutcome(snapshot, expectedCount) {
  if (snapshot === null) {
    throw new UploadStageError(
      'processing_timeout',
      'Интерфейс не сообщил состояние обработки пакета.',
    )
  }

  if (snapshot.phase === 'failed') {
    throw new UploadStageError(
      'processing_failed',
      'Приложение сообщило о сбое обработки всего пакета.',
    )
  }

  if (snapshot.completedCount < snapshot.totalCount || snapshot.totalCount < expectedCount) {
    throw new UploadStageError(
      'processing_timeout',
      `Пакет обработан не полностью: обработано ${snapshot.completedCount} из ${expectedCount} документ(ов).`,
    )
  }
}

/**
 * Download the workbook the application produced and store it unmodified.
 *
 * The export control is activated exactly like a user would activate it, the
 * download the browser triggers is captured and saved to the requested path.
 * The file is never opened or rewritten here: only the browser's own download
 * stream is written to disk, so the stored artifact is byte-for-byte the one
 * the application produced.
 *
 * Args:
 *   page: Playwright page.
 *   downloadPath: Absolute path the downloaded workbook is saved to.
 *   timeout: Timeout for the control and the download, in milliseconds.
 *
 * Raises:
 *   UploadStageError: When the export control is missing or cannot be
 *     activated, the application does not trigger a download within the
 *     timeout, or the downloaded file cannot be stored.
 */
async function runDownloadStage(page, downloadPath, timeout) {
  const selector = `[data-testid="${DOWNLOAD_TEST_ID}"]`

  try {
    await page.waitForSelector(selector, { state: 'attached', timeout })
  } catch {
    throw new UploadStageError(
      'download_selector_missing',
      `Не найдена кнопка скачивания результатов '${DOWNLOAD_TEST_ID}'. Возможно, селекторы изменились.`,
    )
  }

  const downloadPromise = page.waitForEvent('download', { timeout })
  // A failing click leaves the wait pending; the no-op catch prevents the
  // rejection from surfacing as an unhandled promise rejection.
  downloadPromise.catch(() => {})

  try {
    await page.click(selector)
  } catch {
    throw new UploadStageError(
      'download_start_failed',
      `Не удалось активировать кнопку скачивания '${DOWNLOAD_TEST_ID}': она недоступна или отключена.`,
    )
  }

  let download
  try {
    download = await downloadPromise
  } catch {
    throw new UploadStageError(
      'download_timeout',
      `Приложение не инициировало скачивание Excel за ${timeout} мс.`,
    )
  }

  try {
    await download.saveAs(downloadPath)
  } catch {
    throw new UploadStageError(
      'download_failed',
      `Не удалось сохранить скачанный Excel в '${downloadPath}'.`,
    )
  }
}

/**
 * Outcome of the processing run.
 *
 * Declared only in the type declarations; this JSDoc keeps the runtime module
 * self-documenting.
 *
 * @typedef {object} ProcessingOutcome
 * @property {number} processedCount Number of documents processed, successful
 *   or not.
 * @property {number} succeededCount Number of documents processed successfully.
 * @property {number} failedCount Number of documents that failed processing.
 */

/**
 * Options of {@link runUploadOnBrowser}.
 *
 * Declared only in the type declarations; this JSDoc keeps the runtime module
 * self-documenting.
 *
 * @typedef {object} RunUploadOnBrowserOptions
 * @property {string} appUrl Base URL of the deployed application.
 * @property {Array<{file: string, path: string}>} plan Ordered upload plan.
 * @property {number} timeout Timeout of the navigation and selector waits.
 * @property {number} processingTimeout Timeout of the recognition run.
 * @property {string} [downloadPath] Destination of the produced workbook.
 */

/**
 * Activate the start control of the recognition run.
 *
 * Args:
 *   page: Playwright page.
 *   timeout: Timeout for the control to become available, in milliseconds.
 *
 * Raises:
 *   UploadStageError: When the control is missing or cannot be activated.
 */
async function startProcessing(page, timeout) {
  const selector = `[data-testid="${START_PROCESSING_TEST_ID}"]`

  try {
    await page.waitForSelector(selector, { state: 'attached', timeout })
  } catch {
    throw new UploadStageError(
      'processing_start_failed',
      `Не найдена кнопка запуска распознавания '${START_PROCESSING_TEST_ID}'. Возможно, селекторы изменились.`,
    )
  }

  try {
    await page.click(selector)
  } catch {
    throw new UploadStageError(
      'processing_start_failed',
      `Не удалось запустить распознавание: кнопка '${START_PROCESSING_TEST_ID}' недоступна или отключена.`,
    )
  }
}

/**
 * Wait until the interface reports a finished batch run.
 *
 * The predicate is evaluated inside the page, so it only depends on the
 * documented `data-testid` and `data-*` attributes of the progress element and
 * never on a fixed delay. It returns as soon as the batch reaches a terminal
 * phase; any other phase, including a partial result, keeps the wait running
 * until the timeout.
 *
 * Args:
 *   page: Playwright page.
 *   expectedCount: Number of documents that must be accounted for.
 *   timeout: Timeout of the recognition run, in milliseconds.
 *
 * Returns:
 *   The progress snapshot read once the batch finished.
 *
 * Raises:
 *   UploadStageError: When the batch does not finish within the timeout.
 */
async function waitForProcessing(page, expectedCount, timeout) {
  try {
    await page.waitForFunction(
      ({ testId, phaseAttribute, completedAttribute, totalAttribute, expected }) => {
        const progress = document.querySelector(`[data-testid="${testId}"]`)
        if (progress === null) {
          return false
        }

        const phase = progress.getAttribute(phaseAttribute)
        if (phase === 'failed') {
          return true
        }

        if (phase !== 'completed') {
          return false
        }

        const completed = Number(progress.getAttribute(completedAttribute))
        const total = Number(progress.getAttribute(totalAttribute))
        return total >= expected && completed >= total
      },
      {
        testId: PROCESSING_PROGRESS_TEST_ID,
        phaseAttribute: PROCESSING_PHASE_ATTRIBUTE,
        completedAttribute: PROCESSING_COMPLETED_ATTRIBUTE,
        totalAttribute: PROCESSING_TOTAL_ATTRIBUTE,
        expected: expectedCount,
      },
      { timeout },
    )
  } catch {
    throw new UploadStageError(
      'processing_timeout',
      `Пакет не обработан за ${timeout} мс: обработаны не все документы или приложение зависло.`,
    )
  }

  const snapshot = await readProcessingSnapshot(page)
  if (snapshot === null) {
    throw new UploadStageError(
      'processing_timeout',
      'Интерфейс не сообщил состояние обработки пакета.',
    )
  }

  return snapshot
}

/**
 * Read the state published by the batch progress element.
 *
 * Args:
 *   page: Playwright page.
 *
 * Returns:
 *   The progress snapshot, or `null` when the element is absent.
 */
async function readProcessingSnapshot(page) {
  const snapshot = await page.$$eval(
    `[data-testid="${PROCESSING_PROGRESS_TEST_ID}"]`,
    (nodes, attributes) => {
      const progress = nodes[0]
      if (progress === undefined) {
        return null
      }

      const readNumber = (name) => {
        const value = Number(progress.getAttribute(name))
        return Number.isFinite(value) ? value : 0
      }

      return {
        phase: progress.getAttribute(attributes.phase) ?? '',
        completedCount: readNumber(attributes.completed),
        totalCount: readNumber(attributes.total),
        succeededCount: readNumber(attributes.succeeded),
        failedCount: readNumber(attributes.failed),
      }
    },
    {
      phase: PROCESSING_PHASE_ATTRIBUTE,
      completed: PROCESSING_COMPLETED_ATTRIBUTE,
      total: PROCESSING_TOTAL_ATTRIBUTE,
      succeeded: PROCESSING_SUCCEEDED_ATTRIBUTE,
      failed: PROCESSING_FAILED_ATTRIBUTE,
    },
  )

  return snapshot
}
