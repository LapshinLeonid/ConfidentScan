/**
 * Locations and versions of the PaddleOCR ONNX assets used by the browser
 * prototype.
 *
 * The prototype runs entirely offline: the detection model, the recognition
 * model, the character dictionary and the ONNX Runtime Web WASM binaries are
 * all served from the application origin. This module is the single source of
 * truth for the pinned model revision, the file names, the pinned SHA-256
 * digests and the local paths; the files themselves are fetched by
 * `scripts/paddleocr-to-onnx/convert.py` (see `docs/paddleocr-onnx.md`) and
 * copied into the consuming application's static `paddleocr/` directory by
 * `scripts/sync-ocr-assets.mjs`.
 *
 * Unlike the Tesseract.js assets, the PaddleOCR models are not shipped inside
 * an npm package, so they are not part of the default bundle: the sync script
 * copies them only when the conversion output is present, and the prototype
 * reports a typed error (without any network access) when they are missing.
 */

import { resolveOCRAssetUrl } from './ocrAssetUrl.ts'

/**
 * Pinned PaddleOCR model revision.
 *
 * Both models are the `PP-OCRv5` mobile revision: the language-agnostic
 * `ch_PP-OCRv5_det_mobile` detector and the `eslav_PP-OCRv5_mobile_rec`
 * recognizer, which recognizes Russian, Belarusian, Ukrainian and English with
 * a single set of weights. PP-OCRv5 is a large accuracy improvement over the
 * previous PP-OCRv3 Cyrillic recognizer.
 */
export const PADDLE_OCR_MODEL_REVISION = 'PP-OCRv5'

/** Pinned version of the `onnxruntime-web` runtime. Keep in sync with `package.json`. */
export const ONNXRUNTIME_WEB_VERSION = '1.31.1'

/** File name of the text-detection model. */
export const PADDLE_OCR_DETECTOR_MODEL_FILE = 'ch_PP-OCRv5_det_mobile.onnx'

/** File name of the East-Slavic text-recognition model. */
export const PADDLE_OCR_RECOGNIZER_MODEL_FILE = 'eslav_PP-OCRv5_rec_mobile.onnx'

/** File name of the recognition character dictionary. */
export const PADDLE_OCR_DICTIONARY_FILE = 'ppocrv5_eslav_dict.txt'

/**
 * Pinned SHA-256 digests and byte sizes of the model assets.
 *
 * The PP-OCRv5 models are not converted locally: PaddlePaddle 3.x serves the
 * inference models in the new PIR format, which the pinned `paddle2onnx` cannot
 * parse, so the ready-made ONNX exports published by the RapidOCR project are
 * used instead. Each download is verified against these digests and sizes
 * before it is accepted (see `scripts/paddleocr-to-onnx/convert.py`), so a
 * drifted or substituted asset is rejected instead of being shipped silently.
 *
 * The digests are the ones published in RapidOCR's `default_models.yaml`
 * (`v3.10.0`) and were re-verified against the downloaded files.
 */
export const PADDLE_OCR_DETECTOR_MODEL_SHA256 =
  '4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae'

/** Pinned SHA-256 digest of the text-recognition model. */
export const PADDLE_OCR_RECOGNIZER_MODEL_SHA256 =
  '08705d6721849b1347d26187f15a5e362c431963a2a62bfff4feac578c489aab'

/** Pinned SHA-256 digest of the recognition dictionary. */
export const PADDLE_OCR_DICTIONARY_SHA256 =
  '3e95f1581557162870cacdba5af91a4c6be2890710d395b0c3c7578e7ee5e6eb'

/** Pinned byte size of the text-detection model. */
export const PADDLE_OCR_DETECTOR_MODEL_BYTES = 4_819_576

/** Pinned byte size of the text-recognition model. */
export const PADDLE_OCR_RECOGNIZER_MODEL_BYTES = 7_911_802

/** Pinned byte size of the recognition dictionary. */
export const PADDLE_OCR_DICTIONARY_BYTES = 1663

/**
 * Number of characters in the pinned recognition dictionary.
 *
 * The `eslav` dictionary has one character per line; the model appends the
 * `use_space_char` space and prepends the CTC blank, so the recognizer emits
 * one class per dictionary character plus the space plus the blank.
 */
export const PADDLE_OCR_DICTIONARY_CHARACTER_COUNT = 517

/**
 * Number of classes the pinned recognizer emits.
 *
 * It is `PADDLE_OCR_DICTIONARY_CHARACTER_COUNT` plus the trailing space plus
 * the CTC blank. The engine validates the loaded model against the dictionary
 * before decoding (see `assertRecognizerDictionaryMatchesModel`), so this
 * documented value is the expected result of that check.
 */
export const PADDLE_OCR_RECOGNIZER_CLASS_COUNT = 519

/**
 * Whether the pinned recognition model was trained with `use_space_char`.
 *
 * The PP-OCRv5 East-Slavic recognizer is trained with `use_space_char: true`,
 * so PaddleOCR appends a space to the characters read from the dictionary file
 * before prepending the CTC blank. The model therefore emits one more class
 * than the file has lines, and that extra class is the space the model was
 * trained to output. The decoder must keep the same trailing space, otherwise
 * the class the model emits for a word separator is dropped and words are
 * glued together.
 */
export const PADDLE_OCR_RECOGNIZER_USE_SPACE_CHAR = true

/**
 * File name of the ONNX Runtime Web WASM binary of the pinned version.
 *
 * The default `onnxruntime-web` browser bundle is the JSEP (WebGPU/WebNN)
 * build, so the runtime compiles the `simd-threaded.jsep` binary. The engine
 * fetches this file itself (see {@link resolvePaddleOcrRuntimeWasmUrl}) so that
 * the large, cold download is not counted against the ONNX Runtime WASM
 * initialization timeout.
 */
export const ONNXRUNTIME_WEB_WASM_BINARY_FILE = 'ort-wasm-simd-threaded.jsep.wasm'

/**
 * WASM artifacts of ONNX Runtime Web expected in the runtime directory.
 *
 * Both the JSEP glue script (`.mjs`) and its `.wasm` binary are copied locally
 * so the runtime never falls back to a CDN; serving the non-JSEP pair instead
 * left the runtime missing and the engine could never initialize.
 */
export const ONNXRUNTIME_WEB_WASM_FILES = [
  'ort-wasm-simd-threaded.jsep.mjs',
  ONNXRUNTIME_WEB_WASM_BINARY_FILE,
] as const

/** Relative directory of the PaddleOCR models inside the static root. */
export const PADDLE_OCR_ASSET_DIRECTORIES = {
  models: 'paddleocr',
  runtime: 'paddleocr/runtime',
} as const

/** Local, same-origin paths of the PaddleOCR assets. */
export interface PaddleOcrAssetPaths {
  /** Absolute URL of the converted text-detection model. */
  readonly detectorModelPath: string

  /** Absolute URL of the converted text-recognition model. */
  readonly recognizerModelPath: string

  /** Absolute URL of the recognition character dictionary. */
  readonly dictionaryPath: string

  /** Absolute URL of the directory with the ONNX Runtime Web WASM binaries. */
  readonly runtimePath: string
}

/**
 * Build the local asset paths handed to the PaddleOCR prototype.
 *
 * Args:
 *   baseUrl: Optional base URL override; defaults to `import.meta.env.BASE_URL`.
 *
 * Returns:
 *   Local, same-origin paths for the pinned PaddleOCR and ONNX Runtime Web
 *   assets.
 */
export function createPaddleOcrAssetPaths(baseUrl?: string): PaddleOcrAssetPaths {
  return {
    detectorModelPath: resolveOCRAssetUrl(
      `${PADDLE_OCR_ASSET_DIRECTORIES.models}/${PADDLE_OCR_DETECTOR_MODEL_FILE}`,
      baseUrl,
    ),
    recognizerModelPath: resolveOCRAssetUrl(
      `${PADDLE_OCR_ASSET_DIRECTORIES.models}/${PADDLE_OCR_RECOGNIZER_MODEL_FILE}`,
      baseUrl,
    ),
    dictionaryPath: resolveOCRAssetUrl(
      `${PADDLE_OCR_ASSET_DIRECTORIES.models}/${PADDLE_OCR_DICTIONARY_FILE}`,
      baseUrl,
    ),
    runtimePath: resolveOCRAssetUrl(PADDLE_OCR_ASSET_DIRECTORIES.runtime, baseUrl),
  }
}

/**
 * List every local PaddleOCR asset URL that must be available for recognition.
 *
 * Args:
 *   baseUrl: Optional base URL override; defaults to `import.meta.env.BASE_URL`.
 *
 * Returns:
 *   The detection model, the recognition model, the character dictionary and
 *   every ONNX Runtime Web WASM binary.
 */
export function listPaddleOcrAssetUrls(baseUrl?: string): string[] {
  const paths = createPaddleOcrAssetPaths(baseUrl)
  const runtimeUrls = ONNXRUNTIME_WEB_WASM_FILES.map((file) =>
    resolveOCRAssetUrl(`${PADDLE_OCR_ASSET_DIRECTORIES.runtime}/${file}`, baseUrl),
  )

  return [paths.detectorModelPath, paths.recognizerModelPath, paths.dictionaryPath, ...runtimeUrls]
}

/**
 * Parse the character dictionary of the recognition model.
 *
 * The dictionary is a UTF-8 text file with one character per line. A trailing
 * newline is stripped, but an interior empty line is preserved because the
 * dictionary position is significant: the character index is the class index
 * minus the CTC blank offset, so dropping a line would shift every following
 * character.
 *
 * Args:
 *   content: Raw text content of the dictionary file.
 *
 * Returns:
 *   The ordered characters of the dictionary.
 */
export function parsePaddleOcrDictionary(content: string): string[] {
  // A UTF-8 BOM would otherwise become part of the first character and shift
  // every following class index by one, so it is stripped before splitting.
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const lines = normalized.split('\n')

  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop()
  }

  return lines
}

/**
 * Build the recognizer's character list from the dictionary file.
 *
 * Mirrors PaddleOCR's `CTCLabelDecode`: the characters of the file are read
 * first and, when the model was trained with `use_space_char`, a space is
 * appended after them. The blank is not part of this list; it is prepended
 * implicitly by the class index offset in {@link decodeCTCGreedy}.
 *
 * Args:
 *   content: Raw text content of the dictionary file.
 *   useSpaceChar: Whether to append the `use_space_char` space. Defaults to the
 *     pinned model's setting.
 *
 * Returns:
 *   The recognizer's ordered characters, one entry per non-blank class. An
 *   empty file yields an empty list, so the caller can still report a missing
 *   dictionary instead of silently decoding nothing.
 */
export function buildPaddleOcrCharacterList(
  content: string,
  useSpaceChar: boolean = PADDLE_OCR_RECOGNIZER_USE_SPACE_CHAR,
): string[] {
  const characters = parsePaddleOcrDictionary(content)
  if (useSpaceChar && characters.length > 0) {
    characters.push(' ')
  }
  return characters
}
