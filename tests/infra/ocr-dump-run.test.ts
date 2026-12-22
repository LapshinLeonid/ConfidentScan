import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import { EXPECTED_COLUMNS } from '../../scripts/ocr-regression/dataset.mjs'
import { repoRoot } from '../helpers/paths.ts'

const runner = join(repoRoot, 'scripts/ocr-dump/run.mjs')

const roots: string[] = []

const createRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-dump-run-'))
  roots.push(root)
  return root
}

const writeWorkbookFile = (path: string, sheetName: string, grid: unknown[][]): void => {
  const sheet = XLSX.utils.aoa_to_sheet(grid)
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName)
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }) as Buffer
  writeFileSync(path, buffer)
}

/** Build a complete test set with the single default document. */
const createDataset = (): string => {
  const root = createRoot()
  writeWorkbookFile(join(root, 'expected.xlsx'), 'Expected', [
    [...EXPECTED_COLUMNS],
    ['a.jpg', 'Иванов Иван', 'Анамнез', 7, 'Пароксизмальная'],
  ])
  mkdirSync(join(root, 'images'), { recursive: true })
  writeFileSync(join(root, 'images', 'a.jpg'), 'pixels')
  return root
}

/** Write a valid downloaded-workbook fixture with the given target value. */
const writeActualWorkbook = (
  root: string,
  values: readonly (string | number)[],
  fileName: string,
): string => {
  const sheet = XLSX.utils.aoa_to_sheet([
    ['ФИО', 'История болезни', 'Количество дней в стационаре', 'Вид фибрилляции предсердий'],
    [...values],
  ])
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, sheet, 'Результаты')
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }) as Buffer
  const path = join(root, fileName)
  writeFileSync(path, buffer)
  return path
}

// Browser stub: stands in for Playwright so the runner can be exercised without
// a real browser. It echoes the uploaded files in order, reports the engine as
// ready, and serves the first download of every engine (the workbook) from
// `STUB_ACTUAL_SOURCE_<ENGINE>` (falling back to `STUB_ACTUAL_SOURCE`) and every
// later download (the diagnostic report) from `STUB_DIAGNOSTICS_SOURCE`
// (falling back to the workbook source). `STUB_ENGINE_UNAVAILABLE` makes the
// matching engine unselectable.
const BROWSER_STUB = `export const chromium = {
  async launch() {
    return {
      async newContext() {
        return {
          on() {},
          async close() {},
          async newPage() {
            return {
              files: [],
              downloads: 0,
              on() {},
              async goto(url) {
                this.url = url
                if (process.env.STUB_GOTO_LOG) {
                  const { appendFileSync } = await import('node:fs')
                  appendFileSync(process.env.STUB_GOTO_LOG, url + '\\n')
                }
                return { status: () => 200 }
              },
              async waitForSelector() {},
              async setInputFiles(selector, files) { this.files = files },
              async selectOption(selector, value) {
                this.engine = value
                if (process.env.STUB_ENGINE_UNAVAILABLE === value) {
                  throw new Error('engine not offered')
                }
              },
              async check() {},
              async click() {},
              async waitForEvent() {
                const engine = this.engine
                const index = this.downloads++
                return {
                  async saveAs(path) {
                    const { copyFile } = await import('node:fs/promises')
                    const source =
                      index === 0
                        ? process.env['STUB_ACTUAL_SOURCE_' + String(engine).toUpperCase()] ||
                          process.env.STUB_ACTUAL_SOURCE
                        : process.env.STUB_DIAGNOSTICS_SOURCE || process.env.STUB_ACTUAL_SOURCE
                    await copyFile(source, path)
                  },
                }
              },
              async waitForFunction() {
                if (this.url && this.url.includes('detector-probe') && process.env.STUB_PROBE_NOT_READY === '1') {
                  throw new Error('probe page not ready')
                }
              },
              async evaluate(fn, arg) {
                if (this.url && this.url.includes('recognition-probe')) {
                  if (arg && typeof arg === 'object' && 'engineId' in arg) {
                    this.engine = arg.engineId
                    if (process.env.STUB_ENGINE_UNAVAILABLE === arg.engineId) {
                      throw new Error('engine not offered')
                    }
                    return {
                      marker: 'recognition-probe-result',
                      appVersion: 'test',
                      appCommit: 'test',
                      engineId: arg.engineId,
                      preprocessingEnabled: arg.preprocessingEnabled,
                      layoutMode: arg.layoutMode,
                      processedCount: this.files.length,
                      succeededCount: this.files.length,
                      failedCount: 0,
                      initializationMs: 1,
                      totalProcessingMs: 10,
                      perImageDurations: this.files.map(() => 5),
                      peakMemoryBytes: 1024,
                    }
                  }
                  return undefined
                }
                if (this.url && this.url.includes('detector-probe')) {
                  if (process.env.STUB_PROBE_FAIL === '1') {
                    throw new Error('probe worker failed')
                  }
                  const failed = process.env.STUB_PROBE_DOC_ERROR === '1'
                  const preprocessing = failed
                    ? null
                    : {
                        applied: true,
                        steps: ['grayscale'],
                        scale: 1,
                        sourceRaster: { width: 100, height: 200 },
                        analysisRaster: { width: 100, height: 200 },
                        outputRaster: { width: 100, height: 200 },
                      }
                  const diagnosticsText = [
                    'OCR DIAGNOSTICS',
                    'Preprocessing: ' + (process.env.STUB_PROBE_PREPROCESSING || 'enabled'),
                    'Mode: ' + (process.env.STUB_PROBE_LAYOUT_MODE || 'tesseract'),
                  ].join('\\n')
                  return {
                    marker: 'detector-probe-result',
                    appVersion: process.env.STUB_PROBE_VERSION || '0.0.0-test',
                    appCommit: process.env.STUB_PROBE_COMMIT || 'unknown',
                    documents: this.files.map((path, index) => ({
                      id: 'detector-probe-' + index,
                      name: path.split('/').pop(),
                      mimeType: 'image/jpeg',
                      imageWidth: 100,
                      imageHeight: 200,
                      status: failed ? 'error' : 'completed',
                      reason: failed ? 'recognition_failed' : null,
                      preprocessing,
                      workingRaster: failed ? null : { width: 100, height: 200 },
                      detectorInputShape: [1, 3, 1920, 1088],
                      detectorOutputShape: [1, 1, 1920, 1088],
                      detectorRegionCount: 7,
                      detectionDurationMs: 120,
                      recognitionDurationMs: 250,
                      totalDurationMs: 12.5,
                      models: [
                        {
                          role: 'detector',
                          id: '/assets/det.onnx',
                          sha256: 'aa',
                          byteLength: 10,
                        },
                      ],
                      dictionary: { size: 42, useSpaceChar: true, sha256: 'bb' },
                      extractionResult: failed
                        ? null
                        : {
                            fullName: 'Иванов Иван',
                            medicalHistory: 'Анамнез',
                            inpatientDays: 7,
                            atrialFibrillationType: 'Пароксизмальная',
                          },
                      diagnosticsConfiguration: failed
                        ? null
                        : {
                            preprocessingEnabled:
                              (process.env.STUB_PROBE_PREPROCESSING || 'enabled') === 'enabled',
                            layoutMode: process.env.STUB_PROBE_LAYOUT_MODE || 'tesseract',
                          },
                      diagnosticsText: failed ? null : diagnosticsText,
                    })),
                  }
                }
                return {
                  snapshot: {
                    phase: 'completed',
                    completedCount: this.files.length,
                    totalCount: this.files.length,
                    succeededCount: this.files.length,
                    failedCount: 0,
                  },
                }
              },
              async $$eval(selector, fn, arg) {
                if (selector.includes('batch-upload-rejected')) {
                  return fn([], arg)
                }
                if (selector.includes('ocr-engine-status')) {
                  return fn([{ getAttribute: () => 'ready' }], arg)
                }
                if (selector.includes('processing-progress')) {
                  const total = this.files.length
                  const node = {
                    getAttribute: (attribute) => {
                      switch (attribute) {
                        case arg.phase:
                          return 'completed'
                        case arg.completed:
                        case arg.total:
                          return String(total)
                        case arg.succeeded:
                          return String(total)
                        case arg.failed:
                          return '0'
                        default:
                          return null
                      }
                    },
                  }
                  return fn([node], arg)
                }
                const names = this.files.map((path) => path.split('/').pop())
                return fn(names.map((name) => ({ getAttribute: () => name })), arg)
              },
            }
          },
        }
      },
      async close() {},
    }
  },
}
`

const writeBrowserStub = (): string => {
  const path = join(createRoot(), 'browser-stub.mjs')
  writeFileSync(path, BROWSER_STUB)
  return path
}

/** Run the dump runner with a clean OCR_DUMP_* environment. */
const runDump = (env: Record<string, string> = {}) => {
  const clean: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(clean)) {
    if (key.startsWith('OCR_DUMP_')) delete clean[key]
  }
  return spawnSync(process.execPath, [runner], {
    encoding: 'utf8',
    env: { ...clean, ...env },
  })
}

const runStage = (root: string, extra: Record<string, string> = {}) =>
  runDump({
    OCR_DUMP_DATA_DIR: root,
    OCR_DUMP_APP_URL: 'https://app.test',
    OCR_DUMP_BROWSER_MODULE: writeBrowserStub(),
    OCR_DUMP_REPORT_DIR: join(root, 'reports'),
    STUB_DIAGNOSTICS_SOURCE: writeDiagnosticsFixture(root),
    STUB_ACTUAL_SOURCE: writeActualWorkbook(
      root,
      ['Иванов Иван', 'Анамнез', 7, 'Пароксизмальная'],
      'actual-default.xlsx',
    ),
    STUB_PROBE_COMMIT: 'commit-fixture',
    ...extra,
  })

/** Write a diagnostic-report fixture with distinctive, non-medical content. */
const writeDiagnosticsFixture = (root: string, commit = 'commit-fixture'): string => {
  const path = join(root, 'diagnostics-fixture.txt')
  writeFileSync(path, `diagnostics: raw-ocr report fixture\nCommit: ${commit}\n`)
  return path
}

/** Locate the single run directory created under the report root. */
const runDirectory = (root: string): string => {
  const runDirs = readdirSync(join(root, 'reports'))
  expect(runDirs).toHaveLength(1)
  return join(root, 'reports', runDirs[0] as string)
}

/** Read the recognition report of one engine as text. */
const recognitionReport = (root: string, engine: string): string => {
  const engineDir = join(runDirectory(root), engine)
  const name = readdirSync(engineDir).find((entry) => entry.startsWith('recognition-'))
  expect(name).toBeDefined()
  return readFileSync(join(engineDir, name as string), 'utf8')
}

/** Read the diagnostic report of one engine as text. */
const diagnosticsReport = (root: string, engine: string): string => {
  const engineDir = join(runDirectory(root), engine)
  const name = readdirSync(engineDir).find((entry) => entry.includes('diagnostics-'))
  expect(name).toBeDefined()
  return readFileSync(join(engineDir, name as string), 'utf8')
}

/** Read the diagnostic detector-probe report of one engine as parsed JSON. */
const detectorProbeReport = (root: string, engine: string): Record<string, unknown> => {
  const engineDir = join(runDirectory(root), engine)
  return JSON.parse(readFileSync(join(engineDir, 'detector-probe.json'), 'utf8')) as Record<
    string,
    unknown
  >
}

/** List the files the dump wrote for one engine, sorted for a stable compare. */
const engineFiles = (root: string, engine: string): string[] =>
  readdirSync(join(runDirectory(root), engine)).sort()

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('scripts/ocr-dump/run.mjs', () => {
  it('writes the recognition report of a single engine without printing values', () => {
    const root = createDataset()
    // A direct invocation with no `OCR_DUMP_ENGINES` keeps the documented dump
    // default (Tesseract only), independently of the regression default.
    const result = runStage(root)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('engines: tesseract')
    // The recognised values are written to the run directory, never printed to
    // the CI log.
    expect(result.stdout).not.toContain('Иванов Иван')
    expect(result.stdout).not.toContain('===== document')
    expect(result.stdout).toContain('recognition-tesseract-')
    expect(result.stdout).toContain('saved the diagnostic report')

    const report = recognitionReport(root, 'tesseract')
    expect(report).toContain('===== document 1/1: a.jpg (engine: tesseract) =====')
    expect(report).toContain('  ФИО: Иванов Иван')
    expect(report).toContain('  Количество дней в стационаре: 7')
  })

  it('writes the recognition report of every configured engine and attributes the values', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'tesseract,paddleocr',
      STUB_ACTUAL_SOURCE_TESSERACT: writeActualWorkbook(
        root,
        ['Иванов Иван', 'Анамнез', 7, 'Пароксизмальная'],
        'actual-tesseract.xlsx',
      ),
      STUB_ACTUAL_SOURCE_PADDLEOCR: writeActualWorkbook(
        root,
        ['Иванов И.И.', 'Анамнез', 7, 'Пароксизмальная'],
        'actual-paddleocr.xlsx',
      ),
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('engines: tesseract, paddleocr')
    // Neither engine's values appear in the log.
    expect(result.stdout).not.toContain('Иванов Иван')
    expect(result.stdout).not.toContain('Иванов И.И.')

    // Each engine writes its own recognised value into its own report.
    expect(recognitionReport(root, 'tesseract')).toContain(
      '===== document 1/1: a.jpg (engine: tesseract) =====',
    )
    expect(recognitionReport(root, 'tesseract')).toContain('  ФИО: Иванов Иван')
    expect(recognitionReport(root, 'paddleocr')).toContain(
      '===== document 1/1: a.jpg (engine: paddleocr) =====',
    )
    expect(recognitionReport(root, 'paddleocr')).toContain('  ФИО: Иванов И.И.')
    expect(result.stdout).toContain(
      'wrote the recognition values and diagnostic reports of 2 engine(s)',
    )
  })

  it('keeps the per-engine workbooks in separate run subdirectories', () => {
    const root = createDataset()
    const result = runStage(root, { OCR_DUMP_ENGINES: 'tesseract,paddleocr' })
    expect(result.status).toBe(0)

    const runDirs = readdirSync(join(root, 'reports'))
    expect(runDirs).toHaveLength(1)
    const engineDirs = readdirSync(join(root, 'reports', runDirs[0] as string))
    expect(engineDirs.sort()).toEqual(['paddleocr', 'tesseract'])
  })

  it('stores a diagnostic report per engine in the run directory', () => {
    const root = createDataset()
    const result = runStage(root, { OCR_DUMP_ENGINES: 'tesseract,paddleocr' })
    expect(result.status).toBe(0)

    for (const engine of ['tesseract', 'paddleocr']) {
      expect(diagnosticsReport(root, engine)).toContain('diagnostics: raw-ocr report fixture')
    }
  })

  it('marks an unavailable engine explicitly and fails without a silent pass', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'tesseract,paddleocr',
      STUB_ENGINE_UNAVAILABLE: 'paddleocr',
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain("engine 'paddleocr' could not be dumped")
    // The remaining engine is still dumped.
    expect(recognitionReport(root, 'tesseract')).toContain(
      '===== document 1/1: a.jpg (engine: tesseract) =====',
    )
    expect(result.stdout).not.toContain('paddleocr-')
  })

  it('exits with code 2 on an invalid engine list', () => {
    const root = createDataset()
    const result = runStage(root, { OCR_DUMP_ENGINES: 'tesseract;rm -rf' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_DUMP_ENGINES')
  })

  it('exits with code 2 when the data directory is not configured', () => {
    const result = runDump({
      OCR_DUMP_APP_URL: 'https://app.test',
      OCR_DUMP_REPORT_DIR: join(createRoot(), 'reports'),
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_DUMP_DATA_DIR')
  })

  it('exits with code 1 when the downloaded workbook is empty', () => {
    const root = createDataset()
    const empty = join(root, 'empty.xlsx')
    writeFileSync(empty, '')
    const result = runStage(root, { STUB_ACTUAL_SOURCE: empty })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('пуст')
  })

  it('writes a comparable detector-probe.json next to the paddleocr artifacts', () => {
    const root = createDataset()
    const result = runStage(root, { OCR_DUMP_ENGINES: 'tesseract,paddleocr' })
    expect(result.status).toBe(0)

    // Only the technical status, the provenance and the counts reach stdout.
    expect(result.stdout).toContain(
      "engine 'paddleocr': detector probe completed (provenance match, configuration match)",
    )
    expect(result.stdout).toContain('1 document(s), 7 detector region(s)')
    expect(result.stdout).not.toContain('Иванов Иван')
    expect(result.stdout).not.toContain('OCR DIAGNOSTICS')

    const report = detectorProbeReport(root, 'paddleocr')
    expect(report.schemaVersion).toBe(1)
    expect(report.experiment).toBe('paddle-detector-upscale')
    expect(report.status).toBe('completed')
    expect(report.reason).toBeNull()
    expect(report.provenanceStatus).toBe('match')
    expect(report.configurationMatch).toBe(true)
    expect(report.baselineCommit).toBe('commit-fixture')
    expect(report.probeCommit).toBe('commit-fixture')
    expect(report.configuration).toEqual({
      preprocessingEnabled: true,
      layoutMode: 'tesseract',
      detectorInputSizeOptions: {
        upscaleFactor: 1.5,
        limitSideLength: 1920,
        sizeMultiple: 32,
      },
      recognizer: 'unchanged',
    })

    const documents = report.documents as Array<Record<string, unknown>>
    expect(documents).toHaveLength(1)
    expect(documents[0]?.file).toBe('a.jpg')
    expect(documents[0]?.status).toBe('completed')
    expect(documents[0]?.reason).toBeNull()
    expect(documents[0]?.imageWidth).toBe(100)
    expect(documents[0]?.imageHeight).toBe(200)
    expect(documents[0]?.detectorInputShape).toEqual([1, 3, 1920, 1088])
    expect(documents[0]?.detectorOutputShape).toEqual([1, 1, 1920, 1088])
    expect(documents[0]?.detectorRegionCount).toBe(7)
    expect(documents[0]?.detectionDurationMs).toBe(120)
    expect(documents[0]?.recognitionDurationMs).toBe(250)
    expect(documents[0]?.totalDurationMs).toBe(12.5)
    expect(documents[0]?.workingRaster).toEqual({ width: 100, height: 200 })
    expect(documents[0]?.diagnosticsText).toContain('OCR DIAGNOSTICS')

    const models = documents[0]?.models as Array<Record<string, unknown>>
    expect(models[0]?.sha256).toBe('aa')

    const extraction = documents[0]?.extractionResult as Record<string, unknown>
    expect(extraction.fullName).toBe('Иванов Иван')
    expect(extraction.inpatientDays).toBe(7)

    // The probe is only attached to the PaddleOCR run.
    const tesseractDir = join(runDirectory(root), 'tesseract')
    expect(readdirSync(tesseractDir)).not.toContain('detector-probe.json')
  })

  it('serves the ordinary dump and the detector probe from one tooling build', () => {
    // Both the recognition-probe page and the detector-probe page must be
    // reached through the same loopback tooling origin, so the ordinary dump
    // and the detector probe run against one version of the tooling code.
    const root = createDataset()
    const toolingDir = join(createRoot(), 'tooling')
    mkdirSync(join(toolingDir, 'scripts', 'ocr-dump'), { recursive: true })
    writeFileSync(
      join(toolingDir, 'scripts', 'ocr-dump', 'recognition-probe.html'),
      '<!doctype html>',
    )
    writeFileSync(join(toolingDir, 'scripts', 'ocr-dump', 'detector-probe.html'), '<!doctype html>')
    const gotoLog = join(root, 'goto.log')

    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'tesseract,paddleocr',
      OCR_DUMP_PROBE_DIR: toolingDir,
      STUB_GOTO_LOG: gotoLog,
    })
    expect(result.status).toBe(0)

    const urls = readFileSync(gotoLog, 'utf8').trim().split('\n')
    const origins = new Set(urls.map((url) => new URL(url).origin))
    expect(origins.size).toBe(1)
    expect([...origins][0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(urls.some((url) => url.includes('recognition-probe.html'))).toBe(true)
    expect(urls.some((url) => url.includes('detector-probe.html'))).toBe(true)
  })

  it('reports a document error without discarding the technical pipeline summary', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'paddleocr',
      STUB_PROBE_DOC_ERROR: '1',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('detector probe error (provenance match, configuration match)')
    expect(result.stdout).not.toContain('Иванов Иван')

    const report = detectorProbeReport(root, 'paddleocr')
    expect(report.status).toBe('error')
    expect(report.reason).toBe('recognition_failed')
    const documents = report.documents as Array<Record<string, unknown>>
    expect(documents[0]?.status).toBe('error')
    expect(documents[0]?.reason).toBe('recognition_failed')
    // The standard report is absent for a failed document, but the available
    // detector facts are still recorded so the partial result is not lost.
    expect(documents[0]?.diagnosticsText).toBeNull()
    expect(documents[0]?.detectorInputShape).toEqual([1, 3, 1920, 1088])
    expect(documents[0]?.extractionResult).toBeNull()
  })

  it('reports a configuration mismatch and does not present the run as comparable', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'paddleocr',
      STUB_PROBE_LAYOUT_MODE: 'geometric',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('configuration mismatch')

    const report = detectorProbeReport(root, 'paddleocr')
    expect(report.status).toBe('partial')
    expect(report.reason).toBe('configuration_mismatch')
    expect(report.configurationMatch).toBe(false)
  })

  it('reports a provenance mismatch and does not present the run as comparable', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'paddleocr',
      STUB_PROBE_COMMIT: 'other-commit',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'detector probe partial (provenance mismatch, configuration match)',
    )

    const report = detectorProbeReport(root, 'paddleocr')
    expect(report.status).toBe('partial')
    expect(report.reason).toBe('provenance_mismatch')
    expect(report.provenanceStatus).toBe('mismatch')
    expect(report.baselineCommit).toBe('commit-fixture')
    expect(report.probeCommit).toBe('other-commit')
  })

  it('records an unknown provenance when the page reports no build identifier', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'paddleocr',
      STUB_PROBE_COMMIT: 'unknown',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(
      'detector probe partial (provenance unknown, configuration match)',
    )

    const report = detectorProbeReport(root, 'paddleocr')
    expect(report.status).toBe('partial')
    expect(report.reason).toBe('provenance_unknown')
    expect(report.provenanceStatus).toBe('unknown')
    expect(report.probeCommit).toBeNull()
  })

  it('writes an error report and keeps the dump result when the probe fails', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'paddleocr',
      STUB_PROBE_FAIL: '1',
    })
    // The failed experiment must not change the exit code of the ordinary dump.
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('detector probe error')
    // The ordinary artifacts are still written.
    expect(recognitionReport(root, 'paddleocr')).toContain(
      '===== document 1/1: a.jpg (engine: paddleocr) =====',
    )

    const report = detectorProbeReport(root, 'paddleocr')
    expect(report.status).toBe('error')
    expect(report.reason).toBe('probe_failed')
    expect(report.documents).toEqual([])
  })

  it('reports a missing probe page as an error instead of a silent pass', () => {
    const root = createDataset()
    const result = runStage(root, {
      OCR_DUMP_ENGINES: 'paddleocr',
      STUB_PROBE_NOT_READY: '1',
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('detector probe error')

    const report = detectorProbeReport(root, 'paddleocr')
    expect(report.status).toBe('error')
    expect(report.reason).toBe('probe_page_unavailable')
  })

  it('writes exactly the standard artifacts without a contrast report', () => {
    const root = createDataset()
    const result = runStage(root, { OCR_DUMP_ENGINES: 'tesseract,paddleocr' })
    expect(result.status).toBe(0)

    // The single probe summary is printed as one technical line, and the
    // recognised values still never reach the log.
    expect(result.stdout).toContain(
      "engine 'paddleocr': detector probe completed (provenance match, configuration match)",
    )
    expect(result.stdout).not.toContain('Иванов Иван')
    expect(result.stdout).not.toContain('OCR DIAGNOSTICS')

    // Three ordinary artifacts per engine plus the single detector probe: the
    // historical seven files of a fully successful two-engine run.
    const paddleocrFiles = engineFiles(root, 'paddleocr')
    expect(paddleocrFiles).toContain('detector-probe.json')
    expect(paddleocrFiles).not.toContain('recognizer-crop-probe.json')
    expect(paddleocrFiles.some((name) => name.startsWith('paddleocr-diagnostics-'))).toBe(true)
    expect(paddleocrFiles.some((name) => name.startsWith('recognition-paddleocr-'))).toBe(true)
    expect(paddleocrFiles.some((name) => name.startsWith('actual-'))).toBe(true)
    const tesseractFiles = engineFiles(root, 'tesseract')
    expect(tesseractFiles.some((name) => name.endsWith('.json'))).toBe(false)
    expect(tesseractFiles.length + paddleocrFiles.length).toBe(7)
  })
})
