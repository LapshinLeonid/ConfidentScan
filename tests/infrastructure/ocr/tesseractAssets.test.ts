import { describe, expect, it } from 'vitest'

import {
  OCR_LANGUAGES,
  TESSERACT_ASSET_DIRECTORIES,
  TESSERACT_CORE_FILES,
  TESSERACT_CORE_VERSION,
  TESSERACT_JS_VERSION,
  TESSERACT_TRAINEDDATA_EXTENSION,
  TESSERACT_WORKER_FILE,
  createTesseractAssetPaths,
  listOCRAssetUrls,
  resolveOCRAssetUrl,
} from '@confidentscan/ocr-core'
import {
  TESSERACT_CORE_RELATIVE_DIR,
  TESSERACT_CORE_SUFFIX,
  TESSERACT_LANGUAGES,
  TESSERACT_WORKER_RELATIVE,
  tesseractTraineddataRelative,
} from '../../../scripts/ocr-asset-manifest.mjs'

describe('Tesseract.js version pinning', () => {
  it('pins tesseract.js to an exact version', () => {
    expect(TESSERACT_JS_VERSION).toBe('7.0.0')
  })

  it('pins tesseract.js-core to the matching major version', () => {
    expect(TESSERACT_CORE_VERSION).toBe('7.0.0')
    expect(TESSERACT_CORE_VERSION.split('.')[0]).toBe(TESSERACT_JS_VERSION.split('.')[0])
  })

  it('recognises Russian and English by default', () => {
    expect(OCR_LANGUAGES).toEqual(['rus', 'eng'])
  })
})

describe('OCR asset manifest agreement', () => {
  it('matches the language list and relative file names of the ocr-core module', () => {
    expect(TESSERACT_LANGUAGES).toEqual([...OCR_LANGUAGES])
    expect(TESSERACT_WORKER_RELATIVE).toBe(
      `${TESSERACT_ASSET_DIRECTORIES.worker}/${TESSERACT_WORKER_FILE}`,
    )
    expect(TESSERACT_CORE_RELATIVE_DIR).toBe(TESSERACT_ASSET_DIRECTORIES.core)
    expect(TESSERACT_CORE_SUFFIX).toBe('.wasm.js')
    for (const language of OCR_LANGUAGES) {
      expect(tesseractTraineddataRelative(language)).toBe(
        `${TESSERACT_ASSET_DIRECTORIES.lang}/${language}${TESSERACT_TRAINEDDATA_EXTENSION}`,
      )
    }
  })
})

describe('resolveOCRAssetUrl', () => {
  it('resolves against the default base URL without a leading slash', () => {
    expect(resolveOCRAssetUrl('tessdata', '/')).toBe('/tessdata')
  })

  it('strips a leading slash from the relative path', () => {
    expect(resolveOCRAssetUrl('/tessdata/rus.traineddata.gz', '/')).toBe(
      '/tessdata/rus.traineddata.gz',
    )
  })

  it('keeps the deployment sub-path', () => {
    expect(resolveOCRAssetUrl('tessdata', '/app/')).toBe('/app/tessdata')
    expect(resolveOCRAssetUrl('tessdata', '/app')).toBe('/app/tessdata')
  })

  it('normalizes an empty base to the root', () => {
    expect(resolveOCRAssetUrl('tessdata', '')).toBe('/tessdata')
    expect(resolveOCRAssetUrl('tessdata', './')).toBe('/tessdata')
  })
})

describe('createTesseractAssetPaths', () => {
  it('returns local worker, language and core paths', () => {
    const paths = createTesseractAssetPaths('/')
    expect(paths).toEqual({
      workerPath: '/tesseract/worker.min.js',
      langPath: '/tessdata',
      corePath: '/tesseract/core',
    })
  })

  it('never points at an external CDN', () => {
    const paths = createTesseractAssetPaths('/app/')
    for (const value of [paths.workerPath, paths.langPath, paths.corePath]) {
      expect(value.startsWith('/app/')).toBe(true)
      expect(value).not.toMatch(/^https?:\/\//)
    }
  })

  it('falls back to the deployment base URL from the build environment', () => {
    const paths = createTesseractAssetPaths()
    expect(paths.workerPath).toBe('/tesseract/worker.min.js')
    expect(paths.langPath).toBe('/tessdata')
    expect(paths.corePath).toBe('/tesseract/core')
  })
})

describe('listOCRAssetUrls', () => {
  it('lists the worker, every core variant and both language models', () => {
    const urls = listOCRAssetUrls('/')
    expect(urls).toHaveLength(1 + TESSERACT_CORE_FILES.length + OCR_LANGUAGES.length)
    expect(urls).toContain('/tesseract/worker.min.js')
    expect(urls).toContain('/tessdata/rus.traineddata.gz')
    expect(urls).toContain('/tessdata/eng.traineddata.gz')
    for (const file of TESSERACT_CORE_FILES) {
      expect(urls).toContain(`/tesseract/core/${file}`)
    }
  })

  it('produces only same-origin URLs', () => {
    for (const url of listOCRAssetUrls('/')) {
      expect(url).not.toMatch(/^https?:\/\//)
    }
  })
})
