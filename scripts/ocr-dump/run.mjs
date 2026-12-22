#!/usr/bin/env node
//
// Entry point of the OCR recognition-result dump scenario.
//
// The regression scenario deliberately hides recognised medical values: its
// reports describe a mismatch by file name and field name only. This scenario
// is the opposite: it drives the deployed production build through the same
// real user interface and writes the recognised value of every target field for
// every document into a per-engine recognition-report file inside the run
// directory. The scenario is meant to run in CI, where the run directory is
// published as a workflow artifact for OCR quality analysis, so the recognised
// values are never printed to stdout and never land in the CI log.
//
// The scenario also collects the diagnostic report the application produces,
// through the recognition-probe page, and stores one report per engine inside
// the engine run directory so it is published together with the recognition
// report.
//
// The scenario reuses the input-set validation, the recognition-probe stage and
// the downloaded-workbook validation of the regression scenario, so it
// exercises the same privacy-neutral infrastructure and the same production
// services. Only the final step differs: instead of comparing the workbook with
// the reference set, it renders the recognised values into a file.
//
// The scenario runs on every configured OCR engine. The Medical Parser product
// interface fixes its recognition policy and offers no engine or diagnostics
// control, so each engine is exercised through the unlisted recognition-probe
// page of the same production build, which reuses the production services with
// an explicitly requested engine. The recognised values of every engine are
// written to an engine-specific recognition-report file under a heading that
// names the engine. The engine list is configured like the regression scenario:
// `OCR_DUMP_ENGINES` holds a comma-separated list and defaults to Tesseract
// only for a direct invocation, while the documented launcher defaults to
// Tesseract and PaddleOCR. An engine the deployment does not offer is reported
// as explicitly unavailable and never as a silent pass.
//
// Configuration is passed through the environment by `scripts/run-ocr-dump.sh`.
//
// Exit codes:
//   0  every document was processed and its values and diagnostics were written
//      to the run directory;
//   1  a document failed processing or the produced workbook did not match the
//      export contract;
//   2  invalid configuration or invalid input set;
//   3  the application is unreachable, the browser failed to start or another
//      infrastructure error occurred.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  DEFAULT_ENGINE_INIT_TIMEOUT_MS,
  DEFAULT_PROCESSING_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  UploadStageError,
  buildUploadPlan,
  exitCodeForUploadError,
} from '../ocr-regression/browser.mjs'
import {
  CompareStageError,
  exitCodeForCompareError,
  readActualRows,
} from '../ocr-regression/compare.mjs'
import { DatasetValidationError, validateDataset } from '../ocr-regression/dataset.mjs'
import {
  ResultStageError,
  actualWorkbookPath,
  createRunDirectory,
  diagnosticsReportPath,
  exitCodeForResultError,
  formatRunTimestamp,
  validateActualWorkbook,
} from '../ocr-regression/result.mjs'
import { EngineListError, parseEngineList } from '../ocr-regression/engines.mjs'
import { runProbeStage } from '../ocr-regression/probe.mjs'
import { startToolingServer } from '../ocr-regression/tooling-server.mjs'
import { DumpStageError, buildDumpLines, parseDiagnosticsBuildId } from './dump.mjs'
import { runDetectorProbe, writeDetectorProbeErrorReport } from './run-detector-probe.mjs'

/** Prefix used for every diagnostic line. */
const PROGRAM = 'run-ocr-dump'

/** Prefix of the recognition-report file inside an engine run directory. */
const RECOGNITION_REPORT_PREFIX = 'recognition-'

/** Extension of the recognition-report file. */
const RECOGNITION_REPORT_EXTENSION = '.txt'

/**
 * Identifier of the OCR engine the diagnostic detector probe complements.
 *
 * The probe runs a control diagnostic pass with the standard Medical Parser
 * detector configuration, so it only runs for the PaddleOCR engine.
 */
const DETECTOR_PROBE_ENGINE_ID = 'paddleocr'

/**
 * Engine identifiers used for a direct dump invocation with no `OCR_DUMP_ENGINES`.
 *
 * The dump owns its own fallback so it cannot silently inherit a change to the
 * regression default: a direct dump invocation keeps dumping Tesseract only,
 * exactly as documented, while the documented launcher still passes its own
 * explicit `tesseract,paddleocr` list.
 */
const DEFAULT_DUMP_ENGINE_IDS = ['tesseract']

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
 * Read a required environment variable.
 *
 * Args:
 *   name: Name of the environment variable.
 *
 * Returns:
 *   The value of the variable.
 *
 * Raises:
 *   Terminates the process with exit code `2` when the variable is missing or
 *   empty.
 */
function requireEnv(name) {
  const value = process.env[name]
  if (value === undefined || value === '') {
    fail(`${name} is required`, 2)
  }
  return value
}

/**
 * Resolve a timeout from the environment.
 *
 * Args:
 *   name: Name of the environment variable.
 *   fallback: Value used when the variable is not set.
 *
 * Returns:
 *   The configured timeout in milliseconds, or the fallback.
 *
 * Raises:
 *   Terminates the process with exit code `2` when the value is not a positive
 *   number.
 */
function readTimeoutMs(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') {
    return fallback
  }

  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) {
    fail(`${name} must be a positive number, got '${raw}'`, 2)
  }
  return value
}

/**
 * Load the Chromium launcher.
 *
 * Returns:
 *   The launcher from an explicit test module, or `undefined` so that the
 *   browser stage imports `playwright-core` itself.
 */
async function loadChromiumOverride() {
  const moduleName = process.env.OCR_DUMP_BROWSER_MODULE
  if (moduleName === undefined || moduleName === '') {
    return undefined
  }

  const module = await import(moduleName)
  return module.chromium
}

/**
 * Map a failure raised while dumping one engine onto the scenario exit code.
 *
 * The mapping mirrors the single-engine scenario: an upload or recognition
 * failure keeps its regression code (`1`), an invalid input set its
 * configuration code (`2`) and an unavailable engine, a missing browser or an
 * unreachable application their infrastructure code (`3`). A rendering failure
 * is a regression (`1`).
 *
 * Args:
 *   error: Failure raised by one of the dump stages.
 *
 * Returns:
 *   The exit code the scenario should terminate with.
 */
function exitCodeForEngineError(error) {
  if (error instanceof UploadStageError) {
    return exitCodeForUploadError(error)
  }
  if (error instanceof ResultStageError) {
    return exitCodeForResultError(error)
  }
  if (error instanceof CompareStageError) {
    return exitCodeForCompareError(error)
  }
  if (error instanceof DumpStageError) {
    return 1
  }
  return 3
}

/**
 * Build the absolute path of the recognition-report file of one engine.
 *
 * The engine identifier is part of the name because every engine writes its own
 * report into its own run subdirectory, so the values of several engines stay
 * attributable to the engine that produced them.
 *
 * Args:
 *   engineDir: Engine run directory inside the run directory.
 *   timestamp: Stamp produced by {@link formatRunTimestamp}.
 *   engineId: Identifier of the OCR engine the values were recognised with.
 *
 * Returns:
 *   The absolute path of the `recognition-<engineId>-YYYYMMDD-HHMMSS.txt`
 *   artifact.
 */
function recognitionReportPath(engineDir, timestamp, engineId) {
  return join(
    engineDir,
    `${RECOGNITION_REPORT_PREFIX}${engineId}-${timestamp}${RECOGNITION_REPORT_EXTENSION}`,
  )
}

/**
 * Write the rendered recognition values into the recognition-report file.
 *
 * The file carries recognised medical values, so it is only ever written into
 * the run directory the caller prepared; the CI workflow publishes that
 * directory as an artifact instead of printing the values into the log.
 *
 * Args:
 *   path: Absolute path of the recognition-report file.
 *   lines: Rendered lines returned by {@link buildDumpLines}.
 *
 * Raises:
 *   Error: When the file cannot be written.
 */
function writeRecognitionReport(path, lines) {
  const content = lines.length === 0 ? '' : `${lines.join('\n')}\n`
  try {
    writeFileSync(path, content)
  } catch {
    throw new Error(`cannot write recognition report '${path}'`)
  }
}

/**
 * Read the build (commit) identifier the application reported.
 *
 * The diagnostic report the application produces carries a `Commit:` line in
 * its header. Reading it back attributes the recognition report to the exact
 * build that produced the values. A missing or unreadable report yields
 * `undefined` instead of failing the run: the identifier is informational and
 * must not turn a successful dump into a failure.
 *
 * Args:
 *   path: Path of the downloaded diagnostic report.
 *
 * Returns:
 *   The commit identifier, or `undefined` when it is not available.
 */
function readBuildId(path) {
  try {
    return parseDiagnosticsBuildId(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * Run the detector probe for the probed engine, containing its failure.
 *
 * The stage reports an experiment failure inside its own JSON, but an
 * unexpected throw is turned into a technical, text-free error report, so the
 * failure stays visible in the run directory without failing the ordinary dump,
 * changing its exit code or discarding the artifacts of the previous passes.
 *
 * Args:
 *   engineId: Identifier of the engine the probe complements.
 *   probeBaseUrl: Base URL the detector-probe page is served from (the shared
 *     tooling bundle on a loopback origin).
 *   plan: Ordered upload plan, shared with the ordinary dump.
 *   engineDir: Engine run directory the report is written into.
 *   diagnosticsPath: Path of the diagnostic report of the ordinary dump.
 *   timeoutMs: Navigation and selector timeout in milliseconds.
 *   processingTimeoutMs: Recognition timeout in milliseconds.
 *   engineInitTimeoutMs: Engine initialization timeout in milliseconds.
 *   chromium: Chromium launcher, or `undefined` to import `playwright-core`.
 *
 * Returns:
 *   The technical probe summary, or `null` when the stage threw unexpectedly.
 */
async function runDetectorProbeContained({
  engineId,
  probeBaseUrl,
  plan,
  engineDir,
  diagnosticsPath,
  timeoutMs,
  processingTimeoutMs,
  engineInitTimeoutMs,
  chromium,
}) {
  try {
    return await runDetectorProbe({
      probeBaseUrl,
      plan,
      engineDir,
      diagnosticsPath,
      timeoutMs,
      processingTimeoutMs,
      engineInitTimeoutMs,
      chromium,
    })
  } catch {
    // The probe stage is designed to report its own failures inside the JSON
    // instead of throwing, but even an unexpected throw must not fail the
    // ordinary dump or change its exit code. A technical, text-free error
    // report is written when the directory is writable, and the diagnostic line
    // never repeats the thrown message because it may carry recognised text.
    try {
      writeDetectorProbeErrorReport(engineDir, 'probe_threw')
    } catch {
      // The directory is not writable; the technical line below is the only
      // remaining trace.
    }
    process.stderr.write(
      `${PROGRAM}: engine '${engineId}': detector probe stage failed unexpectedly\n`,
    )
    return null
  }
}

/**
 * Drive one OCR engine through the real interface and render its values.
 *
 * The engine is selected through the real selector inside the browser stage,
 * exactly as a user would choose it, and its downloaded workbook is validated
 * and rendered under an engine-specific run directory so the artifacts of the
 * engines cannot overwrite each other. The diagnostic report is collected
 * through the real diagnostics control and stored in the same engine directory.
 *
 * Args:
 *   options: Engine run configuration.
 *
 * Returns:
 *   The processing outcome, the validated workbook and the paths of the
 *   recognition and diagnostic reports, together with the technical summary of
 *   the diagnostic detector probe when the engine was the probed one.
 *
 * Raises:
 *   UploadStageError, ResultStageError, CompareStageError, DumpStageError: On
 *     any stage failure.
 */
async function runEngine({
  appUrl,
  dataset,
  engineId,
  runDir,
  timestamp,
  timeoutMs,
  processingTimeoutMs,
  engineInitTimeoutMs,
  chromium,
  probeBaseUrl,
}) {
  const engineDir = join(runDir, engineId)
  mkdirSync(engineDir, { recursive: true })
  const actualPath = actualWorkbookPath(engineDir, timestamp)
  const diagnosticsPath = diagnosticsReportPath(engineDir, timestamp, engineId)
  const recognitionPath = recognitionReportPath(engineDir, timestamp, engineId)
  const plan = buildUploadPlan(dataset)

  const result = await runProbeStage({
    appUrl,
    plan,
    engineId,
    probeBaseUrl,
    timeoutMs,
    processingTimeoutMs,
    engineInitTimeoutMs,
    downloadPath: actualPath,
    diagnosticsPath,
    chromium,
  })

  const actual = validateActualWorkbook(actualPath, result.processedCount)
  const actualRows = readActualRows(actualPath)
  const lines = buildDumpLines(dataset.rows, actualRows, engineId, readBuildId(diagnosticsPath))
  writeRecognitionReport(recognitionPath, lines)

  // The probe complements the dump of the PaddleOCR engine only. It runs after
  // the recognition report is on disk, always writes its own report and never
  // changes the ordinary exit code, so a failed experiment cannot lose the
  // normal reports of the run.
  const detectorProbes = []
  if (engineId === DETECTOR_PROBE_ENGINE_ID) {
    detectorProbes.push({
      summary: await runDetectorProbeContained({
        engineId,
        probeBaseUrl,
        plan,
        engineDir,
        diagnosticsPath,
        timeoutMs,
        processingTimeoutMs,
        engineInitTimeoutMs,
        chromium,
      }),
    })
  }

  return { result, actual, recognitionPath, diagnosticsPath, detectorProbes }
}

/**
 * Run the whole dump scenario.
 *
 * Raises:
 *   Terminates the process with a stable exit code on any failure.
 */
async function main() {
  const dataDir = requireEnv('OCR_DUMP_DATA_DIR')
  const appUrl = requireEnv('OCR_DUMP_APP_URL')
  const reportDir = requireEnv('OCR_DUMP_REPORT_DIR')
  const timeoutMs = readTimeoutMs('OCR_DUMP_TIMEOUT_MS', DEFAULT_TIMEOUT_MS)
  const processingTimeoutMs = readTimeoutMs(
    'OCR_DUMP_PROCESSING_TIMEOUT_MS',
    DEFAULT_PROCESSING_TIMEOUT_MS,
  )
  const engineInitTimeoutMs = readTimeoutMs(
    'OCR_DUMP_ENGINE_INIT_TIMEOUT_MS',
    DEFAULT_ENGINE_INIT_TIMEOUT_MS,
  )

  let engineIds
  try {
    engineIds = parseEngineList(
      process.env.OCR_DUMP_ENGINES,
      'OCR_DUMP_ENGINES',
      DEFAULT_DUMP_ENGINE_IDS,
    )
  } catch (error) {
    if (error instanceof EngineListError) {
      fail(error.message, 2)
    }
    throw error
  }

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
  const probeDir = process.env.OCR_DUMP_PROBE_DIR

  // The recognition-probe page and the detector-probe page are both served from
  // the tooling bundle on a loopback origin, so the ordinary dump and the
  // detector probe run against one version of the tooling code from one
  // checkout. The server is started once for the whole run and reused by every
  // engine and variant. When no bundle is configured the application URL is
  // used directly (tests and local development).
  let toolingServer = null
  let probeBaseUrl = appUrl
  if (probeDir !== undefined && probeDir !== '') {
    try {
      toolingServer = await startToolingServer({ dir: probeDir, proxyOrigin: appUrl })
      probeBaseUrl = toolingServer.url
    } catch (error) {
      fail(
        `cannot serve the OCR tooling bundle from '${probeDir}': ${error instanceof Error ? error.message : String(error)}`,
        3,
      )
    }
  }

  try {
    await runEngines({
      appUrl,
      dataset,
      engineIds,
      runDir,
      timestamp,
      timeoutMs,
      processingTimeoutMs,
      engineInitTimeoutMs,
      chromium,
      probeBaseUrl,
    })
  } finally {
    if (toolingServer !== null) {
      try {
        await toolingServer.close()
      } catch {
        // The run outcome is already decided; a failing close must not mask it.
      }
    }
  }
}

/**
 * Run every configured engine and return the aggregate exit code.
 *
 * The engines share the already resolved probe base URL and the run directory,
 * so the tooling bundle is started once for the whole run rather than per
 * engine.
 *
 * Args:
 *   options: Resolved configuration, the validated dataset and the shared probe
 *     base URL.
 *
 * Raises:
 *   Terminates the process with a stable exit code when the run must fail.
 */
async function runEngines({
  appUrl,
  dataset,
  engineIds,
  runDir,
  timestamp,
  timeoutMs,
  processingTimeoutMs,
  engineInitTimeoutMs,
  chromium,
  probeBaseUrl,
}) {
  let exitCode = 0
  for (const engineId of engineIds) {
    let outcome
    try {
      outcome = await runEngine({
        appUrl,
        dataset,
        engineId,
        runDir,
        timestamp,
        timeoutMs,
        processingTimeoutMs,
        engineInitTimeoutMs,
        chromium,
        probeBaseUrl,
      })
    } catch (error) {
      // An engine the deployment does not offer must not abort the whole run:
      // the remaining engines are still exercised, and the failure is carried
      // to the final exit code so it can never be read as a silent pass.
      const code = exitCodeForEngineError(error)
      exitCode = Math.max(exitCode, code)
      process.stderr.write(
        `${PROGRAM}: engine '${engineId}' could not be dumped: ${error.message}\n`,
      )
      continue
    }

    process.stdout.write(
      `${PROGRAM}: engine '${engineId}': processed ${outcome.result.processedCount} document(s): ${outcome.result.succeededCount} succeeded, ${outcome.result.failedCount} failed\n`,
    )
    process.stdout.write(
      `${PROGRAM}: engine '${engineId}': wrote ${outcome.actual.rowCount} document(s) from '${outcome.actual.sheetName}' to '${outcome.recognitionPath}'\n`,
    )
    process.stdout.write(
      `${PROGRAM}: engine '${engineId}': saved the diagnostic report to '${outcome.diagnosticsPath}'\n`,
    )
    // The probe gets its own technical summary line, carrying only the status,
    // provenance, configuration, counts and the report path. A probe that threw
    // unexpectedly has no summary and is only reported on stderr; the ordinary
    // dump lines above are never affected by a probe.
    for (const probe of outcome.detectorProbes) {
      if (probe.summary === null) {
        continue
      }
      process.stdout.write(
        `${PROGRAM}: engine '${engineId}': detector probe ${probe.summary.status} (provenance ${probe.summary.provenanceStatus}, configuration ${probe.summary.configurationMatch ? 'match' : 'mismatch'}): ${probe.summary.documentCount} document(s), ${probe.summary.regionCount} detector region(s) -> '${probe.summary.reportPath}'\n`,
      )
    }

    // A document that failed processing is not silently skipped: the engine's
    // batch is still dumped to the end, and the run fails so the failure cannot
    // pass unnoticed.
    if (outcome.result.failedCount > 0) {
      exitCode = Math.max(exitCode, 1)
    }
  }

  if (exitCode !== 0) {
    fail(`OCR dump finished with exit code ${exitCode}`, exitCode)
  }

  process.stdout.write(
    `${PROGRAM}: wrote the recognition values and diagnostic reports of ${engineIds.length} engine(s) to '${runDir}'\n`,
  )
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${PROGRAM}: unexpected error: ${message}\n`)
  process.exit(3)
})
