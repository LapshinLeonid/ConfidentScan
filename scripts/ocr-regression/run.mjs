#!/usr/bin/env node
//
// Entry point of the OCR regression scenario.
//
// The launcher `scripts/run-ocr-regression.sh` resolves the configuration and
// hands it over through the environment. The first stage is always the
// pre-flight validation of the input set: an inconsistent set must terminate
// the scenario with exit code `2` before any browser is started, so validation
// always runs first and nothing else touches the test set when it fails.
//
// The scenario has two modes, selected by `OCR_REGRESSION_ENGINES`:
//
//   * the fixed product policy (PaddleOCR with image preprocessing enabled)
//     keeps the original scenario: the deployed production build is opened by
//     URL, every image is uploaded through the real file input as one batch,
//     the batch is processed through the real «Запустить распознавание»
//     control, the produced workbook is downloaded and compared with the
//     reference set, and a `report.json` is written into the run directory.
//     The Medical Parser interface fixes the engine and preprocessing policy
//     and offers no control for either, so this mode never selects an engine
//     or enables diagnostics through the interface;
//
//   * any other configuration (another engine, several engines or a
//     preprocessing mode other than the fixed one) selects the research
//     scenario: each variant is run through the unlisted recognition-probe page
//     of the same production build, which reuses the production services with
//     an explicitly requested engine, preprocessing mode and layout mode. Each
//     variant is measured (initialization, per-image time, peak memory) and
//     compared field by field. Two or more variants write a
//     `comparative-report.json` with the per-variant accuracy over the four
//     target fields, the performance figures, conclusions and recommendations;
//     a single variant writes the ordinary `report.json`. A variant the
//     deployment does not offer is reported as explicitly unavailable, never as
//     a silent pass, and a requested configuration that was not applied is
//     reported as a configuration mismatch.
//
// The comparison pairs the `i`-th actual row with the `i`-th reference row,
// because the browser stage verified that the interface kept the upload order.
// All four target fields are compared for every document with safe whitespace
// normalization (and a numeric comparison for the days field). Reports never
// carry recognised values: mismatches are described by file name and field
// name only, so CI and SSH logs stay free of medical data. A detailed report
// with the expected and actual values is written only behind the explicit
// opt-in flag and only into a protected directory.
//
// Every run gets its own `run-YYYYMMDD-HHMMSS` directory under the report root,
// so parallel or repeated runs never overwrite each other's results.
//
// `OCR_REGRESSION_BROWSER_MODULE` is an internal override used by the tests; it
// is not part of the public interface and defaults to `playwright-core`.

import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_ENGINE_INIT_TIMEOUT_MS,
  DEFAULT_PROCESSING_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  UploadStageError,
  buildUploadPlan,
  exitCodeForUploadError,
  runUploadStage,
} from './browser.mjs'
import {
  CompareStageError,
  compareDocuments,
  exitCodeForCompareError,
  readActualRows,
} from './compare.mjs'
import { DatasetValidationError, validateDataset } from './dataset.mjs'
import {
  EngineListError,
  buildRunVariants,
  parseEngineList,
  parsePreprocessingModes,
} from './engines.mjs'
import { runProbeStage } from './probe.mjs'
import {
  COMPARATIVE_REPORT_FILE_NAME,
  buildComparativeReport,
  buildEngineMetrics,
  buildUnavailableEngineMetrics,
  formatComparativeTextReport,
  writeComparativeReport,
} from './comparison.mjs'
import { parseDiagnosticsDocuments, summarizeRawMetrics } from './rawMetrics.mjs'
import {
  DETAILED_REPORT_FILE_NAME,
  JSON_REPORT_FILE_NAME,
  ReportStageError,
  buildDetailedReport,
  buildJsonReport,
  exitCodeForReportError,
  formatTextReport,
  writeDetailedReport,
  writeJsonReport,
} from './report.mjs'
import {
  ResultStageError,
  actualWorkbookPath,
  createRunDirectory,
  diagnosticsReportPath,
  exitCodeForResultError,
  formatRunTimestamp,
  validateActualWorkbook,
} from './result.mjs'

/** Prefix used for every diagnostic line. */
const PROGRAM = 'run-ocr-regression'

/**
 * Identifier of the OCR engine of the fixed Medical Parser product policy.
 *
 * The product scenario is only used when the requested engine list is exactly
 * this engine, because the product interface fixes its recognition policy and
 * offers no way to select another engine.
 */
const PRODUCT_OCR_ENGINE_ID = 'paddleocr'

/**
 * Write a diagnostic line to stderr and terminate with the given exit code.
 *
 * Args:
 *   message: Human-readable explanation.
 *   code: Process exit code.
 */
function fail(message, code) {
  process.stderr.write(`${PROGRAM}: ${message}\n`)
  process.exit(code)
}

/**
 * Resolve the timeout of the browser stage from the environment.
 *
 * Returns:
 *   The configured timeout in milliseconds, or the built-in default.
 *
 * Raises:
 *   Terminates the process with exit code `2` when the value is not a positive
 *   number.
 */
function readTimeoutMs() {
  const raw = process.env.OCR_REGRESSION_TIMEOUT_MS
  if (raw === undefined || raw === '') {
    return DEFAULT_TIMEOUT_MS
  }

  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    fail(`OCR_REGRESSION_TIMEOUT_MS must be a positive number, got '${raw}'`, 2)
  }
  return value
}

/**
 * Resolve the timeout of the batch processing stage from the environment.
 *
 * Returns:
 *   The configured timeout in milliseconds, or the built-in default.
 *
 * Raises:
 *   Terminates the process with exit code `2` when the value is not a positive
 *   number.
 */
function readProcessingTimeoutMs() {
  const raw = process.env.OCR_REGRESSION_PROCESSING_TIMEOUT_MS
  if (raw === undefined || raw === '') {
    return DEFAULT_PROCESSING_TIMEOUT_MS
  }

  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    fail(`OCR_REGRESSION_PROCESSING_TIMEOUT_MS must be a positive number, got '${raw}'`, 2)
  }
  return value
}

/**
 * Resolve the timeout of the engine initialization wait from the environment.
 *
 * Loading an OCR engine is a cold, heavy operation, so its wait is bounded by
 * a dedicated timeout rather than by the navigation timeout. The value is on
 * the scale of the processing timeout by default.
 *
 * Returns:
 *   The configured timeout in milliseconds, or the built-in default.
 *
 * Raises:
 *   Terminates the process with exit code `2` when the value is not a positive
 *   number.
 */
function readEngineInitTimeoutMs() {
  const raw = process.env.OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS
  if (raw === undefined || raw === '') {
    return DEFAULT_ENGINE_INIT_TIMEOUT_MS
  }

  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    fail(`OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS must be a positive number, got '${raw}'`, 2)
  }
  return value
}

/**
 * Resolve the report root that holds the per-run artifact directories.
 *
 * Returns:
 *   The configured report root.
 *
 * Raises:
 *   Terminates the process with exit code `2` when it is not configured.
 */
function readReportDir() {
  const reportDir = process.env.OCR_REGRESSION_REPORT_DIR
  if (reportDir === undefined || reportDir === '') {
    fail('OCR_REGRESSION_REPORT_DIR is required', 2)
  }
  return reportDir
}

/**
 * Resolve the optional build version or identifier of the deployed application.
 *
 * Returns:
 *   The trimmed value of `OCR_REGRESSION_APP_VERSION`, or `null` when it is not
 *   configured. A missing version never breaks the report.
 */
function readAppVersion() {
  const raw = process.env.OCR_REGRESSION_APP_VERSION
  if (raw === undefined) {
    return null
  }
  const value = raw.trim()
  return value === '' ? null : value
}

/**
 * Whether the caller explicitly opted into the detailed local report.
 *
 * Returns:
 *   `true` only when `OCR_REGRESSION_DETAILED_REPORT` is `1` or `true`.
 */
function isDetailedReportEnabled() {
  const raw = process.env.OCR_REGRESSION_DETAILED_REPORT
  return raw === '1' || raw === 'true'
}

/**
 * Whether the caller explicitly opted into collecting raw-OCR diagnostics.
 *
 * The diagnostics report carries recognised medical text, so it is only ever
 * collected into a protected local directory and only behind an explicit flag.
 *
 * Returns:
 *   `true` only when `OCR_REGRESSION_DIAGNOSTICS` is `1` or `true`.
 */
function isDiagnosticsEnabled() {
  const raw = process.env.OCR_REGRESSION_DIAGNOSTICS
  return raw === '1' || raw === 'true'
}

/**
 * Resolve the protected directory that holds medical artifacts.
 *
 * Returns:
 *   The configured protected directory.
 *
 * Raises:
 *   Terminates the process with exit code `2` when it is not configured.
 */
function readProtectedReportDir() {
  const dir = process.env.OCR_REGRESSION_PROTECTED_REPORT_DIR
  if (dir === undefined || dir === '') {
    fail(
      'OCR_REGRESSION_PROTECTED_REPORT_DIR is required when the detailed report or diagnostics are enabled',
      2,
    )
  }
  return dir
}

/**
 * Load the Chromium launcher.
 *
 * Returns:
 *   The launcher from an explicit test module, or `undefined` so that the
 *   browser stage imports `playwright-core` itself.
 */
async function loadChromiumOverride() {
  const moduleName = process.env.OCR_REGRESSION_BROWSER_MODULE
  if (moduleName === undefined || moduleName === '') {
    return undefined
  }

  const module = await import(moduleName)
  return module.chromium
}

/**
 * Map a stage failure onto the exit code of the scenario.
 *
 * Args:
 *   error: Failure raised by one of the scenario stages.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
function exitCodeForStageError(error) {
  if (error instanceof UploadStageError) {
    return exitCodeForUploadError(error)
  }
  if (error instanceof ResultStageError) {
    return exitCodeForResultError(error)
  }
  if (error instanceof CompareStageError) {
    return exitCodeForCompareError(error)
  }
  return 3
}

/**
 * Run the whole scenario.
 *
 * Raises:
 *   Terminates the process with a stable exit code on any failure.
 */
async function main() {
  const startedAt = new Date()

  const dataDir = process.env.OCR_REGRESSION_DATA_DIR
  if (dataDir === undefined || dataDir === '') {
    fail('OCR_REGRESSION_DATA_DIR is required', 2)
  }

  const appUrl = process.env.OCR_REGRESSION_APP_URL
  if (appUrl === undefined || appUrl === '') {
    fail('OCR_REGRESSION_APP_URL is required', 2)
  }

  const timeoutMs = readTimeoutMs()
  const processingTimeoutMs = readProcessingTimeoutMs()
  const engineInitTimeoutMs = readEngineInitTimeoutMs()

  let engineIds
  try {
    engineIds = parseEngineList(process.env.OCR_REGRESSION_ENGINES)
  } catch (error) {
    if (error instanceof EngineListError) {
      fail(error.message, 2)
    }
    throw error
  }

  let preprocessingModes
  try {
    preprocessingModes = parsePreprocessingModes(process.env.OCR_REGRESSION_PREPROCESSING_MODES)
  } catch (error) {
    if (error instanceof EngineListError) {
      fail(error.message, 2)
    }
    throw error
  }

  const variants = buildRunVariants(engineIds, preprocessingModes)

  let dataset
  try {
    dataset = validateDataset(dataDir)
  } catch (error) {
    if (error instanceof DatasetValidationError) {
      fail(error.message, 2)
    }
    throw error
  }

  process.stdout.write(`${PROGRAM}: input set validated: ${dataset.rows.length} document(s)\n`)
  process.stdout.write(`${PROGRAM}: engines: ${engineIds.join(', ')}\n`)
  process.stdout.write(
    `${PROGRAM}: preprocessing: ${preprocessingModes.map((enabled) => (enabled ? 'on' : 'off')).join(', ')}\n`,
  )

  const reportDir = readReportDir()
  const timestamp = formatRunTimestamp(new Date())

  let runDir
  try {
    runDir = createRunDirectory(reportDir, timestamp)
  } catch (error) {
    if (error instanceof ResultStageError) {
      fail(error.message, exitCodeForResultError(error))
    }
    throw error
  }

  const chromium = await loadChromiumOverride()
  const probeDir = process.env.OCR_REGRESSION_PROBE_DIR

  // The fixed product policy runs through the real interface, which offers no
  // diagnostics control. When diagnostics are requested the run is routed
  // through the recognition-probe instead, so the requested report is never
  // silently dropped.
  const diagnosticsEnabled = isDiagnosticsEnabled()
  const isProductPolicy =
    variants.length === 1 &&
    variants[0].engineId === PRODUCT_OCR_ENGINE_ID &&
    variants[0].preprocessingEnabled &&
    !diagnosticsEnabled

  if (isProductPolicy) {
    await runProductScenario({
      startedAt,
      appUrl,
      dataset,
      runDir,
      timestamp,
      timeoutMs,
      processingTimeoutMs,
      chromium,
    })
    return
  }

  if (variants.length > 1) {
    await runComparativeScenario({
      startedAt,
      appUrl,
      dataset,
      variants,
      runDir,
      timestamp,
      timeoutMs,
      processingTimeoutMs,
      engineInitTimeoutMs,
      chromium,
      probeDir,
    })
    return
  }

  await runResearchSingleScenario({
    startedAt,
    appUrl,
    dataset,
    variant: variants[0],
    runDir,
    timestamp,
    timeoutMs,
    processingTimeoutMs,
    engineInitTimeoutMs,
    chromium,
    probeDir,
    diagnosticsEnabled,
  })
}

/**
 * Run the fixed-product scenario through the real user interface.
 *
 * The product interface fixes the recognition policy, so the scenario never
 * selects an engine and never enables diagnostics through the interface: it
 * uploads the batch, starts the run and downloads the produced workbook.
 *
 * Args:
 *   options: Resolved configuration and the validated dataset.
 */
async function runProductScenario({
  startedAt,
  appUrl,
  dataset,
  runDir,
  timestamp,
  timeoutMs,
  processingTimeoutMs,
  chromium,
}) {
  const actualPath = actualWorkbookPath(runDir, timestamp)

  const plan = buildUploadPlan(dataset)
  let result
  try {
    result = await runUploadStage({
      appUrl,
      plan,
      timeoutMs,
      processingTimeoutMs,
      downloadPath: actualPath,
      chromium,
    })
  } catch (error) {
    if (error instanceof UploadStageError) {
      fail(error.message, exitCodeForUploadError(error))
    }
    throw error
  }

  process.stdout.write(
    `${PROGRAM}: uploaded ${result.uploadedFiles.length} document(s) in the reference order\n`,
  )

  await compareAndReport({
    startedAt,
    dataset,
    runDir,
    actualPath,
    processedCount: result.processedCount,
    succeededCount: result.succeededCount,
    failedCount: result.failedCount,
  })
}

/**
 * Run a single research variant through the recognition-probe page.
 *
 * The variant requests an explicit engine and preprocessing mode that the
 * product interface does not offer, so it is exercised through the unlisted
 * diagnostic page of the same production build instead of the product UI. When
 * diagnostics are requested the report is collected into the protected
 * directory, so a single-variant research run honours the same diagnostics
 * contract as the comparative run.
 *
 * Args:
 *   options: Resolved configuration, the run variant and the validated dataset.
 */
async function runResearchSingleScenario({
  startedAt,
  appUrl,
  dataset,
  variant,
  runDir,
  timestamp,
  timeoutMs,
  processingTimeoutMs,
  engineInitTimeoutMs,
  chromium,
  probeDir,
  diagnosticsEnabled,
}) {
  const actualPath = actualWorkbookPath(runDir, timestamp)
  const plan = buildUploadPlan(dataset)

  let diagnosticsPath
  if (diagnosticsEnabled) {
    const protectedDir = readProtectedReportDir()
    ensureProtectedDirectory(protectedDir)
    diagnosticsPath = diagnosticsReportPath(protectedDir, timestamp, variant.id)
  }

  let result
  try {
    result = await runProbeStage({
      appUrl,
      plan,
      engineId: variant.engineId,
      preprocessingEnabled: variant.preprocessingEnabled,
      probeDir,
      timeoutMs,
      processingTimeoutMs,
      engineInitTimeoutMs,
      downloadPath: actualPath,
      diagnosticsPath,
      chromium,
    })
  } catch (error) {
    if (error instanceof UploadStageError) {
      fail(error.message, exitCodeForUploadError(error))
    }
    throw error
  }

  process.stdout.write(
    `${PROGRAM}: variant '${variant.id}': processed ${result.processedCount} document(s)\n`,
  )
  if (diagnosticsPath !== undefined) {
    process.stdout.write(`${PROGRAM}: wrote the diagnostic report to the protected directory\n`)
  }

  await compareAndReport({
    startedAt,
    dataset,
    runDir,
    actualPath,
    processedCount: result.processedCount,
    succeededCount: result.succeededCount,
    failedCount: result.failedCount,
  })
}

/**
 * Validate the downloaded workbook, compare it with the reference set and write
 * the single-variant report.
 *
 * Args:
 *   options: Run inputs, the downloaded workbook path and the processing counts.
 *
 * Raises:
 *   Terminates the process with a stable exit code on a regression, a
 *   configuration error or a stage failure.
 */
async function compareAndReport({
  startedAt,
  dataset,
  runDir,
  actualPath,
  processedCount,
  succeededCount,
  failedCount,
}) {
  process.stdout.write(
    `${PROGRAM}: processed ${processedCount} document(s): ${succeededCount} succeeded, ${failedCount} failed\n`,
  )

  let actual
  try {
    actual = validateActualWorkbook(actualPath, processedCount)
  } catch (error) {
    if (error instanceof ResultStageError) {
      fail(error.message, exitCodeForResultError(error))
    }
    throw error
  }

  process.stdout.write(
    `${PROGRAM}: saved ${actualPath} (sheet '${actual.sheetName}', ${actual.rowCount} row(s))\n`,
  )

  // A document that failed processing is not silently skipped: the batch is
  // still processed to the end, and the run fails so the failure cannot pass
  // unnoticed.
  if (failedCount > 0) {
    fail(`${failedCount} document(s) failed processing; the rest of the batch was processed`, 1)
  }

  let actualRows
  try {
    actualRows = readActualRows(actualPath)
  } catch (error) {
    if (error instanceof CompareStageError) {
      fail(error.message, exitCodeForCompareError(error))
    }
    throw error
  }

  let comparison
  try {
    comparison = compareDocuments(dataset.rows, actualRows)
  } catch (error) {
    if (error instanceof CompareStageError) {
      fail(error.message, exitCodeForCompareError(error))
    }
    throw error
  }

  process.stdout.write(
    `${PROGRAM}: compared ${comparison.summary.documents} document(s), ${comparison.summary.comparedFields} field(s)\n`,
  )

  const finishedAt = new Date()
  const appVersion = readAppVersion()
  const jsonReportPath = join(runDir, JSON_REPORT_FILE_NAME)

  let detailedReportPath = null
  if (isDetailedReportEnabled()) {
    const protectedDir = readProtectedReportDir()
    detailedReportPath = join(protectedDir, DETAILED_REPORT_FILE_NAME)
    try {
      writeDetailedReport(
        protectedDir,
        buildDetailedReport({
          startedAt,
          finishedAt,
          appVersion,
          comparison,
          expectedRows: dataset.rows,
          actualRows,
        }),
      )
    } catch (error) {
      if (error instanceof ReportStageError) {
        fail(error.message, exitCodeForReportError())
      }
      throw error
    }
    process.stdout.write(`${PROGRAM}: wrote the detailed report to the protected directory\n`)
  }

  const report = buildJsonReport({
    startedAt,
    finishedAt,
    appVersion,
    comparison,
    artifacts: {
      runDirectory: runDir,
      actualWorkbook: actualPath,
      jsonReport: jsonReportPath,
      detailedReport: detailedReportPath,
    },
  })

  try {
    writeJsonReport(jsonReportPath, report)
  } catch (error) {
    if (error instanceof ReportStageError) {
      fail(error.message, exitCodeForReportError())
    }
    throw error
  }

  process.stdout.write(formatTextReport(report))
  process.stdout.write(`${PROGRAM}: wrote ${jsonReportPath}\n`)

  if (comparison.summary.failed > 0) {
    fail(
      `${comparison.summary.mismatchedFields} field mismatch(es) in ${comparison.summary.failed} document(s)`,
      1,
    )
  }

  process.stdout.write(`${PROGRAM}: all ${comparison.summary.comparedFields} field(s) matched\n`)
}

/**
 * Run the comparative scenario over every configured variant.
 *
 * Args:
 *   options: Resolved configuration and the validated dataset.
 */
async function runComparativeScenario({
  startedAt,
  appUrl,
  dataset,
  variants,
  runDir,
  timestamp,
  timeoutMs,
  processingTimeoutMs,
  engineInitTimeoutMs,
  chromium,
  probeDir,
}) {
  const diagnosticsEnabled = isDiagnosticsEnabled()
  let protectedDir = null
  if (diagnosticsEnabled) {
    protectedDir = readProtectedReportDir()
    ensureProtectedDirectory(protectedDir)
  }

  const outcomes = []
  const engineArtifacts = {}

  for (const variant of variants) {
    const engineDir = join(runDir, variant.id)
    ensureDirectory(engineDir)
    const actualPath = actualWorkbookPath(engineDir, timestamp)
    const diagnosticsPath =
      diagnosticsEnabled && protectedDir !== null
        ? diagnosticsReportPath(protectedDir, timestamp, variant.id)
        : undefined

    try {
      const outcome = await runEngine({
        appUrl,
        dataset,
        variant,
        timeoutMs,
        processingTimeoutMs,
        engineInitTimeoutMs,
        downloadPath: actualPath,
        diagnosticsPath,
        probeDir,
        chromium,
      })
      outcomes.push({ engineId: variant.id, outcome })
      engineArtifacts[variant.id] = {
        runDirectory: engineDir,
        actualWorkbook: actualPath,
        jsonReport: join(engineDir, JSON_REPORT_FILE_NAME),
        diagnosticsReport: diagnosticsPath ?? null,
      }
      writeEngineReport(engineDir, {
        startedAt,
        appVersion: readAppVersion(),
        engineDir,
        actualPath,
        comparison: outcome.comparison,
      })
      process.stdout.write(
        `${PROGRAM}: variant '${variant.id}': processed ${outcome.result.processedCount} document(s), ${outcome.result.failedCount} failed\n`,
      )
    } catch (error) {
      const code = exitCodeForStageError(error)
      outcomes.push({ engineId: variant.id, error, code })
      engineArtifacts[variant.id] = {
        runDirectory: engineDir,
        actualWorkbook: null,
        jsonReport: null,
        diagnosticsReport: diagnosticsPath ?? null,
        error: { code: error.code ?? 'engine_error', message: error.message },
      }
      process.stderr.write(
        `${PROGRAM}: variant '${variant.id}' could not be exercised: ${error.message}\n`,
      )
    }
  }

  const engines = outcomes.map((entry) =>
    entry.error
      ? buildUnavailableEngineMetrics({ engineId: entry.engineId, error: entry.error })
      : buildEngineMetrics({
          engineId: entry.engineId,
          comparison: entry.outcome.comparison,
          performance: entry.outcome.performance,
          rawMetrics: entry.outcome.rawMetrics,
        }),
  )

  const comparativeReportPath = join(runDir, COMPARATIVE_REPORT_FILE_NAME)
  const report = buildComparativeReport({
    startedAt,
    finishedAt: new Date(),
    appVersion: readAppVersion(),
    engines,
    artifacts: {
      runDirectory: runDir,
      comparativeReport: comparativeReportPath,
      engines: engineArtifacts,
      detailedReport: null,
    },
  })

  try {
    writeComparativeReport(comparativeReportPath, report)
  } catch (error) {
    fail(error.message, 3)
  }

  process.stdout.write(formatComparativeTextReport(report))
  process.stdout.write(`${PROGRAM}: wrote ${comparativeReportPath}\n`)

  const exitCode = outcomes.reduce((worst, entry) => Math.max(worst, outcomeExitCode(entry)), 0)
  if (exitCode !== 0) {
    fail(`comparative run finished with exit code ${exitCode}`, exitCode)
  }

  process.stdout.write(`${PROGRAM}: all configured engines matched every field\n`)
}

/**
 * Drive one research variant through the recognition-probe page and compare its
 * output.
 *
 * Args:
 *   options: Variant run configuration.
 *
 * Returns:
 *   The comparison, the measured performance and the raw-OCR aggregates.
 *
 * Raises:
 *   UploadStageError, ResultStageError, CompareStageError: On any stage
 *     failure.
 */
async function runEngine({
  appUrl,
  dataset,
  variant,
  timeoutMs,
  processingTimeoutMs,
  engineInitTimeoutMs,
  downloadPath,
  diagnosticsPath,
  chromium,
  probeDir,
}) {
  const plan = buildUploadPlan(dataset)
  const result = await runProbeStage({
    appUrl,
    plan,
    engineId: variant.engineId,
    preprocessingEnabled: variant.preprocessingEnabled,
    probeDir,
    timeoutMs,
    processingTimeoutMs,
    engineInitTimeoutMs,
    downloadPath,
    diagnosticsPath,
    chromium,
  })

  const actual = validateActualWorkbook(downloadPath, result.processedCount)
  const actualRows = readActualRows(downloadPath)
  const comparison = compareDocuments(dataset.rows, actualRows)

  let rawMetrics = null
  if (diagnosticsPath !== undefined) {
    rawMetrics = summarizeRawMetrics(
      parseDiagnosticsDocuments(readFileSync(diagnosticsPath, 'utf8')),
    )
  }

  return { result, actual, actualRows, comparison, performance: result.performance, rawMetrics }
}

/**
 * Write the per-engine machine-readable report into the engine directory.
 *
 * Args:
 *   engineDir: Directory of the engine inside the run directory.
 *   options: Report inputs.
 */
function writeEngineReport(engineDir, { startedAt, appVersion, actualPath, comparison }) {
  const jsonReportPath = join(engineDir, JSON_REPORT_FILE_NAME)
  const report = buildJsonReport({
    startedAt,
    finishedAt: new Date(),
    appVersion,
    comparison,
    artifacts: {
      runDirectory: engineDir,
      actualWorkbook: actualPath,
      jsonReport: jsonReportPath,
      detailedReport: null,
    },
  })

  try {
    writeJsonReport(jsonReportPath, report)
  } catch (error) {
    if (error instanceof ReportStageError) {
      fail(error.message, exitCodeForReportError())
    }
    throw error
  }
}

/**
 * Map the outcome of one engine onto an exit code.
 *
 * Args:
 *   entry: Engine outcome entry.
 *
 * Returns:
 *   `0` when the engine matched every field, `1` on a regression and the
 *   recorded code when the engine could not be exercised.
 */
function outcomeExitCode(entry) {
  if (entry.error) {
    return entry.code
  }
  if (entry.outcome.result.failedCount > 0) {
    return 1
  }
  if (entry.outcome.comparison.summary.failed > 0) {
    return 1
  }
  return 0
}

/**
 * Create a directory, tolerating an already existing one.
 *
 * Args:
 *   path: Directory to create.
 *
 * Raises:
 *   Terminates the process with exit code `3` when it cannot be created.
 */
function ensureDirectory(path) {
  try {
    mkdirSync(path, { recursive: true })
  } catch {
    fail(`cannot create directory '${path}'`, 3)
  }
}

/**
 * Create an owner-only directory for medical artifacts.
 *
 * Args:
 *   path: Protected directory to prepare.
 *
 * Raises:
 *   Terminates the process with exit code `3` when it cannot be prepared.
 */
function ensureProtectedDirectory(path) {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    chmodSync(path, 0o700)
  } catch {
    fail(`cannot prepare protected directory '${path}'`, 3)
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${PROGRAM}: unexpected error: ${message}\n`)
  process.exit(3)
})
