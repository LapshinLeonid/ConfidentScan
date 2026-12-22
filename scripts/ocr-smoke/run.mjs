// Functional post-deploy smoke test for both products.
//
// Drives the real deployed application in real headless Chromium through
// Playwright and runs the actual OCR pipeline: it uploads the committed
// synthetic document through the real file input, starts recognition through
// the interface and checks that the run finishes without errors and returns a
// result of the expected shape. The Medical Parser recognizes with its fixed
// settings (PaddleOCR with preprocessing enabled), while the Reader still
// selects PaddleOCR and enables preprocessing through its own controls. Nothing
// is stubbed, so a green run proves the whole browser path works, not merely
// that the HTML shell answers. The check never asserts recognised text or
// extracted field values: OCR quality is covered by the dedicated quality
// tests, so a low-quality but valid result must not fail a deploy.
//
// `DEPLOY_APP` selects the profile (`medical` or `reader`), `APP_URL` the base
// URL and `IMAGE_TAG` the expected build identity (falling back to the commit
// tag the deploy uses). A `sha-<short-sha>` tag must equal the rendered
// `data-app-commit`, a `vX.Y.Z` tag must equal the rendered `data-app-version`;
// a missing or default metadata value fails the check. Diagnostics never
// contain the uploaded image, the recognised text, the workbook, screenshots or
// secrets.

// The predicates handed to `page.waitForFunction` are serialized and evaluated
// inside the browser, where `document` is a global this module does not see.
/* global document */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import XLSX from 'xlsx'

import { EXPECTED_HEADERS, FIXTURE_PATH } from './expected.mjs'

/** Profile that exercises the Medical Parser batch page. */
export const MEDICAL_PROFILE = 'medical'

/** Profile that exercises the OCR Reader page. */
export const READER_PROFILE = 'reader'

/** OCR engine both scenarios must select. */
export const PADDLEOCR_ENGINE_ID = 'paddleocr'

/** `data-testid` of the rendered root element of the Medical Parser. */
export const MEDICAL_ROOT_TEST_ID = 'batch-processing-page'

/** `data-testid` of the rendered root element of the OCR Reader. */
export const READER_ROOT_TEST_ID = 'reader-app'

/** Attribute that carries the running bundle version. */
export const APP_VERSION_ATTRIBUTE = 'data-app-version'

/** Attribute that carries the running bundle commit. */
export const APP_COMMIT_ATTRIBUTE = 'data-app-commit'

/** Default timeout for navigation and element readiness, in milliseconds. */
export const DEFAULT_PAGE_TIMEOUT_MS = 60_000

/** Default timeout for the OCR engine to finish loading, in milliseconds. */
export const DEFAULT_ENGINE_TIMEOUT_MS = 300_000

/** Default timeout for a recognition run to finish, in milliseconds. */
export const DEFAULT_PROCESSING_TIMEOUT_MS = 300_000

/** Default timeout for the workbook download, in milliseconds. */
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000

/** Upper bound of the whole browser stage, in milliseconds. */
export const DEFAULT_TOTAL_TIMEOUT_MS = 480_000

/** Version placeholder the build falls back to when none is provided. */
const DEFAULT_APP_VERSION = '0.0.0-dev'

/** Commit placeholder the build falls back to when none is provided. */
const DEFAULT_APP_COMMIT = 'unknown'

/** Shape of a commit tag produced from a git short SHA. */
const SHA_TAG_PATTERN = /^sha-([0-9a-f]{7,40})$/i

/** Shape of a release tag. */
const RELEASE_TAG_PATTERN = /^v(\d+\.\d+\.\d+)$/

/** Error raised when the smoke test cannot succeed. */
export class SmokeError extends Error {
  /** Args: stable machine-readable code and a human-readable message. */
  constructor(code, message) {
    super(message)
    this.name = 'SmokeError'
    this.code = code
  }
}

/** Resolve and validate the runner configuration from the environment. */
export function resolveSmokeConfig(env = process.env) {
  const profile = env.DEPLOY_APP && env.DEPLOY_APP.length > 0 ? env.DEPLOY_APP : MEDICAL_PROFILE
  if (profile !== MEDICAL_PROFILE && profile !== READER_PROFILE) {
    throw new SmokeError(
      'invalid_profile',
      `Недопустимый профиль DEPLOY_APP '${profile}' (ожидается medical или reader).`,
    )
  }

  const appUrl = env.APP_URL
  if (typeof appUrl !== 'string' || appUrl.length === 0) {
    throw new SmokeError('missing_app_url', 'APP_URL не задан.')
  }
  let parsed
  try {
    parsed = new URL(appUrl)
  } catch {
    throw new SmokeError('invalid_app_url', `APP_URL '${appUrl}' не является корректным URL.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SmokeError('invalid_app_url', 'APP_URL должен использовать http или https.')
  }

  const imageTag = resolveImageTag(env)
  expectedIdentity(imageTag)
  return { profile, appUrl: appUrl.replace(/\/+$/, ''), imageTag }
}

/** Resolve the image tag the deploy intended. */
export function resolveImageTag(env) {
  if (typeof env.IMAGE_TAG === 'string' && env.IMAGE_TAG.length > 0) {
    return env.IMAGE_TAG
  }
  if (
    typeof env.SOURCECRAFT_COMMIT_SHORT_SHA === 'string' &&
    env.SOURCECRAFT_COMMIT_SHORT_SHA.length > 0
  ) {
    return `sha-${env.SOURCECRAFT_COMMIT_SHORT_SHA}`
  }
  throw new SmokeError(
    'unresolved_tag',
    'Не удалось определить ожидаемый тег: IMAGE_TAG пуст, а SOURCECRAFT_COMMIT_SHORT_SHA недоступен.',
  )
}

/** Derive the expected build identity from an image tag. */
export function expectedIdentity(tag) {
  const sha = SHA_TAG_PATTERN.exec(tag)
  if (sha !== null) {
    return { commit: sha[1].toLowerCase(), version: null }
  }
  const release = RELEASE_TAG_PATTERN.exec(tag)
  if (release !== null) {
    return { commit: null, version: release[1] }
  }
  throw new SmokeError(
    'invalid_tag',
    `Недопустимый IMAGE_TAG '${tag}' (ожидается sha-<short-sha> или vX.Y.Z).`,
  )
}

/** Verify the rendered build identity against the expected tag. */
export function verifyBuildIdentity({ tag, version, commit }) {
  const expected = expectedIdentity(tag)

  if (version === null || commit === null) {
    throw new SmokeError(
      'identity_missing',
      'Приложение не опубликовало метаданные сборки (data-app-version/data-app-commit).',
    )
  }

  if (expected.commit !== null) {
    if (commit === DEFAULT_APP_COMMIT) {
      throw new SmokeError('identity_default', 'Commit сборки остался значением по умолчанию.')
    }
    if (commit.toLowerCase() !== expected.commit) {
      throw new SmokeError(
        'identity_mismatch',
        `Commit развёрнутой сборки '${commit}' не совпадает с тегом '${tag}'.`,
      )
    }
    return
  }

  if (version === DEFAULT_APP_VERSION) {
    throw new SmokeError('identity_default', 'Версия сборки осталась значением по умолчанию.')
  }
  if (version !== expected.version) {
    throw new SmokeError(
      'identity_mismatch',
      `Версия развёрнутой сборки '${version}' не совпадает с тегом '${tag}'.`,
    )
  }
}

/** Normalize a string for tolerant comparison: case-folded, whitespace-collapsed. */
export function normalizeSmokeText(value) {
  return String(value ?? '')
    .toLocaleLowerCase('ru-RU')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Verify the structure of the exported workbook against the export contract.
 *
 * Only the shape is checked: the header row must carry the fixed column
 * captions in order and the single-document batch must export exactly one data
 * row. The data cells themselves are deliberately not inspected, so an empty or
 * low-quality extraction still passes as long as it produced a structurally
 * valid workbook.
 */
export function verifyWorkbookStructure(grid) {
  const rows = Array.isArray(grid) ? grid : []
  const header = rows[0]
  if (!Array.isArray(header)) {
    throw new SmokeError('workbook_empty', 'Экспортированный файл не содержит заголовков.')
  }

  for (let index = 0; index < EXPECTED_HEADERS.length; index += 1) {
    if (normalizeSmokeText(header[index]) !== normalizeSmokeText(EXPECTED_HEADERS[index])) {
      throw new SmokeError(
        'workbook_header_mismatch',
        `Заголовок столбца ${index + 1} не совпадает с ожидаемым.`,
      )
    }
  }

  const dataRows = rows.slice(1).filter((row) => Array.isArray(row))
  if (dataRows.length !== 1) {
    throw new SmokeError(
      'workbook_row_count',
      `Ожидалась ровно одна строка данных, получено ${dataRows.length}.`,
    )
  }
}

/** Selector of an element by its `data-testid`. */
function testId(id) {
  return `[data-testid="${id}"]`
}

/** Run the whole functional smoke test against one deployed application. */
export async function runFunctionalSmoke(options) {
  const {
    profile,
    appUrl,
    imageTag,
    chromium,
    fixturePath = FIXTURE_PATH,
    pageTimeoutMs = DEFAULT_PAGE_TIMEOUT_MS,
    engineTimeoutMs = DEFAULT_ENGINE_TIMEOUT_MS,
    processingTimeoutMs = DEFAULT_PROCESSING_TIMEOUT_MS,
    downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
    totalTimeoutMs = DEFAULT_TOTAL_TIMEOUT_MS,
    log = () => {},
  } = options

  if (profile !== MEDICAL_PROFILE && profile !== READER_PROFILE) {
    throw new SmokeError('invalid_profile', `Недопустимый профиль '${profile}'.`)
  }

  const rootTestId = profile === READER_PROFILE ? READER_ROOT_TEST_ID : MEDICAL_ROOT_TEST_ID
  const workDir = mkdtempSync(join(tmpdir(), 'ocr-smoke-'))
  const downloadPath = join(workDir, 'smoke-result.xlsx')

  const launcher = chromium ?? (await loadChromium())
  let browser
  let timer
  try {
    browser = await launch(launcher)
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new SmokeError(
              'total_timeout',
              `Функциональный smoke-test не уложился в ${totalTimeoutMs} мс.`,
            ),
          ),
        totalTimeoutMs,
      )
    })

    const shared = { appUrl, imageTag, rootTestId, fixturePath, pageTimeoutMs, log }
    const scenario =
      profile === READER_PROFILE
        ? runReaderScenario(browser, { ...shared, engineTimeoutMs, processingTimeoutMs })
        : runMedicalScenario(browser, {
            ...shared,
            processingTimeoutMs,
            downloadTimeoutMs,
            downloadPath,
          })

    await Promise.race([scenario, timeout])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    if (browser !== undefined) {
      try {
        await browser.close()
      } catch {
        // A failing close must not mask the primary failure.
      }
    }
    rmSync(workDir, { recursive: true, force: true })
  }
}

/** Import the Chromium launcher lazily so unit tests need no browser binaries. */
async function loadChromium() {
  try {
    const playwright = await import('playwright-core')
    return playwright.chromium
  } catch {
    throw new SmokeError(
      'browser_launch_failed',
      'Не удалось загрузить Playwright. Проверьте установку зависимостей.',
    )
  }
}

/** Launch a browser, reporting a stable error on failure. */
async function launch(launcher) {
  try {
    return await launcher.launch({ headless: true })
  } catch {
    throw new SmokeError(
      'browser_launch_failed',
      'Не удалось запустить Chromium. Проверьте окружение браузера.',
    )
  }
}

/** Create a context and page, navigate to the application and read identity. */
async function openApp(browser, { appUrl, imageTag, rootTestId, pageTimeoutMs, log }) {
  const context = await browser.newContext({ acceptDownloads: true })
  const page = await context.newPage()
  try {
    await page.goto(appUrl, { waitUntil: 'domcontentloaded', timeout: pageTimeoutMs })
    await page.waitForSelector(testId(rootTestId), { state: 'attached', timeout: pageTimeoutMs })
  } catch {
    await context.close().catch(() => {})
    throw new SmokeError('app_unreachable', 'Не удалось открыть развёрнутое приложение в браузере.')
  }

  try {
    const identity = await page.$eval(
      testId(rootTestId),
      (element, attributes) => ({
        version: element.getAttribute(attributes.version),
        commit: element.getAttribute(attributes.commit),
      }),
      { version: APP_VERSION_ATTRIBUTE, commit: APP_COMMIT_ATTRIBUTE },
    )
    log(
      `identity expected=${imageTag} version=${identity.version ?? 'none'} commit=${identity.commit ?? 'none'}`,
    )
    verifyBuildIdentity({ tag: imageTag, version: identity.version, commit: identity.commit })
  } catch (error) {
    await context.close().catch(() => {})
    throw error
  }

  return { context, page }
}

/** Select PaddleOCR and wait until the engine is ready. */
async function selectPaddleOcr(page, selectTestId, statusTestId, engineTimeoutMs, pageTimeoutMs) {
  try {
    await page.waitForSelector(testId(selectTestId), { state: 'attached', timeout: pageTimeoutMs })
    await page.selectOption(testId(selectTestId), PADDLEOCR_ENGINE_ID)
  } catch {
    throw new SmokeError(
      'engine_unavailable',
      `Движок '${PADDLEOCR_ENGINE_ID}' недоступен в развёрнутой сборке.`,
    )
  }

  try {
    await page.waitForFunction(
      ({ testId: id, attribute, ready, failed }) => {
        const status = document.querySelector(`[data-testid="${id}"]`)
        if (status === null) {
          return false
        }
        const value = status.getAttribute(attribute)
        return value === ready || value === failed
      },
      { testId: statusTestId, attribute: 'data-status', ready: 'ready', failed: 'error' },
      { timeout: engineTimeoutMs },
    )
  } catch {
    throw new SmokeError(
      'engine_init_timeout',
      `Движок '${PADDLEOCR_ENGINE_ID}' не завершил инициализацию за ${engineTimeoutMs} мс.`,
    )
  }

  const status = await page.$eval(
    testId(statusTestId),
    (element) => element.getAttribute('data-status') ?? '',
  )
  if (status !== 'ready') {
    throw new SmokeError(
      'engine_init_failed',
      `Движок '${PADDLEOCR_ENGINE_ID}' сообщил об ошибке инициализации.`,
    )
  }
}

/** Enable the preprocessing checkbox through the real control. */
async function enablePreprocessing(page, testIdValue) {
  try {
    await page.check(testId(testIdValue))
  } catch {
    throw new SmokeError(
      'preprocessing_toggle_failed',
      'Не удалось включить предобработку изображений.',
    )
  }
}

/**
 * Verify the structure of the Reader result section.
 *
 * A finished run must render the recognised-text field and at least one
 * per-file entry, proving the application produced a structured outcome for an
 * input file. The per-file list container is rendered from the first display
 * (including the empty state), so asserting on it would be vacuous; the check
 * targets an individual per-file entry instead. The text itself is never
 * inspected, so an empty or low-quality recognition is a valid result as long
 * as at least one entry is rendered.
 */
async function verifyReaderResultStructure(page) {
  if ((await page.$(testId('reader-result'))) === null) {
    throw new SmokeError(
      'reader_result_missing',
      'Reader не отобразил поле с результатом распознавания.',
    )
  }
  if ((await page.$(testId('reader-result-file'))) === null) {
    throw new SmokeError(
      'reader_result_structure',
      'Reader не отобразил результат ни для одного файла.',
    )
  }
}

/** Run the OCR Reader scenario on an opened page. */
async function runReaderScenario(browser, options) {
  const {
    appUrl,
    imageTag,
    rootTestId,
    fixturePath,
    pageTimeoutMs,
    engineTimeoutMs,
    processingTimeoutMs,
    log,
  } = options
  const { context, page } = await openApp(browser, {
    appUrl,
    imageTag,
    rootTestId,
    pageTimeoutMs,
    log,
  })
  try {
    await page.evaluate(() => {
      for (const details of document.querySelectorAll('details')) {
        details.open = true
      }
    })
    await selectPaddleOcr(
      page,
      'reader-engine-select',
      'reader-engine-status',
      engineTimeoutMs,
      pageTimeoutMs,
    )
    await enablePreprocessing(page, 'reader-preprocessing-toggle')

    try {
      await page.setInputFiles(testId('reader-file-input'), fixturePath)
    } catch {
      throw new SmokeError('upload_failed', 'Не удалось загрузить файл через поле выбора.')
    }
    try {
      await page.click(testId('reader-start'))
    } catch {
      throw new SmokeError('start_failed', 'Не удалось запустить распознавание в Reader.')
    }

    await waitForProcessing(page, 'reader-progress', processingTimeoutMs)

    if ((await page.$(testId('reader-partial-errors'))) !== null) {
      throw new SmokeError('reader_partial_errors', 'Reader сообщил об ошибке обработки файла.')
    }
    await verifyReaderResultStructure(page)
  } finally {
    await context.close().catch(() => {})
  }
}

/** Run the Medical Parser scenario on an opened page. */
async function runMedicalScenario(browser, options) {
  const {
    appUrl,
    imageTag,
    rootTestId,
    fixturePath,
    downloadPath,
    pageTimeoutMs,
    processingTimeoutMs,
    downloadTimeoutMs,
    log,
  } = options
  const { context, page } = await openApp(browser, {
    appUrl,
    imageTag,
    rootTestId,
    pageTimeoutMs,
    log,
  })
  try {
    // The Medical Parser fixes its recognition settings: it always uses
    // PaddleOCR with preprocessing enabled and exposes no engine or
    // preprocessing control, so the scenario uploads and starts directly.
    try {
      await page.setInputFiles(testId('batch-upload-input'), fixturePath)
    } catch {
      throw new SmokeError('upload_failed', 'Не удалось загрузить файл через поле выбора.')
    }
    try {
      await page.click(testId('batch-start-processing'))
    } catch {
      throw new SmokeError('start_failed', 'Не удалось запустить обработку в Medical Parser.')
    }

    await waitForProcessing(page, 'processing-progress', processingTimeoutMs)
    const failed = await page.$eval(testId('processing-progress'), (element) =>
      Number(element.getAttribute('data-failed-count') ?? '0'),
    )
    if (failed > 0) {
      throw new SmokeError(
        'medical_document_failed',
        'Medical Parser сообщил об ошибке обработки документа.',
      )
    }

    await downloadWorkbook(page, downloadTimeoutMs, downloadPath)
    verifyWorkbookStructure(readWorkbook(downloadPath))
  } finally {
    await context.close().catch(() => {})
  }
}

/** Wait until a progress element reports a completed batch. */
async function waitForProcessing(page, progressTestId, timeout) {
  try {
    await page.waitForFunction(
      ({ testId: id }) => {
        const progress = document.querySelector(`[data-testid="${id}"]`)
        if (progress === null) {
          return false
        }
        const phase = progress.getAttribute('data-phase')
        if (phase === 'failed') {
          return true
        }
        if (phase !== 'completed') {
          return false
        }
        const completed = Number(progress.getAttribute('data-completed-count'))
        const total = Number(progress.getAttribute('data-total-count'))
        return total >= 1 && completed >= total
      },
      { testId: progressTestId },
      { timeout },
    )
  } catch {
    throw new SmokeError('processing_timeout', `Обработка не завершилась за ${timeout} мс.`)
  }

  const phase = await page.$eval(
    testId(progressTestId),
    (element) => element.getAttribute('data-phase') ?? '',
  )
  if (phase !== 'completed') {
    throw new SmokeError('processing_failed', 'Приложение сообщило о сбое обработки.')
  }
}

/** Trigger the real export control and store the produced workbook. */
async function downloadWorkbook(page, timeout, downloadPath) {
  const downloadPromise = page.waitForEvent('download', { timeout })
  downloadPromise.catch(() => {})
  try {
    await page.click(testId('export-download'))
  } catch {
    throw new SmokeError('download_start_failed', 'Не удалось активировать скачивание Excel.')
  }

  let download
  try {
    download = await downloadPromise
  } catch {
    throw new SmokeError(
      'download_timeout',
      `Приложение не инициировало скачивание Excel за ${timeout} мс.`,
    )
  }
  try {
    await download.saveAs(downloadPath)
  } catch {
    throw new SmokeError('download_failed', 'Не удалось сохранить скачанный Excel.')
  }
}

/** Read a workbook into a row grid, reporting a stable error on failure. */
function readWorkbook(path) {
  try {
    const workbook = XLSX.read(readFileSync(path), { type: 'buffer' })
    const sheetName = workbook.SheetNames[0]
    const sheet = sheetName === undefined ? undefined : workbook.Sheets[sheetName]
    if (sheet === undefined) {
      throw new Error('empty')
    }
    return XLSX.utils.sheet_to_json(sheet, { header: 1, blankrows: false })
  } catch {
    throw new SmokeError('workbook_unreadable', 'Экспортированный Excel не удалось прочитать.')
  }
}

/** Entry point of the CLI. */
export async function main(env = process.env) {
  const startedAt = Date.now()
  let config
  try {
    config = resolveSmokeConfig(env)
  } catch (error) {
    const reason = error instanceof SmokeError ? error.message : 'Неизвестная ошибка конфигурации.'
    process.stderr.write(`[ocr-smoke] ${reason}\n`)
    return 2
  }

  const log = (message) => process.stdout.write(`[ocr-smoke] ${message}\n`)
  log(`starting profile=${config.profile} expected=${config.imageTag}`)

  try {
    await runFunctionalSmoke({ ...config, log })
    log(`passed profile=${config.profile} durationMs=${Date.now() - startedAt}`)
    return 0
  } catch (error) {
    const reason = error instanceof SmokeError ? error.message : 'Неизвестная ошибка smoke-test.'
    process.stderr.write(
      `[ocr-smoke] failed profile=${config.profile} durationMs=${Date.now() - startedAt} reason=${reason}\n`,
    )
    return 1
  }
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  main().then((code) => {
    process.exitCode = code
  })
}
