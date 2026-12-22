/* eslint-disable @typescript-eslint/require-await -- the browser double exposes
   async Playwright methods whose bodies only need to return a settled promise. */

import { existsSync, writeFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'
import * as XLSX from 'xlsx'

import {
  MEDICAL_ROOT_TEST_ID,
  READER_ROOT_TEST_ID,
  SmokeError,
  expectedIdentity,
  normalizeSmokeText,
  resolveImageTag,
  resolveSmokeConfig,
  runFunctionalSmoke,
  verifyBuildIdentity,
  verifyWorkbookStructure,
} from '../../scripts/ocr-smoke/run.mjs'

/** Behavior the fake browser should emulate. */
interface FakeBehavior {
  readonly version?: string | null
  readonly commit?: string | null
  readonly engineStatus?: string
  readonly readerResultMissing?: boolean
  readonly readerResultFileMissing?: boolean
  readonly partialErrors?: boolean
  readonly engineTimeout?: boolean
  readonly processingTimeout?: boolean
  readonly failedCount?: number
  readonly workbookGrid?: readonly (readonly unknown[])[]
  readonly downloadTimeout?: boolean
  readonly downloadSaveFails?: boolean
  readonly gotoFails?: boolean
}

interface FakeState {
  browserClosed: boolean
  contextClosed: boolean
  savedPaths: string[]
}

/** Build a fake Chromium launcher that drives {@link runFunctionalSmoke}. */
function makeChromium(behavior: FakeBehavior = {}): { chromium: unknown; state: FakeState } {
  const state: FakeState = { browserClosed: false, contextClosed: false, savedPaths: [] }
  let waitCalls = 0

  const elementFor = (testId: string) => {
    const attrs: Record<string, string | null> = {}
    if (testId === MEDICAL_ROOT_TEST_ID || testId === READER_ROOT_TEST_ID) {
      attrs['data-app-version'] = behavior.version === undefined ? '0.0.0-dev' : behavior.version
      attrs['data-app-commit'] = behavior.commit === undefined ? 'unknown' : behavior.commit
    }
    if (testId === 'reader-engine-status' || testId === 'ocr-engine-status') {
      attrs['data-status'] = behavior.engineStatus ?? 'ready'
    }
    if (testId === 'reader-progress' || testId === 'processing-progress') {
      attrs['data-phase'] = 'completed'
      attrs['data-failed-count'] = String(behavior.failedCount ?? 0)
    }
    return {
      getAttribute: (name: string) => attrs[name] ?? null,
    }
  }

  const page = {
    goto: async () => {
      if (behavior.gotoFails) throw new Error('goto failed')
    },
    waitForSelector: async () => {},
    evaluate: async () => {},
    $eval: async (
      selector: string,
      fn: (element: unknown, arg?: unknown) => unknown,
      arg?: unknown,
    ) => fn(elementFor(/data-testid="([^"]+)"/.exec(selector)?.[1] ?? ''), arg),
    selectOption: async () => {},
    waitForFunction: async () => {
      waitCalls += 1
      // The first call waits for the engine, the later ones for the run.
      if (waitCalls === 1 && behavior.engineTimeout) throw new Error('engine timeout')
      if (waitCalls > 1 && behavior.processingTimeout) throw new Error('processing timeout')
    },
    check: async () => {},
    setInputFiles: async () => {},
    click: async () => {},
    $: async (selector: string) => {
      const id = /data-testid="([^"]+)"/.exec(selector)?.[1] ?? ''
      if (id === 'reader-partial-errors') {
        return behavior.partialErrors ? {} : null
      }
      if (id === 'reader-result') {
        return behavior.readerResultMissing ? null : {}
      }
      // The list container is rendered from the first display, so it is always
      // present; only the per-file entries distinguish an empty result.
      if (id === 'reader-result-files') {
        return {}
      }
      if (id === 'reader-result-file') {
        return behavior.readerResultFileMissing ? null : {}
      }
      return null
    },
    waitForEvent: async () => {
      if (behavior.downloadTimeout) throw new Error('no download')
      return {
        saveAs: async (path: string) => {
          if (behavior.downloadSaveFails) throw new Error('save failed')
          state.savedPaths.push(path)
          if (behavior.workbookGrid === undefined) {
            writeFileSync(path, 'not-a-workbook')
            return
          }
          const sheet = XLSX.utils.aoa_to_sheet(behavior.workbookGrid as unknown[][])
          const workbook = XLSX.utils.book_new()
          XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1')
          writeFileSync(path, XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer)
        },
      }
    },
  }

  const context = {
    newPage: async () => page,
    close: async () => {
      state.contextClosed = true
    },
  }
  const browser = {
    newContext: async () => context,
    close: async () => {
      state.browserClosed = true
    },
  }
  return { chromium: { launch: async () => browser }, state }
}

const HEADERS = [
  'ФИО',
  'История болезни',
  'Количество дней в стационаре',
  'Вид фибрилляции предсердий',
]
const DATA_ROW = [
  'Смирнов Пётр Николаевич',
  'Пациент болеет пять лет Контрольная метка ромашка',
  45,
  'I48.0 Пароксизмальная фибрилляция предсердий',
]
const SUCCESS_GRID = [HEADERS, DATA_ROW]

const run = (profile: string, imageTag: string, behavior: FakeBehavior = {}) => {
  const { chromium, state } = makeChromium(behavior)
  return {
    promise: runFunctionalSmoke({ profile, appUrl: 'https://ocr.example.com', imageTag, chromium }),
    state,
  }
}

describe('resolveSmokeConfig', () => {
  it('accepts both profiles and resolves the commit tag', () => {
    expect(
      resolveSmokeConfig({
        DEPLOY_APP: 'reader',
        APP_URL: 'https://x.test',
        IMAGE_TAG: 'sha-abc1234',
      }),
    ).toEqual({ profile: 'reader', appUrl: 'https://x.test', imageTag: 'sha-abc1234' })
    expect(resolveImageTag({ SOURCECRAFT_COMMIT_SHORT_SHA: 'abc1234' })).toBe('sha-abc1234')
  })

  it('rejects an invalid profile, URL or tag', () => {
    expect(() => resolveSmokeConfig({ DEPLOY_APP: 'bogus', APP_URL: 'https://x.test' })).toThrow(
      SmokeError,
    )
    expect(() => resolveSmokeConfig({})).toThrow(SmokeError)
    expect(() => resolveSmokeConfig({ APP_URL: 'not a url' })).toThrow(SmokeError)
    expect(() => resolveSmokeConfig({ APP_URL: 'ftp://x.test' })).toThrow(SmokeError)
    expect(() => resolveImageTag({})).toThrow(SmokeError)
  })
})

describe('build identity', () => {
  it('derives commit and version from the tag shape', () => {
    expect(expectedIdentity('sha-abc1234')).toEqual({ commit: 'abc1234', version: null })
    expect(expectedIdentity('v1.2.3')).toEqual({ commit: null, version: '1.2.3' })
    expect(() => expectedIdentity('branch-main')).toThrow(SmokeError)
  })

  it('accepts matching tags and rejects mismatched, default or missing values', () => {
    expect(() =>
      verifyBuildIdentity({ tag: 'sha-abc1234', version: '0.0.0-dev', commit: 'abc1234' }),
    ).not.toThrow()
    expect(() =>
      verifyBuildIdentity({ tag: 'v1.2.3', version: '1.2.3', commit: 'abc1234' }),
    ).not.toThrow()
    expect(() =>
      verifyBuildIdentity({ tag: 'sha-abc1234', version: '0.0.0-dev', commit: 'deadbee' }),
    ).toThrow(SmokeError)
    expect(() =>
      verifyBuildIdentity({ tag: 'v1.2.3', version: '0.0.0-dev', commit: 'abc1234' }),
    ).toThrow(SmokeError)
    expect(() => verifyBuildIdentity({ tag: 'v1.2.3', version: null, commit: 'abc1234' })).toThrow(
      SmokeError,
    )
  })
})

describe('result verification', () => {
  it('normalizes case and whitespace', () => {
    expect(normalizeSmokeText('  Контрольная\nМетка ')).toBe('контрольная метка')
  })

  it('checks only the workbook structure, not the extracted values', () => {
    expect(() => verifyWorkbookStructure(SUCCESS_GRID)).not.toThrow()
    // Missing values are a valid, structurally correct result.
    expect(() => verifyWorkbookStructure([HEADERS, ['', '', null, '']])).not.toThrow()
    // A different extraction still passes as long as the structure holds.
    expect(() =>
      verifyWorkbookStructure([HEADERS, [DATA_ROW[0], DATA_ROW[1], 44, DATA_ROW[3]]]),
    ).not.toThrow()
    expect(() => verifyWorkbookStructure([['Имя', ...HEADERS.slice(1)], DATA_ROW])).toThrow(
      SmokeError,
    )
    expect(() => verifyWorkbookStructure([HEADERS, DATA_ROW, DATA_ROW])).toThrow(SmokeError)
  })
})

describe('runFunctionalSmoke', () => {
  it('passes the Reader scenario without inspecting the recognised text', async () => {
    const { promise, state } = run('reader', 'sha-abc1234', {
      version: '0.0.0-dev',
      commit: 'abc1234',
    })
    await expect(promise).resolves.toBeUndefined()
    expect(state.browserClosed).toBe(true)
    expect(state.contextClosed).toBe(true)
  })

  it('passes the Medical scenario with an empty data row and removes the temporary workbook', async () => {
    const { promise, state } = run('medical', 'v1.2.3', {
      version: '1.2.3',
      commit: 'abc1234',
      workbookGrid: [HEADERS, ['', '', null, '']],
    })
    await expect(promise).resolves.toBeUndefined()
    const saved = state.savedPaths[0]
    expect(saved).toBeTruthy()
    if (saved) {
      expect(existsSync(saved)).toBe(false)
    }
  })

  it('fails on engine error, processing timeout, contract violation and download failure', async () => {
    await expect(
      run('reader', 'sha-abc1234', { commit: 'abc1234', engineStatus: 'error' }).promise,
    ).rejects.toMatchObject({ code: 'engine_init_failed' })
    await expect(
      run('reader', 'sha-abc1234', { commit: 'abc1234', processingTimeout: true }).promise,
    ).rejects.toMatchObject({ code: 'processing_timeout' })
    await expect(
      run('reader', 'sha-abc1234', { commit: 'abc1234', readerResultFileMissing: true }).promise,
    ).rejects.toMatchObject({ code: 'reader_result_structure' })
    await expect(
      run('reader', 'sha-abc1234', { commit: 'abc1234', partialErrors: true }).promise,
    ).rejects.toMatchObject({ code: 'reader_partial_errors' })
    await expect(
      run('medical', 'sha-abc1234', {
        commit: 'abc1234',
        workbookGrid: [['Имя', ...HEADERS.slice(1)], DATA_ROW],
      }).promise,
    ).rejects.toMatchObject({ code: 'workbook_header_mismatch' })
    await expect(
      run('medical', 'sha-abc1234', { commit: 'abc1234', downloadTimeout: true }).promise,
    ).rejects.toMatchObject({ code: 'download_timeout' })
  })

  it('fails when the application cannot be opened', async () => {
    const { promise } = run('medical', 'sha-abc1234', { commit: 'abc1234', gotoFails: true })
    await expect(promise).rejects.toMatchObject({ code: 'app_unreachable' })
  })
})

describe('reader result structure', () => {
  it('fails when the recognised-text field is missing', async () => {
    await expect(
      run('reader', 'sha-abc1234', { commit: 'abc1234', readerResultMissing: true }).promise,
    ).rejects.toMatchObject({ code: 'reader_result_missing' })
  })
})

describe('workbook structure', () => {
  it('fails when the header row is missing', async () => {
    await expect(
      run('medical', 'sha-abc1234', { commit: 'abc1234', workbookGrid: [] }).promise,
    ).rejects.toMatchObject({ code: 'workbook_empty' })
  })
})
