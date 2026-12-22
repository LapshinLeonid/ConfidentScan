import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { repoRoot } from '../helpers/paths.ts'

const syncScript = join(repoRoot, 'scripts/sync-ocr-assets.mjs')
const verifyScript = join(repoRoot, 'scripts/verify-ocr-assets.mjs')

/** Write the three source PaddleOCR files the sync script copies. */
const writePaddleOcrSources = (dir: string, files: readonly string[]): void => {
  for (const name of files) {
    writeFileSync(join(dir, name), `dummy ${name}`)
  }
}

/** Run the sync script against the installed packages, writing into `outDir`. */
const runSync = (
  outDir: string,
  env: Record<string, string> = {},
  cwd: string = repoRoot,
): string =>
  execFileSync(process.execPath, [syncScript], {
    cwd,
    env: { ...process.env, OCR_ASSETS_PUBLIC_DIR: outDir, ...env },
    encoding: 'utf8',
  })

/** Run the sync script with explicit CLI arguments. */
const runSyncArgs = (
  args: readonly string[],
  env: Record<string, string> = {},
  cwd: string = repoRoot,
): string =>
  execFileSync(process.execPath, [syncScript, ...args], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  })

describe('scripts/sync-ocr-assets.mjs', () => {
  it('produces the worker, the WASM core and both language models locally', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    runSync(outDir)

    const worker = readFileSync(join(outDir, 'tesseract', 'worker.min.js'), 'utf8')
    expect(worker.length).toBeGreaterThan(0)
    expect(worker).not.toContain('cdn.jsdelivr.net')

    const coreFiles = readdirSync(join(outDir, 'tesseract', 'core'))
    expect(coreFiles).toContain('tesseract-core.wasm.js')
    expect(coreFiles).toContain('tesseract-core-simd.wasm.js')
    expect(coreFiles.every((name) => name.endsWith('.wasm.js'))).toBe(true)

    for (const language of ['rus', 'eng']) {
      const model = readFileSync(join(outDir, 'tessdata', `${language}.traineddata.gz`))
      // gzip magic bytes: the language models are shipped compressed.
      expect(model[0]).toBe(0x1f)
      expect(model[1]).toBe(0x8b)
    }
  })

  it('is idempotent: a second run copies nothing', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    runSync(outDir)

    const secondRun = runSync(outDir)
    expect(secondRun).toContain('0 written')
  })

  it('writes to the same place regardless of the current working directory', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const elsewhere = mkdtempSync(join(tmpdir(), 'ocr-cwd-'))

    runSync(outDir, {}, elsewhere)

    expect(existsSync(join(outDir, 'tesseract', 'worker.min.js'))).toBe(true)
  })

  it('fails with a clear error when the pinned packages are missing', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const emptyModules = mkdtempSync(join(tmpdir(), 'empty-modules-'))

    expect(() => runSync(outDir, { OCR_ASSETS_NODE_MODULES_DIR: emptyModules })).toThrow(/npm ci/)
  })

  it('copies the optional PaddleOCR assets when the conversion output is present', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const paddleDir = mkdtempSync(join(tmpdir(), 'paddle-models-'))
    for (const name of [
      'ch_PP-OCRv5_det_mobile.onnx',
      'eslav_PP-OCRv5_rec_mobile.onnx',
      'ppocrv5_eslav_dict.txt',
    ]) {
      writeFileSync(join(paddleDir, name), `dummy ${name}`)
    }

    const output = runSync(outDir, { OCR_ASSETS_PADDLEOCR_DIR: paddleDir })

    expect(output).toContain('paddleocr/ch_PP-OCRv5_det_mobile.onnx')
    expect(readFileSync(join(outDir, 'paddleocr', 'ppocrv5_eslav_dict.txt'), 'utf8')).toBe(
      'dummy ppocrv5_eslav_dict.txt',
    )
    expect(
      existsSync(join(outDir, 'paddleocr', 'runtime', 'ort-wasm-simd-threaded.jsep.wasm')),
    ).toBe(true)
  })

  it('skips the PaddleOCR assets when the conversion output is absent', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const missing = join(mkdtempSync(join(tmpdir(), 'paddle-missing-')), 'nested')

    const output = runSync(outDir, { OCR_ASSETS_PADDLEOCR_DIR: missing })

    expect(output).toContain('PaddleOCR assets not found')
    expect(existsSync(join(outDir, 'paddleocr'))).toBe(false)
  })

  it('fails when the PaddleOCR assets are required but the conversion output is absent', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const missing = join(mkdtempSync(join(tmpdir(), 'paddle-missing-')), 'nested')

    expect(() =>
      runSync(outDir, {
        OCR_ASSETS_PADDLEOCR_DIR: missing,
        OCR_ASSETS_REQUIRE_PADDLEOCR: '1',
      }),
    ).toThrow(/PaddleOCR assets are required/)
  })

  it('fails when the PaddleOCR assets are required but incomplete', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const paddleDir = mkdtempSync(join(tmpdir(), 'paddle-models-'))
    // Only one of the three model files is present.
    writeFileSync(join(paddleDir, 'ch_PP-OCRv5_det_mobile.onnx'), 'detector')

    expect(() =>
      runSync(outDir, {
        OCR_ASSETS_PADDLEOCR_DIR: paddleDir,
        OCR_ASSETS_REQUIRE_PADDLEOCR: '1',
      }),
    ).toThrow(/eslav_PP-OCRv5_rec_mobile\.onnx/)
  })

  it('fails when the required recognition dictionary is missing', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const paddleDir = mkdtempSync(join(tmpdir(), 'paddle-models-'))
    writePaddleOcrSources(paddleDir, [
      'ch_PP-OCRv5_det_mobile.onnx',
      'eslav_PP-OCRv5_rec_mobile.onnx',
    ])

    expect(() =>
      runSync(outDir, {
        OCR_ASSETS_PADDLEOCR_DIR: paddleDir,
        OCR_ASSETS_REQUIRE_PADDLEOCR: '1',
      }),
    ).toThrow(/ppocrv5_eslav_dict\.txt/)
  })

  it('fails when a required ONNX Runtime WASM file is missing from the package', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const paddleDir = mkdtempSync(join(tmpdir(), 'paddle-models-'))
    writePaddleOcrSources(paddleDir, [
      'ch_PP-OCRv5_det_mobile.onnx',
      'eslav_PP-OCRv5_rec_mobile.onnx',
      'ppocrv5_eslav_dict.txt',
    ])

    // A fake node_modules that has the Tesseract.js packages but an
    // onnxruntime-web without any WASM runtime file.
    const fakeModules = mkdtempSync(join(tmpdir(), 'fake-modules-'))
    for (const pkg of ['tesseract.js', 'tesseract.js-core', '@tesseract.js-data']) {
      symlinkSync(join(repoRoot, 'node_modules', pkg), join(fakeModules, pkg), 'dir')
    }
    mkdirSync(join(fakeModules, 'onnxruntime-web', 'dist'), { recursive: true })

    expect(() =>
      runSync(outDir, {
        OCR_ASSETS_NODE_MODULES_DIR: fakeModules,
        OCR_ASSETS_PADDLEOCR_DIR: paddleDir,
        OCR_ASSETS_REQUIRE_PADDLEOCR: '1',
      }),
    ).toThrow(/ort-wasm-simd-threaded\.jsep\.mjs/)
  })

  it('fails when the installed bundle requests a runtime file that is not copied', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const paddleDir = mkdtempSync(join(tmpdir(), 'paddle-models-'))
    writePaddleOcrSources(paddleDir, [
      'ch_PP-OCRv5_det_mobile.onnx',
      'eslav_PP-OCRv5_rec_mobile.onnx',
      'ppocrv5_eslav_dict.txt',
    ])

    const fakeModules = mkdtempSync(join(tmpdir(), 'fake-modules-'))
    for (const pkg of ['tesseract.js', 'tesseract.js-core', '@tesseract.js-data']) {
      symlinkSync(join(repoRoot, 'node_modules', pkg), join(fakeModules, pkg), 'dir')
    }
    const distDir = join(fakeModules, 'onnxruntime-web', 'dist')
    mkdirSync(distDir, { recursive: true })
    // The copied JSEP pair is present, but the bundle also names the JSPI pair,
    // which the sync script does not copy: the guard must reject the mismatch.
    writeFileSync(join(distDir, 'ort-wasm-simd-threaded.jsep.mjs'), 'glue')
    writeFileSync(join(distDir, 'ort-wasm-simd-threaded.jsep.wasm'), 'wasm')
    writeFileSync(
      join(distDir, 'ort.bundle.min.mjs'),
      'const runtime = "ort-wasm-simd-threaded.jspi.mjs"',
    )

    expect(() =>
      runSync(outDir, {
        OCR_ASSETS_NODE_MODULES_DIR: fakeModules,
        OCR_ASSETS_PADDLEOCR_DIR: paddleDir,
        OCR_ASSETS_REQUIRE_PADDLEOCR: '1',
      }),
    ).toThrow(/ort-wasm-simd-threaded\.jspi\.mjs/)
  })

  it('produces a bundle that verify-ocr-assets.mjs accepts when assets are required', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const paddleDir = mkdtempSync(join(tmpdir(), 'paddle-models-'))
    writePaddleOcrSources(paddleDir, [
      'ch_PP-OCRv5_det_mobile.onnx',
      'eslav_PP-OCRv5_rec_mobile.onnx',
      'ppocrv5_eslav_dict.txt',
    ])

    runSync(outDir, {
      OCR_ASSETS_PADDLEOCR_DIR: paddleDir,
      OCR_ASSETS_REQUIRE_PADDLEOCR: '1',
    })

    // The verifier is the same gate the Docker build runs on dist/, so a synced
    // directory must contain every file it checks for.
    const verified = execFileSync(process.execPath, [verifyScript, outDir], {
      cwd: repoRoot,
      env: { ...process.env, OCR_ASSETS_REQUIRE_PADDLEOCR: '1' },
      encoding: 'utf8',
    })
    expect(verified).toContain('all required OCR assets are present')
    for (const file of [
      'paddleocr/ch_PP-OCRv5_det_mobile.onnx',
      'paddleocr/eslav_PP-OCRv5_rec_mobile.onnx',
      'paddleocr/ppocrv5_eslav_dict.txt',
      'paddleocr/runtime/ort-wasm-simd-threaded.jsep.mjs',
      'paddleocr/runtime/ort-wasm-simd-threaded.jsep.wasm',
    ]) {
      expect(existsSync(join(outDir, file))).toBe(true)
    }
  })

  it('syncs only the Reader target and never touches the Medical Parser public dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'sync-root-'))

    runSyncArgs(['--app', 'ocr-reader'], {
      OCR_ASSETS_REPOSITORY_ROOT: root,
      OCR_ASSETS_NODE_MODULES_DIR: join(repoRoot, 'node_modules'),
    })

    expect(
      existsSync(join(root, 'apps', 'ocr-reader', 'public', 'tesseract', 'worker.min.js')),
    ).toBe(true)
    expect(existsSync(join(root, 'apps', 'medical-parser', 'public'))).toBe(false)
  })

  it('syncs only the Medical Parser target and never touches the Reader public dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'sync-root-'))

    runSyncArgs(['--app', 'medical-parser'], {
      OCR_ASSETS_REPOSITORY_ROOT: root,
      OCR_ASSETS_NODE_MODULES_DIR: join(repoRoot, 'node_modules'),
    })

    expect(
      existsSync(join(root, 'apps', 'medical-parser', 'public', 'tesseract', 'worker.min.js')),
    ).toBe(true)
    expect(existsSync(join(root, 'apps', 'ocr-reader', 'public'))).toBe(false)
  })

  it('keeps the historical Medical Parser default when no target is selected', () => {
    const root = mkdtempSync(join(tmpdir(), 'sync-root-'))

    runSyncArgs([], {
      OCR_ASSETS_REPOSITORY_ROOT: root,
      OCR_ASSETS_NODE_MODULES_DIR: join(repoRoot, 'node_modules'),
    })

    expect(
      existsSync(join(root, 'apps', 'medical-parser', 'public', 'tesseract', 'worker.min.js')),
    ).toBe(true)
    expect(existsSync(join(root, 'apps', 'ocr-reader', 'public'))).toBe(false)
  })

  it('rejects an unsupported target', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))

    expect(() => runSyncArgs(['--app', 'bogus'], { OCR_ASSETS_PUBLIC_DIR: outDir })).toThrow(
      /Unknown application target/,
    )
  })

  it('treats an empty required PaddleOCR model as missing in strict mode', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const paddleDir = mkdtempSync(join(tmpdir(), 'paddle-models-'))
    writePaddleOcrSources(paddleDir, ['eslav_PP-OCRv5_rec_mobile.onnx', 'ppocrv5_eslav_dict.txt'])
    // The detector file exists but is empty: strict mode must reject it.
    writeFileSync(join(paddleDir, 'ch_PP-OCRv5_det_mobile.onnx'), '')

    expect(() =>
      runSync(outDir, {
        OCR_ASSETS_PADDLEOCR_DIR: paddleDir,
        OCR_ASSETS_REQUIRE_PADDLEOCR: '1',
      }),
    ).toThrow(/ch_PP-OCRv5_det_mobile\.onnx/)
  })

  it('enables strict mode through the --strict flag as well', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ocr-assets-'))
    const missing = join(mkdtempSync(join(tmpdir(), 'paddle-missing-')), 'nested')

    expect(() =>
      runSyncArgs(['--strict'], {
        OCR_ASSETS_PUBLIC_DIR: outDir,
        OCR_ASSETS_PADDLEOCR_DIR: missing,
      }),
    ).toThrow(/PaddleOCR assets are required/)
  })
})
