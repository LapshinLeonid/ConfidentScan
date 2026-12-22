import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import {
  DatasetValidationError,
  EXPECTED_COLUMNS,
  readExpectedWorkbook,
  validateDataset,
} from '../../scripts/ocr-regression/dataset.mjs'
import { repoRoot } from '../helpers/paths.ts'

const runner = join(repoRoot, 'scripts/ocr-regression/run.mjs')

const roots: string[] = []

const createRoot = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'ocr-regression-dataset-'))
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

const createImages = (root: string, names: readonly string[]): string => {
  const imagesDir = join(root, 'images')
  mkdirSync(imagesDir, { recursive: true })
  for (const name of names) {
    writeFileSync(join(imagesDir, name), 'pixels')
  }
  return imagesDir
}

const withHeader = (rows: readonly unknown[][]): unknown[][] => [[...EXPECTED_COLUMNS], ...rows]

interface DatasetOptions {
  sheetName?: string
  header?: readonly string[]
  rows?: readonly unknown[][]
  images?: readonly string[]
}

/** Build a complete test set, with sensible valid defaults. */
const createDataset = (options: DatasetOptions = {}): string => {
  const root = createRoot()
  const header = options.header ? [...options.header] : [...EXPECTED_COLUMNS]
  const rows = options.rows ?? [['a.jpg', 'Иванов Иван', 'Анамнез', 7, 'Пароксизмальная']]
  const sheetName = options.sheetName ?? 'Expected'
  writeWorkbookFile(join(root, 'expected.xlsx'), sheetName, [header, ...rows])
  createImages(root, options.images ?? ['a.jpg'])
  return root
}

/** Run the module and return the stable error code it produced. */
const codeOf = (dataDir: string): string => {
  try {
    validateDataset(dataDir)
  } catch (error) {
    if (error instanceof DatasetValidationError) {
      return error.code
    }
    throw error
  }
  throw new Error('expected validateDataset to throw')
}

/** Run the runner with a clean OCR_REGRESSION_* environment. */
const runRunner = (env: Record<string, string> = {}) => {
  const clean: Record<string, string> = { ...process.env } as Record<string, string>
  for (const key of Object.keys(clean)) {
    if (key.startsWith('OCR_REGRESSION_')) delete clean[key]
  }
  return spawnSync(process.execPath, [runner], {
    encoding: 'utf8',
    env: { ...clean, ...env },
  })
}

// Browser stub: stands in for Playwright so the runner can be exercised without
// a real browser. Its page echoes the uploaded files back in the same order, so
// a correctly wired runner reports a successful, ordered upload. The download
// the stub triggers copies a pre-built workbook from `STUB_ACTUAL_SOURCE`, so
// the runner can validate a real artifact; `STUB_DOWNLOAD_FAIL` makes the
// download wait reject instead.
const BROWSER_STUB = `export const chromium = {
  async launch() {
    return {
      async newContext() {
        return {
          on() {},
          async newPage() {
            return {
              files: [],
              on() {},
              async goto() { return { status: () => 200 } },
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
              async waitForEvent(event, options) {
                if (process.env.STUB_DOWNLOAD_FAIL) {
                  throw new Error('no download')
                }
                const engine = this.engine
                return {
                  async saveAs(path) {
                    const { copyFile } = await import('node:fs/promises')
                    if (path.endsWith('.txt')) {
                      await copyFile(process.env.STUB_DIAGNOSTICS_SOURCE, path)
                      return
                    }
                    const source =
                      process.env['STUB_ACTUAL_SOURCE_' + String(engine).toUpperCase()] ||
                      process.env.STUB_ACTUAL_SOURCE
                    await copyFile(source, path)
                  },
                }
              },
              async waitForFunction() {},
              async evaluate(fn, arg) {
                const failed = Number(process.env.STUB_PROCESSING_FAILED ?? '0')
                const phase = process.env.STUB_PROCESSING_PHASE ?? 'completed'
                // The recognition-probe stage passes an explicit engine,
                // preprocessing and layout configuration; answer with the
                // probe summary it verifies against.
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
                    succeededCount: this.files.length - failed,
                    failedCount: failed,
                    initializationMs: 1,
                    totalProcessingMs: 10,
                    perImageDurations: this.files.map(() => 5),
                    peakMemoryBytes: 1024,
                  }
                }
                // The probe export calls pass the exported function name.
                if (typeof arg === 'string') {
                  return undefined
                }
                return {
                  perImageDurations: this.files.map(() => 5),
                  peakMemoryBytes: 1024,
                  totalProcessingMs: 10,
                  snapshot: {
                    phase,
                    completedCount: this.files.length,
                    totalCount: this.files.length,
                    succeededCount: this.files.length - failed,
                    failedCount: failed,
                  },
                }
              },
              async $$eval(selector, fn, arg) {
                if (selector.includes('batch-upload-rejected')) {
                  const raw = process.env.STUB_REJECT
                  const nodes = raw
                    ? [{
                        getAttribute: (attribute) =>
                          attribute === 'data-file-name'
                            ? raw.split(':')[0]
                            : attribute === 'data-error-code'
                              ? raw.split(':')[1]
                              : null,
                      }]
                    : []
                  return fn(nodes, arg)
                }
                if (selector.includes('processing-progress')) {
                  const failed = Number(process.env.STUB_PROCESSING_FAILED ?? '0')
                  const phase = process.env.STUB_PROCESSING_PHASE ?? 'completed'
                  const total = this.files.length
                  const node = {
                    getAttribute: (attribute) => {
                      switch (attribute) {
                        case arg.phase:
                          return phase
                        case arg.completed:
                          return String(total)
                        case arg.total:
                          return String(total)
                        case arg.succeeded:
                          return String(total - failed)
                        case arg.failed:
                          return String(failed)
                        default:
                          return null
                      }
                    },
                  }
                  return fn([node], arg)
                }
                if (selector.includes('ocr-engine-status')) {
                  return fn([{ getAttribute: () => 'ready' }], arg)
                }
                const names = this.files.map((path) => path.split('/').pop())
                const ordered = process.env.STUB_REORDER ? [...names].reverse() : names
                return fn(ordered.map((name) => ({ getAttribute: () => name })), arg)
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

/** Write the browser stub module and return its absolute path. */
const writeBrowserStub = (): string => {
  const path = join(createRoot(), 'browser-stub.mjs')
  writeFileSync(path, BROWSER_STUB)
  return path
}

// Actual rows that match the default reference row of `createDataset`, so the
// happy-path runner tests pass the comparison stage as well.
const DEFAULT_ACTUAL_ROWS: readonly (readonly (string | number)[])[] = [
  ['Иванов Иван', 'Анамнез', 7, 'Пароксизмальная'],
]

/** Write a valid downloaded-workbook fixture with the given number of rows. */
const writeActualWorkbook = (
  root: string,
  rowCount: number,
  rows: readonly (readonly (string | number)[])[] = DEFAULT_ACTUAL_ROWS,
  fileName = 'actual-source.xlsx',
): string => {
  const data = Array.from({ length: rowCount }, (_, index) => [
    ...(rows[index] ?? rows[rows.length - 1] ?? []),
  ])
  const sheet = XLSX.utils.aoa_to_sheet([
    ['ФИО', 'История болезни', 'Количество дней в стационаре', 'Вид фибрилляции предсердий'],
    ...data,
  ])
  const workbook = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(workbook, sheet, 'Результаты')
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'buffer' }) as Buffer
  const path = join(root, fileName)
  writeFileSync(path, buffer)
  return path
}

interface ParsedReport {
  startedAt: string
  finishedAt: string
  appVersion: string | null
  documents: {
    total: number
    passed: number
    failed: number
    results: { file: string; passed: boolean; mismatchedFields: string[] }[]
  }
  fields: { compared: number; matched: number; mismatched: number }
  mismatches: { file: string; field: string }[]
  artifacts: {
    runDirectory: string
    actualWorkbook: string
    jsonReport: string
    detailedReport: string | null
  }
}

/** Read and parse the JSON report of the single run directory under `root`. */
const readRunReport = (root: string): ParsedReport => {
  const reportRoot = join(root, 'reports')
  const runDirs = readdirSync(reportRoot)
  expect(runDirs).toHaveLength(1)
  const runDir = join(reportRoot, runDirs[0] as string)
  return JSON.parse(readFileSync(join(runDir, 'report.json'), 'utf8')) as ParsedReport
}

afterEach(() => {
  while (roots.length > 0) {
    const root = roots.pop()
    if (root) rmSync(root, { recursive: true, force: true })
  }
})

describe('scripts/ocr-regression/dataset.mjs', () => {
  it('loads a valid set with its rows and images', () => {
    const root = createDataset({
      rows: [
        ['a.jpg', 'Иванов Иван', 'Анамнез', 7, 'Пароксизмальная'],
        ['b.png', 'Петров Пётр', 'Другой анамнез', 5, 'Персистирующая'],
      ],
      images: ['b.png', 'a.jpg'],
    })

    const dataset = validateDataset(root)

    expect(dataset.rows.map((row) => row.file)).toEqual(['a.jpg', 'b.png'])
    expect(dataset.rows[0]?.rowNumber).toBe(2)
    expect(dataset.images).toEqual(['a.jpg', 'b.png'])
    expect(dataset.rows[0]?.values['Количество дней в стационаре']).toBe(7)
  })

  it('reads the reference rows from the workbook', () => {
    const root = createDataset()

    const rows = readExpectedWorkbook(join(root, 'expected.xlsx'))

    expect(rows).toHaveLength(1)
    expect(rows[0]?.file).toBe('a.jpg')
    expect(rows[0]?.rowNumber).toBe(2)
  })

  it('rejects a missing data directory', () => {
    expect(codeOf(join(createRoot(), 'does-not-exist'))).toBe('data_dir_missing')
  })

  it('rejects a missing reference workbook', () => {
    const root = createRoot()
    createImages(root, ['a.jpg'])
    expect(codeOf(root)).toBe('expected_workbook_missing')
  })

  it('rejects a missing images directory', () => {
    const root = createRoot()
    writeWorkbookFile(join(root, 'expected.xlsx'), 'Expected', withHeader([['a.jpg']]))
    expect(codeOf(root)).toBe('images_dir_missing')
  })

  it('rejects a workbook that cannot be read', () => {
    const root = createRoot()
    writeFileSync(join(root, 'expected.xlsx'), 'not a workbook')
    createImages(root, ['a.jpg'])
    expect(codeOf(root)).toBe('workbook_unreadable')
  })

  it('rejects an empty workbook file', () => {
    const root = createRoot()
    writeFileSync(join(root, 'expected.xlsx'), '')
    createImages(root, ['a.jpg'])
    expect(codeOf(root)).toBe('workbook_unreadable')
  })

  it('rejects an empty worksheet', () => {
    const root = createRoot()
    writeWorkbookFile(join(root, 'expected.xlsx'), 'Expected', [])
    createImages(root, ['a.jpg'])
    expect(codeOf(root)).toBe('workbook_empty')
  })

  it('reads the first worksheet regardless of its name', () => {
    const root = createDataset({ sheetName: 'Любое имя' })

    const dataset = validateDataset(root)

    expect(dataset.rows.map((row) => row.file)).toEqual(['a.jpg'])
  })

  it('rejects reordered columns', () => {
    const root = createDataset({
      header: [
        'ФИО',
        'Файл',
        'История болезни',
        'Количество дней в стационаре',
        'Вид фибрилляции предсердий',
      ],
    })
    expect(codeOf(root)).toBe('columns_mismatch')
  })

  it('rejects missing and extra columns', () => {
    const missing = createDataset({ header: [...EXPECTED_COLUMNS].slice(0, 4) })
    expect(codeOf(missing)).toBe('columns_mismatch')
    const extra = createDataset({ header: [...EXPECTED_COLUMNS, 'Лишняя'] })
    expect(codeOf(extra)).toBe('columns_mismatch')
  })

  it('rejects a set without data rows', () => {
    const root = createDataset({ rows: [] })
    expect(codeOf(root)).toBe('empty_dataset')
  })

  it('rejects duplicate file names', () => {
    const root = createDataset({
      rows: [
        ['a.jpg', 'Первый', 'Анамнез', 7, 'Пароксизмальная'],
        ['a.jpg', 'Второй', 'Анамнез', 5, 'Персистирующая'],
      ],
    })
    expect(codeOf(root)).toBe('duplicate_file')
  })

  it('rejects a row without a file value', () => {
    const root = createDataset({ rows: [['', 'Иванов Иван', 'Анамнез', 7, 'Пароксизмальная']] })
    expect(codeOf(root)).toBe('empty_file_value')
  })

  it('rejects an unsupported file extension', () => {
    const root = createDataset({
      rows: [['a.gif', 'Иванов Иван', 'Анамнез', 7, 'Пароксизмальная']],
      images: ['a.gif'],
    })
    expect(codeOf(root)).toBe('unsupported_extension')
  })

  it('rejects an image without a reference row', () => {
    const root = createDataset({ images: ['a.jpg', 'extra.png'] })
    expect(codeOf(root)).toBe('image_without_row')
  })

  it('rejects a reference row without an image', () => {
    const root = createDataset({
      rows: [['missing.jpg', 'Иванов Иван', 'Анамнез', 7, 'X']],
      images: [],
    })
    expect(codeOf(root)).toBe('file_without_image')
  })

  it('rejects a file name whose case does not match', () => {
    const root = createDataset({
      rows: [['A.JPG', 'Иванов Иван', 'Анамнез', 7, 'Пароксизмальная']],
      images: ['a.jpg'],
    })
    expect(codeOf(root)).toBe('image_without_row')
  })

  it('never leaks medical values in error messages', () => {
    const root = createDataset({
      rows: [
        ['a.jpg', 'Секретный Пациент', 'Секретный анамнез', 7, 'Секретный диагноз'],
        ['a.jpg', 'Секретный Пациент', 'Секретный анамнез', 7, 'Секретный диагноз'],
      ],
    })

    let message = ''
    try {
      validateDataset(root)
    } catch (error) {
      message = (error as Error).message
    }

    expect(message).toContain('a.jpg')
    expect(message).not.toContain('Секретный')
  })
})

describe('scripts/ocr-regression/run.mjs', () => {
  // Run the runner against a valid set through the browser stub, downloading
  // a pre-built workbook with `rowCount` rows.
  const runBrowserStage = (
    root: string,
    extra: Record<string, string> = {},
    rowCount = 1,
    rows?: readonly (readonly (string | number)[])[],
  ) =>
    runRunner({
      OCR_REGRESSION_DATA_DIR: root,
      OCR_REGRESSION_APP_URL: 'https://app.test',
      OCR_REGRESSION_BROWSER_MODULE: writeBrowserStub(),
      OCR_REGRESSION_REPORT_DIR: join(root, 'reports'),
      STUB_ACTUAL_SOURCE: writeActualWorkbook(root, rowCount, rows),
      ...extra,
    })

  it('validates a valid set, uploads it in order and saves the workbook with code 0', () => {
    const root = createDataset()
    const result = runBrowserStage(root)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('validated')
    expect(result.stdout).toContain('uploaded')
    expect(result.stdout).toContain('processed 1 document(s)')
    expect(result.stdout).toContain('saved')
    expect(result.stdout).toContain('actual-')
  })

  it('saves the downloaded Excel in an isolated run directory', () => {
    const root = createDataset()
    const result = runBrowserStage(root)
    expect(result.status).toBe(0)

    const runDirs = readdirSync(join(root, 'reports'))
    expect(runDirs).toHaveLength(1)
    expect(runDirs[0]).toMatch(/^run-\d{8}-\d{6}/)
    const artifacts = readdirSync(join(root, 'reports', runDirs[0] as string))
    expect(artifacts).toHaveLength(2)
    expect(artifacts).toContain('report.json')
    expect(artifacts.some((name) => /^actual-\d{8}-\d{6}\.xlsx$/.test(name))).toBe(true)
  })

  it('exits with code 2 when the report directory is not configured', () => {
    const root = createDataset()
    const result = runRunner({
      OCR_REGRESSION_DATA_DIR: root,
      OCR_REGRESSION_APP_URL: 'https://app.test',
      OCR_REGRESSION_BROWSER_MODULE: writeBrowserStub(),
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_REPORT_DIR')
  })

  it('exits with code 1 when the downloaded Excel is empty', () => {
    const root = createDataset()
    const empty = join(root, 'empty.xlsx')
    writeFileSync(empty, '')
    const result = runBrowserStage(root, { STUB_ACTUAL_SOURCE: empty })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('пуст')
  })

  it('exits with code 1 when the downloaded Excel has a wrong row count', () => {
    const root = createDataset()
    const result = runBrowserStage(root, {}, 2)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Число строк')
  })

  it('exits with code 1 when the application does not trigger a download', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { STUB_DOWNLOAD_FAIL: '1' })
    expect(result.status).toBe(1)
  })

  it('exits with code 2 and a clear message on an invalid set', () => {
    const root = createDataset({
      rows: [['missing.jpg', 'Иванов', 'Анамнез', 7, 'X']],
      images: [],
    })
    const result = runRunner({
      OCR_REGRESSION_DATA_DIR: root,
      OCR_REGRESSION_APP_URL: 'https://app.test',
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('missing.jpg')
    expect(result.stderr).not.toContain('Анамнез')
  })

  it('exits with code 2 when the data directory is not configured', () => {
    const result = runRunner()
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_DATA_DIR')
  })

  it('exits with code 2 when the application URL is not configured', () => {
    const root = createDataset()
    const result = runRunner({ OCR_REGRESSION_DATA_DIR: root })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_APP_URL')
  })

  it('exits with code 2 when the timeout is not a positive number', () => {
    const root = createDataset()
    const result = runRunner({
      OCR_REGRESSION_DATA_DIR: root,
      OCR_REGRESSION_APP_URL: 'https://app.test',
      OCR_REGRESSION_TIMEOUT_MS: 'soon',
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_TIMEOUT_MS')
  })

  it('exits with code 2 when the processing timeout is not a positive number', () => {
    const root = createDataset()
    const result = runRunner({
      OCR_REGRESSION_DATA_DIR: root,
      OCR_REGRESSION_APP_URL: 'https://app.test',
      OCR_REGRESSION_PROCESSING_TIMEOUT_MS: 'soon',
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_PROCESSING_TIMEOUT_MS')
  })

  it('exits with code 2 when the engine-init timeout is not a positive number', () => {
    const root = createDataset()
    const result = runRunner({
      OCR_REGRESSION_DATA_DIR: root,
      OCR_REGRESSION_APP_URL: 'https://app.test',
      OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS: 'soon',
    })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_ENGINE_INIT_TIMEOUT_MS')
  })

  it('exits with code 1 when a document fails processing', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { STUB_PROCESSING_FAILED: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('failed processing')
    expect(result.stdout).toContain('processed 1 document(s)')
  })

  it('exits with code 1 when the application aborts the whole batch', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { STUB_PROCESSING_PHASE: 'failed' })
    expect(result.status).toBe(1)
  })

  it('exits with code 1 when the application rejects a document', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { STUB_REJECT: 'a.jpg:decode_failed' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('a.jpg')
  })

  it('exits with code 1 when the interface reorders the batch', () => {
    const root = createDataset({
      rows: [
        ['a.jpg', 'Иванов', 'Анамнез', 7, 'X'],
        ['b.png', 'Петров', 'Анамнез', 5, 'Y'],
      ],
      images: ['a.jpg', 'b.png'],
    })
    const result = runBrowserStage(root, { STUB_REORDER: '1' }, 2)
    expect(result.status).toBe(1)
  })

  it('exits with code 2 when the application rejects the set as too large', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { STUB_REJECT: 'a.jpg:file_too_large' })
    expect(result.status).toBe(2)
  })

  it('passes when values differ only in whitespace, line breaks and number format', () => {
    const root = createDataset({
      rows: [['a.jpg', 'Иванов   Иван', 'Строка1\r\nСтрока2', '7', 'Пароксизмальная   форма']],
    })
    const result = runBrowserStage(root, {}, 1, [
      ['Иванов Иван', 'Строка1 Строка2', 7, 'Пароксизмальная форма'],
    ])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('all 4 field(s) matched')
  })

  it('exits with code 1 and reports the mismatched field without its values', () => {
    const root = createDataset()
    const result = runBrowserStage(root, {}, 1, [['Петров Пётр', 'Анамнез', 7, 'Пароксизмальная']])
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('a.jpg')
    expect(result.stdout).toContain('ФИО')
    expect(result.stdout).not.toContain('Петров')
    expect(result.stdout).not.toContain('Иванов')
  })

  it('writes a complete machine-readable JSON report on success', () => {
    const root = createDataset()
    const result = runBrowserStage(root)
    expect(result.status).toBe(0)

    const report = readRunReport(root)
    expect(Number.isNaN(Date.parse(report.startedAt))).toBe(false)
    expect(Number.isNaN(Date.parse(report.finishedAt))).toBe(false)
    expect(report.appVersion).toBeNull()
    expect(report.documents.total).toBe(1)
    expect(report.documents.passed).toBe(1)
    expect(report.documents.failed).toBe(0)
    expect(report.documents.results).toEqual([
      { file: 'a.jpg', passed: true, mismatchedFields: [] },
    ])
    expect(report.fields).toEqual({ compared: 4, matched: 4, mismatched: 0 })
    expect(report.mismatches).toEqual([])
    expect(report.artifacts.jsonReport).toBe(join(report.artifacts.runDirectory, 'report.json'))
    expect(report.artifacts.detailedReport).toBeNull()
    expect(report.artifacts.actualWorkbook).toMatch(/actual-\d{8}-\d{6}\.xlsx$/)
  })

  it('records mismatches by file and field without values in the JSON report', () => {
    const root = createDataset()
    const result = runBrowserStage(root, {}, 1, [['Петров Пётр', 'Анамнез', 7, 'Пароксизмальная']])
    expect(result.status).toBe(1)

    const report = readRunReport(root)
    expect(report.documents.total).toBe(1)
    expect(report.documents.passed).toBe(0)
    expect(report.documents.failed).toBe(1)
    expect(report.fields.compared).toBe(4)
    expect(report.fields.matched).toBe(3)
    expect(report.fields.mismatched).toBe(1)
    expect(report.mismatches).toEqual([{ file: 'a.jpg', field: 'ФИО' }])

    const serialized = readFileSync(report.artifacts.jsonReport, 'utf8')
    expect(serialized).not.toContain('Петров')
    expect(serialized).not.toContain('Иванов')
    expect(result.stdout).not.toContain('Петров')
    expect(result.stdout).not.toContain('Иванов')
  })

  it('records the application build version when it is provided', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { OCR_REGRESSION_APP_VERSION: '1.2.3' })
    expect(result.status).toBe(0)
    expect(readRunReport(root).appVersion).toBe('1.2.3')
  })

  it('treats a blank application build version as unavailable', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { OCR_REGRESSION_APP_VERSION: '   ' })
    expect(result.status).toBe(0)
    expect(readRunReport(root).appVersion).toBeNull()
  })

  it('does not write the detailed report without the explicit flag', () => {
    const root = createDataset()
    const protectedDir = join(root, 'protected')
    const result = runBrowserStage(root, { OCR_REGRESSION_PROTECTED_REPORT_DIR: protectedDir })
    expect(result.status).toBe(0)
    expect(existsSync(protectedDir)).toBe(false)
    expect(readRunReport(root).artifacts.detailedReport).toBeNull()
  })

  it('writes the detailed report with values only behind the explicit flag', () => {
    const root = createDataset()
    const protectedDir = join(root, 'protected')
    const result = runBrowserStage(
      root,
      {
        OCR_REGRESSION_DETAILED_REPORT: '1',
        OCR_REGRESSION_PROTECTED_REPORT_DIR: protectedDir,
      },
      1,
      [['Петров Пётр', 'Анамнез', 7, 'Пароксизмальная']],
    )
    expect(result.status).toBe(1)

    const detailedPath = join(protectedDir, 'detailed-report.json')
    expect(statSync(detailedPath).isFile()).toBe(true)
    expect(statSync(protectedDir).mode & 0o777).toBe(0o700)
    expect(statSync(detailedPath).mode & 0o777).toBe(0o600)
    const detailed = JSON.parse(readFileSync(detailedPath, 'utf8')) as {
      documents: { file: string; fields: { field: string; expected: unknown; actual: unknown }[] }[]
    }
    expect(detailed.documents).toEqual([
      {
        file: 'a.jpg',
        fields: [{ field: 'ФИО', expected: 'Иванов Иван', actual: 'Петров Пётр' }],
      },
    ])

    // The detailed report path is recorded in the machine-readable report, but
    // the recognised values stay out of stdout.
    expect(readRunReport(root).artifacts.detailedReport).toBe(detailedPath)
    expect(result.stdout).not.toContain('Петров')
    expect(result.stdout).not.toContain('Иванов')
  })

  it('exits with code 2 when the detailed report has no protected directory', () => {
    const root = createDataset()
    const result = runBrowserStage(root, { OCR_REGRESSION_DETAILED_REPORT: '1' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_PROTECTED_REPORT_DIR')
  })

  it('exits with code 3 when the protected directory cannot be prepared', () => {
    const root = createDataset()
    const blocker = join(root, 'protected-blocker')
    writeFileSync(blocker, 'not a directory')
    const result = runBrowserStage(root, {
      OCR_REGRESSION_DETAILED_REPORT: '1',
      OCR_REGRESSION_PROTECTED_REPORT_DIR: join(blocker, 'protected'),
    })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('защищённый каталог')
  })

  it('collects the diagnostic report for the fixed product policy when requested', () => {
    const root = createDataset()
    const protectedDir = join(root, 'protected')
    // The default product policy (paddleocr, preprocessing on) offers no
    // diagnostics control, so a requested diagnostics run must route through
    // the recognition-probe and still produce the report instead of dropping it.
    const result = runBrowserStage(root, {
      OCR_REGRESSION_DIAGNOSTICS: '1',
      OCR_REGRESSION_PROTECTED_REPORT_DIR: protectedDir,
      STUB_DIAGNOSTICS_SOURCE: writeDiagnosticsSource(root),
    })
    expect(result.status).toBe(0)

    const diagnostics = readdirSync(protectedDir).filter((name) =>
      /^paddleocr-diagnostics-.*\.txt$/.test(name),
    )
    expect(diagnostics).toHaveLength(1)
  })
})

/** Write a synthetic diagnostic report the runner can reduce to metrics. */
const writeDiagnosticsSource = (root: string): string => {
  const path = join(root, 'diagnostics.txt')
  const text = [
    'OCR DIAGNOSTICS',
    'Application version: 1.2.3',
    '',
    '==================================================',
    'FILE: a.jpg',
    '==================================================',
    '',
    '[1] OCR RESULT',
    '',
    'Full text: hello world',
    '',
    'Recognized blocks:',
    'Block 1:',
    '  Bounding box: x=0, y=0, width=10, height=10',
    '  Confidence: 90',
    '',
    '[2] LAYOUT ANALYSIS',
    '',
    'Line 1 (order 0): hello world',
    '  Bounding box: x=0, y=0, width=10, height=10',
    '',
  ].join('\n')
  writeFileSync(path, text)
  return path
}

interface ComparativeEngineReport {
  engineId: string
  available: boolean
  error: { code: string; message: string } | null
  documents: { total: number; passed: number; failed: number } | null
  fields: { field: string; accuracy: number | null }[] | null
  rawMetrics: { documents: number } | null
}

interface ComparativeReport {
  appVersion: string | null
  engines: ComparativeEngineReport[]
  fieldComparison: { field: string; leaders: string[] }[]
  conclusions: string[]
  recommendations: string[]
  artifacts: { runDirectory: string; comparativeReport: string }
}

/** Read and parse the comparative report of the single run directory. */
const readComparativeReport = (root: string): ComparativeReport => {
  const reportRoot = join(root, 'reports')
  const runDirs = readdirSync(reportRoot)
  expect(runDirs).toHaveLength(1)
  const runDir = join(reportRoot, runDirs[0] as string)
  return JSON.parse(
    readFileSync(join(runDir, 'comparative-report.json'), 'utf8'),
  ) as ComparativeReport
}

describe('scripts/ocr-regression/run.mjs comparative scenario', () => {
  const runComparative = (
    root: string,
    extra: Record<string, string> = {},
    rowCount = 1,
    rows: readonly (readonly (string | number)[])[] = DEFAULT_ACTUAL_ROWS,
  ) =>
    runRunner({
      OCR_REGRESSION_DATA_DIR: root,
      OCR_REGRESSION_APP_URL: 'https://app.test',
      OCR_REGRESSION_BROWSER_MODULE: writeBrowserStub(),
      OCR_REGRESSION_REPORT_DIR: join(root, 'reports'),
      OCR_REGRESSION_ENGINES: 'tesseract,paddleocr',
      STUB_ACTUAL_SOURCE: writeActualWorkbook(root, rowCount, rows),
      ...extra,
    })

  it('reports both engines with per-field accuracy when every field matches', () => {
    const root = createDataset()
    const result = runComparative(root)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('engines: tesseract, paddleocr')

    const report = readComparativeReport(root)
    expect(report.engines).toHaveLength(2)
    expect(report.engines.map((engine) => engine.engineId)).toEqual(['tesseract', 'paddleocr'])
    for (const engine of report.engines) {
      expect(engine.available).toBe(true)
      expect(engine.fields?.every((field) => field.accuracy === 1)).toBe(true)
    }
    expect(report.conclusions.length).toBeGreaterThan(0)
    expect(report.recommendations.length).toBeGreaterThan(0)
    expect(report.artifacts.comparativeReport).toMatch(/comparative-report\.json$/)
  })

  it('writes a per-engine report and keeps medical values out of artifacts', () => {
    const root = createDataset()
    const result = runComparative(root)
    expect(result.status).toBe(0)

    const reportRoot = join(root, 'reports')
    const runDir = join(reportRoot, readdirSync(reportRoot)[0] as string)
    expect(existsSync(join(runDir, 'tesseract', 'report.json'))).toBe(true)
    expect(existsSync(join(runDir, 'paddleocr', 'report.json'))).toBe(true)

    const serialized = readFileSync(join(runDir, 'comparative-report.json'), 'utf8')
    expect(serialized).not.toContain('Иванов')
    expect(serialized).not.toContain('Анамнез')
    expect(result.stdout).not.toContain('Иванов')
  })

  it('exits with code 1 and names the leading engine when one engine mismatches', () => {
    const root = createDataset()
    const result = runComparative(root, {
      STUB_ACTUAL_SOURCE_PADDLEOCR: writeActualWorkbook(
        root,
        1,
        [['Петров Пётр', 'Анамнез', 7, 'Пароксизмальная']],
        'actual-paddleocr.xlsx',
      ),
    })
    expect(result.status).toBe(1)

    const report = readComparativeReport(root)
    const tesseract = report.engines.find((engine) => engine.engineId === 'tesseract')
    const paddleocr = report.engines.find((engine) => engine.engineId === 'paddleocr')
    expect(tesseract?.fields?.every((field) => field.accuracy === 1)).toBe(true)
    expect(paddleocr?.fields?.some((field) => field.accuracy === 0)).toBe(true)
    expect(report.fieldComparison.some((field) => field.leaders.includes('tesseract'))).toBe(true)
    expect(result.stdout).not.toContain('Петров')
    expect(result.stdout).not.toContain('Иванов')
  })

  it('marks an unavailable engine explicitly and fails without a silent pass', () => {
    const root = createDataset()
    const result = runComparative(root, { STUB_ENGINE_UNAVAILABLE: 'paddleocr' })
    expect(result.status).toBe(3)
    expect(result.stderr).toContain('paddleocr')

    const report = readComparativeReport(root)
    const paddleocr = report.engines.find((engine) => engine.engineId === 'paddleocr')
    expect(paddleocr?.available).toBe(false)
    expect(paddleocr?.error?.code).toBe('engine_unavailable')
    expect(report.recommendations.some((line) => line.includes('paddleocr'))).toBe(true)
  })

  it('collects raw-OCR aggregates only into the protected directory', () => {
    const root = createDataset()
    const protectedDir = join(root, 'protected')
    const result = runComparative(root, {
      OCR_REGRESSION_DIAGNOSTICS: '1',
      OCR_REGRESSION_PROTECTED_REPORT_DIR: protectedDir,
      STUB_DIAGNOSTICS_SOURCE: writeDiagnosticsSource(root),
    })
    expect(result.status).toBe(0)

    const report = readComparativeReport(root)
    expect(report.engines.every((engine) => engine.rawMetrics?.documents === 1)).toBe(true)
    expect(statSync(protectedDir).mode & 0o777).toBe(0o700)
    const diagnostics = readdirSync(protectedDir).filter((name) =>
      /^tesseract-diagnostics-.*\.txt$/.test(name),
    )
    expect(diagnostics).toHaveLength(1)
    expect(readFileSync(join(protectedDir, diagnostics[0] as string), 'utf8')).toContain(
      'hello world',
    )
  })

  it('rejects an empty engine list with code 2', () => {
    const root = createDataset()
    const result = runComparative(root, { OCR_REGRESSION_ENGINES: ', ,' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_ENGINES')
  })

  it('keeps the single-engine report format for a one-engine list', () => {
    const root = createDataset()
    const result = runComparative(root, { OCR_REGRESSION_ENGINES: 'tesseract' })
    expect(result.status).toBe(0)

    const reportRoot = join(root, 'reports')
    const runDir = join(reportRoot, readdirSync(reportRoot)[0] as string)
    expect(existsSync(join(runDir, 'report.json'))).toBe(true)
    expect(existsSync(join(runDir, 'comparative-report.json'))).toBe(false)
  })

  it('exits with code 2 when diagnostics are enabled without a protected directory', () => {
    const root = createDataset()
    const result = runComparative(root, { OCR_REGRESSION_DIAGNOSTICS: '1' })
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('OCR_REGRESSION_PROTECTED_REPORT_DIR')
  })
})
