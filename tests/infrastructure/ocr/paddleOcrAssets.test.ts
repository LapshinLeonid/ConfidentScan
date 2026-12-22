import { describe, expect, it } from 'vitest'

import {
  ONNXRUNTIME_WEB_VERSION,
  ONNXRUNTIME_WEB_WASM_FILES,
  PADDLE_OCR_ASSET_DIRECTORIES,
  PADDLE_OCR_DETECTOR_MODEL_FILE,
  PADDLE_OCR_DETECTOR_MODEL_SHA256,
  PADDLE_OCR_DICTIONARY_BYTES,
  PADDLE_OCR_DICTIONARY_CHARACTER_COUNT,
  PADDLE_OCR_DICTIONARY_FILE,
  PADDLE_OCR_DICTIONARY_SHA256,
  PADDLE_OCR_RECOGNIZER_CLASS_COUNT,
  PADDLE_OCR_RECOGNIZER_MODEL_FILE,
  PADDLE_OCR_RECOGNIZER_MODEL_SHA256,
  PADDLE_OCR_RECOGNIZER_USE_SPACE_CHAR,
  buildPaddleOcrCharacterList,
  createPaddleOcrAssetPaths,
  listPaddleOcrAssetUrls,
  parsePaddleOcrDictionary,
} from '@confidentscan/ocr-core'
import { expectedRecognizerClassCount } from '@confidentscan/ocr-core'
import {
  PADDLE_OCR_MODELS_RELATIVE_DIR,
  PADDLE_OCR_MODEL_FILES,
  PADDLE_OCR_RUNTIME_FILES,
  PADDLE_OCR_RUNTIME_RELATIVE_DIR,
} from '../../../scripts/ocr-asset-manifest.mjs'

describe('PaddleOCR asset pinning', () => {
  it('pins onnxruntime-web to an exact version', () => {
    expect(ONNXRUNTIME_WEB_VERSION).toBe('1.31.1')
  })

  it('uses the PP-OCRv5 East-Slavic recognizer and a language-agnostic detector', () => {
    expect(PADDLE_OCR_DETECTOR_MODEL_FILE).toBe('ch_PP-OCRv5_det_mobile.onnx')
    expect(PADDLE_OCR_RECOGNIZER_MODEL_FILE).toBe('eslav_PP-OCRv5_rec_mobile.onnx')
    expect(PADDLE_OCR_DICTIONARY_FILE).toBe('ppocrv5_eslav_dict.txt')
  })

  it('pins the SHA-256 digest and byte size of every model asset', () => {
    expect(PADDLE_OCR_DETECTOR_MODEL_SHA256).toMatch(/^[0-9a-f]{64}$/)
    expect(PADDLE_OCR_RECOGNIZER_MODEL_SHA256).toMatch(/^[0-9a-f]{64}$/)
    expect(PADDLE_OCR_DICTIONARY_SHA256).toMatch(/^[0-9a-f]{64}$/)
    expect(PADDLE_OCR_DICTIONARY_BYTES).toBeGreaterThan(0)
  })

  it('documents the dictionary size and the matching recognizer class count', () => {
    expect(PADDLE_OCR_DICTIONARY_CHARACTER_COUNT).toBe(517)
    expect(PADDLE_OCR_RECOGNIZER_CLASS_COUNT).toBe(519)
    // 517 characters + the use_space_char space + the CTC blank = 519 classes.
    expect(expectedRecognizerClassCount(PADDLE_OCR_DICTIONARY_CHARACTER_COUNT + 1)).toBe(
      PADDLE_OCR_RECOGNIZER_CLASS_COUNT,
    )
  })
})

describe('PaddleOCR asset manifest agreement', () => {
  it('matches the model, dictionary and runtime file names of the ocr-core module', () => {
    expect(PADDLE_OCR_MODEL_FILES).toEqual([
      PADDLE_OCR_DETECTOR_MODEL_FILE,
      PADDLE_OCR_RECOGNIZER_MODEL_FILE,
      PADDLE_OCR_DICTIONARY_FILE,
    ])
    expect(PADDLE_OCR_RUNTIME_FILES).toEqual([...ONNXRUNTIME_WEB_WASM_FILES])
    expect(PADDLE_OCR_MODELS_RELATIVE_DIR).toBe(PADDLE_OCR_ASSET_DIRECTORIES.models)
    expect(PADDLE_OCR_RUNTIME_RELATIVE_DIR).toBe(PADDLE_OCR_ASSET_DIRECTORIES.runtime)
  })
})

describe('createPaddleOcrAssetPaths', () => {
  it('returns local, same-origin paths', () => {
    expect(createPaddleOcrAssetPaths('/')).toEqual({
      detectorModelPath: '/paddleocr/ch_PP-OCRv5_det_mobile.onnx',
      recognizerModelPath: '/paddleocr/eslav_PP-OCRv5_rec_mobile.onnx',
      dictionaryPath: '/paddleocr/ppocrv5_eslav_dict.txt',
      runtimePath: '/paddleocr/runtime',
    })
  })

  it('keeps the deployment sub-path', () => {
    expect(createPaddleOcrAssetPaths('/app/').dictionaryPath).toBe(
      '/app/paddleocr/ppocrv5_eslav_dict.txt',
    )
  })

  it('never points at an external CDN', () => {
    for (const path of Object.values(createPaddleOcrAssetPaths('/'))) {
      expect(path).not.toMatch(/https?:\/\//)
    }
  })
})

describe('listPaddleOcrAssetUrls', () => {
  it('lists the models, the dictionary and every WASM binary', () => {
    const urls = listPaddleOcrAssetUrls('/')

    expect(urls).toContain('/paddleocr/ch_PP-OCRv5_det_mobile.onnx')
    expect(urls).toContain('/paddleocr/eslav_PP-OCRv5_rec_mobile.onnx')
    expect(urls).toContain('/paddleocr/ppocrv5_eslav_dict.txt')
    for (const file of ONNXRUNTIME_WEB_WASM_FILES) {
      expect(urls).toContain(`/paddleocr/runtime/${file}`)
    }
  })
})

describe('parsePaddleOcrDictionary', () => {
  it('splits the dictionary into characters and strips the trailing newline', () => {
    expect(parsePaddleOcrDictionary('а\nб\nв\n')).toEqual(['а', 'б', 'в'])
  })

  it('preserves an interior empty line because the index is significant', () => {
    expect(parsePaddleOcrDictionary('а\n\nб')).toEqual(['а', '', 'б'])
  })

  it('handles CRLF line endings', () => {
    expect(parsePaddleOcrDictionary('а\r\nб\r\n')).toEqual(['а', 'б'])
  })

  it('strips a leading UTF-8 BOM so the first class is not shifted', () => {
    expect(parsePaddleOcrDictionary('\uFEFFа\nб\n')).toEqual(['а', 'б'])
  })
})

describe('buildPaddleOcrCharacterList', () => {
  it('appends the use_space_char space of the pinned recognizer', () => {
    expect(PADDLE_OCR_RECOGNIZER_USE_SPACE_CHAR).toBe(true)
    expect(buildPaddleOcrCharacterList('а\nб\nв\n')).toEqual(['а', 'б', 'в', ' '])
  })

  it('keeps the file order and only appends the trailing space', () => {
    // The Cyrillic dictionary already starts with a space; the model appends a
    // second, trailing space, so the list must keep both positions intact.
    expect(buildPaddleOcrCharacterList(' \nа\n')).toEqual([' ', 'а', ' '])
  })

  it('can omit the space for a model trained without use_space_char', () => {
    expect(buildPaddleOcrCharacterList('а\nб\n', false)).toEqual(['а', 'б'])
  })

  it('returns an empty list for an empty file so the engine can report it', () => {
    expect(buildPaddleOcrCharacterList('')).toEqual([])
  })
})
