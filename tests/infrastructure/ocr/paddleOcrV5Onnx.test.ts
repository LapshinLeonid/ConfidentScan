// Optional integration test for the pinned PP-OCRv5 ONNX models.
//
// The model binaries are large and are not committed (see `.gitignore`), so the
// test only runs when the prepared assets are present: it reads them from
// `OCR_V5_MODEL_DIR` when set, and from `models/paddleocr/` otherwise (the
// directory `npm run convert:paddleocr` writes). When the assets are absent the
// whole suite is skipped, so the default `npm test` run is unaffected.
//
// The test loads both models with ONNX Runtime Web (WASM backend) exactly as the
// browser engine does, which proves that the pinned opset-14 exports execute on
// the pinned runtime and that the recognizer emits the expected class count.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  PADDLE_OCR_DETECTOR_MODEL_FILE,
  PADDLE_OCR_DICTIONARY_CHARACTER_COUNT,
  PADDLE_OCR_DICTIONARY_FILE,
  PADDLE_OCR_RECOGNIZER_CLASS_COUNT,
  PADDLE_OCR_RECOGNIZER_MODEL_FILE,
  parsePaddleOcrDictionary,
} from '@confidentscan/ocr-core'
import { repoRoot } from '../../helpers/paths.ts'

const modelDir = process.env.OCR_V5_MODEL_DIR
  ? process.env.OCR_V5_MODEL_DIR
  : join(repoRoot, 'models', 'paddleocr')

const detectorPath = join(modelDir, PADDLE_OCR_DETECTOR_MODEL_FILE)
const recognizerPath = join(modelDir, PADDLE_OCR_RECOGNIZER_MODEL_FILE)
const dictionaryPath = join(modelDir, PADDLE_OCR_DICTIONARY_FILE)
const available = [detectorPath, recognizerPath, dictionaryPath].every((path) => existsSync(path))

/** Load a model and run it on an all-zero float tensor of shape `[1, 3, H, W]`. */
const runModel = async (
  path: string,
  height: number,
  width: number,
): Promise<readonly number[]> => {
  const ort = await import('onnxruntime-web')
  ort.env.wasm.numThreads = 1
  ort.env.wasm.wasmPaths = join(repoRoot, 'node_modules', 'onnxruntime-web', 'dist') + '/'

  const session = await ort.InferenceSession.create(new Uint8Array(readFileSync(path)), {
    executionProviders: ['wasm'],
  })
  try {
    const tensor = new ort.Tensor('float32', new Float32Array(3 * height * width), [
      1,
      3,
      height,
      width,
    ])
    const inputName = session.inputNames[0] ?? 'x'
    const outputs = await session.run({ [inputName]: tensor })
    const outputName = session.outputNames[0] ?? ''
    const output = outputs[outputName]
    if (!output) {
      throw new Error(`The model returned no output named '${outputName}'`)
    }
    return output.dims
  } finally {
    await session.release()
  }
}

describe.skipIf(!available)('PP-OCRv5 ONNX models on ONNX Runtime Web', () => {
  it('runs the detector with a dynamic input and returns a probability map', async () => {
    const dims = await runModel(detectorPath, 64, 64)
    expect(dims).toEqual([1, 1, 64, 64])
  }, 120_000)

  it('runs the recognizer and emits one class per dictionary character, space and blank', async () => {
    const dims = await runModel(recognizerPath, 48, 320)
    expect(dims).toHaveLength(3)
    expect(dims[dims.length - 1]).toBe(PADDLE_OCR_RECOGNIZER_CLASS_COUNT)
  }, 120_000)

  it('ships a dictionary whose characters match the recognizer class count', () => {
    const characters = parsePaddleOcrDictionary(readFileSync(dictionaryPath, 'utf8'))
    expect(characters).toHaveLength(PADDLE_OCR_DICTIONARY_CHARACTER_COUNT)
    // characters + the use_space_char space + the CTC blank = the class count.
    expect(characters.length + 1 + 1).toBe(PADDLE_OCR_RECOGNIZER_CLASS_COUNT)
  })
})
