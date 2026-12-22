import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const verifyScript = join(repoRoot, 'scripts/verify-ocr-assets.mjs')

/** Run the verification script and capture its exit code and streams. */
const runVerify = (
  dir: string,
  env: Record<string, string> = {},
  cwd: string = repoRoot,
): { status: number; stdout: string; stderr: string } => {
  return runVerifyArgs([dir], env, cwd)
}

/** Run the verification script with explicit CLI arguments. */
const runVerifyArgs = (
  args: readonly string[],
  env: Record<string, string> = {},
  cwd: string = repoRoot,
): { status: number; stdout: string; stderr: string } => {
  try {
    const stdout = execFileSync(process.execPath, [verifyScript, ...args], {
      cwd,
      env: { ...process.env, ...env },
      encoding: 'utf8',
    })
    return { status: 0, stdout, stderr: '' }
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string }
    return {
      status: failure.status ?? 1,
      stdout: failure.stdout ?? '',
      stderr: failure.stderr ?? '',
    }
  }
}

/** Create the Tesseract.js assets the default engine needs. */
const writeTesseractAssets = (dir: string): void => {
  mkdirSync(join(dir, 'tesseract', 'core'), { recursive: true })
  mkdirSync(join(dir, 'tessdata'), { recursive: true })
  writeFileSync(join(dir, 'tesseract', 'worker.min.js'), 'worker')
  writeFileSync(join(dir, 'tesseract', 'core', 'tesseract-core.wasm.js'), 'core')
  writeFileSync(join(dir, 'tessdata', 'rus.traineddata.gz'), 'rus')
  writeFileSync(join(dir, 'tessdata', 'eng.traineddata.gz'), 'eng')
}

/** Files the PaddleOCR engine needs at runtime. */
const PADDLE_OCR_FILES = [
  'paddleocr/ch_PP-OCRv5_det_mobile.onnx',
  'paddleocr/eslav_PP-OCRv5_rec_mobile.onnx',
  'paddleocr/ppocrv5_eslav_dict.txt',
  'paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs',
  'paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm',
]

/** Create the PaddleOCR assets the alternative engine needs. */
const writePaddleOcrAssets = (dir: string): void => {
  for (const file of PADDLE_OCR_FILES) {
    const path = join(dir, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, 'asset')
  }
}

describe('scripts/verify-ocr-assets.mjs', () => {
  it('fails when the Tesseract assets are missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))

    const result = runVerify(dir)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tesseract/worker.min.js')
  })

  it('passes with only the Tesseract assets when PaddleOCR is optional', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)

    const result = runVerify(dir)

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('PaddleOCR assets are absent')
  })

  it('fails when the PaddleOCR assets are required but missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)

    const result = runVerify(dir, { OCR_ASSETS_REQUIRE_PADDLEOCR: '1' })

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('paddleocr/ppocrv5_eslav_dict.txt')
  })

  it.each(PADDLE_OCR_FILES)(
    'fails when a required PaddleOCR asset is missing from dist: %s',
    (missing) => {
      const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
      writeTesseractAssets(dir)
      writePaddleOcrAssets(dir)
      rmSync(join(dir, missing))

      const result = runVerify(dir, { OCR_ASSETS_REQUIRE_PADDLEOCR: '1' })

      expect(result.status).toBe(1)
      expect(result.stderr).toContain(missing)
    },
  )

  it('passes when every required asset is present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)
    writePaddleOcrAssets(dir)

    const result = runVerify(dir, { OCR_ASSETS_REQUIRE_PADDLEOCR: '1' })

    expect(result.status).toBe(0)
  })

  it('prefers the explicit directory argument over the environment override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)
    // The environment points at an empty directory: if the argument lost the
    // precedence, verification would inspect it and fail.
    const emptyOverride = mkdtempSync(join(tmpdir(), 'verify-ocr-'))

    const result = runVerify(dir, { OCR_ASSETS_VERIFY_DIR: emptyOverride })

    expect(result.status).toBe(0)
  })

  it('resolves the directory independently of the current working directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)
    const elsewhere = mkdtempSync(join(tmpdir(), 'verify-cwd-'))

    const result = runVerify(dir, {}, elsewhere)

    expect(result.status).toBe(0)
  })

  it('fails when a required asset is an empty file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)
    writeFileSync(join(dir, 'tesseract', 'worker.min.js'), '')

    const result = runVerify(dir)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tesseract/worker.min.js')
  })

  it('fails when the only Tesseract core file is empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)
    writeFileSync(join(dir, 'tesseract', 'core', 'tesseract-core.wasm.js'), '')

    const result = runVerify(dir)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('tesseract/core/tesseract-core*.wasm.js')
  })

  it('fails when the selected directory does not exist instead of falling back', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'verify-ocr-')), 'missing')

    const result = runVerify(dir)

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('does not exist')
  })

  it('inspects the selected ocr-reader build output by default', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-root-'))
    const readerDist = join(root, 'apps', 'ocr-reader', 'dist')
    writeTesseractAssets(readerDist)

    const readerResult = runVerifyArgs(['--app', 'ocr-reader'], {
      OCR_ASSETS_REPOSITORY_ROOT: root,
    })
    expect(readerResult.status).toBe(0)

    // The Medical Parser build output under the same root is empty, so selecting
    // the Reader must not fall back to it (and vice versa).
    const medicalResult = runVerifyArgs(['--app', 'medical-parser'], {
      OCR_ASSETS_REPOSITORY_ROOT: root,
    })
    expect(medicalResult.status).toBe(1)
    expect(medicalResult.stderr).toContain('does not exist')
  })

  it('rejects an unsupported target', () => {
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)

    const result = runVerifyArgs(['--app', 'bogus', dir])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Unknown application target')
  })

  it('lets an explicit directory argument win over the selected target', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-root-'))
    const dir = mkdtempSync(join(tmpdir(), 'verify-ocr-'))
    writeTesseractAssets(dir)

    const result = runVerifyArgs(['--app', 'ocr-reader', dir], {
      OCR_ASSETS_REPOSITORY_ROOT: root,
    })

    expect(result.status).toBe(0)
  })
})
