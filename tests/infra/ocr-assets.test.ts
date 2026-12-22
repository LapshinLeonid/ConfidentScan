import { existsSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import {
  PADDLE_OCR_DETECTOR_MODEL_SHA256,
  PADDLE_OCR_DICTIONARY_SHA256,
  PADDLE_OCR_RECOGNIZER_MODEL_SHA256,
} from '@confidentscan/ocr-core'
import { readAppFile, readRepoFile, repoPath } from '../helpers/paths.ts'

// Runtime dependencies live in the application manifest inside the workspace,
// while the shared build scripts and their build-time asset dependencies stay
// in the repository-level manifest.
const packageJson = JSON.parse(readAppFile('package.json')) as {
  dependencies: Record<string, string>
  scripts: Record<string, string>
}
const rootPackageJson = JSON.parse(readRepoFile('package.json')) as {
  scripts: Record<string, string>
  devDependencies: Record<string, string>
}
const gitignore = readRepoFile('.gitignore')
const nginxConf = readRepoFile('nginx.conf')
const normalizedNginx = nginxConf.replace(/\s+/g, ' ')
const convertScript = readRepoFile('scripts/paddleocr-to-onnx/convert.py')

describe('OCR asset dependencies', () => {
  it('declares tesseract.js as an exact-pinned runtime dependency', () => {
    const version = packageJson.dependencies['tesseract.js']
    expect(version).toBe('7.0.0')
    expect(version).not.toMatch(/[\^~]/)
  })

  it('pins the build-time asset sources exactly', () => {
    for (const name of ['tesseract.js-core', '@tesseract.js-data/eng', '@tesseract.js-data/rus']) {
      const version = rootPackageJson.devDependencies[name]
      expect(version).toBeDefined()
      expect(version).not.toMatch(/[\^~]/)
    }
  })

  it('syncs the assets before dev and build, and via a dedicated script', () => {
    expect(rootPackageJson.scripts['sync:ocr']).toBe('node scripts/sync-ocr-assets.mjs')
    // The lifecycle hooks belong to the application workspace, so they run for
    // both the delegating root CLI and a direct workspace invocation.
    expect(packageJson.scripts['sync:ocr']).toBe(
      'node ../../scripts/sync-ocr-assets.mjs --app medical-parser',
    )
    expect(packageJson.scripts['verify:ocr-assets']).toBe(
      'node ../../scripts/verify-ocr-assets.mjs --app medical-parser',
    )
    expect(packageJson.scripts['prebuild']).toBe('npm run sync:ocr')
    expect(packageJson.scripts['predev']).toBe('npm run sync:ocr')
    // The root must not repeat the same sync, or delegation would run it twice.
    expect(rootPackageJson.scripts['prebuild']).toBeUndefined()
    expect(rootPackageJson.scripts['predev']).toBeUndefined()
  })
})

describe('.gitignore', () => {
  it('ignores the generated OCR asset directories', () => {
    const lines = gitignore.split('\n').map((line) => line.trim())
    expect(lines).toContain('apps/medical-parser/public/tessdata/')
    expect(lines).toContain('apps/medical-parser/public/tesseract/')
  })
})

describe('nginx.conf OCR asset caching', () => {
  it('caches the gzip-compressed language models for a month', () => {
    expect(normalizedNginx).toMatch(/location ~\* \\\.traineddata\(\\\.gz\)\?\$ \{/)
    expect(normalizedNginx).toContain('application/gzip gz;')
    expect(normalizedNginx).toMatch(/Cache-Control "public, max-age=2592000"/)
  })

  it('caches the Tesseract.js worker and WASM core for a month', () => {
    expect(normalizedNginx).toMatch(/location \/tesseract\/ \{/)
    expect(normalizedNginx).toMatch(/location \/tesseract\/ \{ .*?expires 30d;/)
  })

  it('never references an external CDN', () => {
    expect(nginxConf).not.toMatch(/https?:\/\//)
  })
})

describe('PaddleOCR ONNX prototype assets', () => {
  it('declares onnxruntime-web as an exact-pinned runtime dependency', () => {
    const version = packageJson.dependencies['onnxruntime-web']
    expect(version).toBe('1.31.1')
    expect(version).not.toMatch(/[\^~]/)
  })

  it('exposes the conversion and sync scripts', () => {
    expect(rootPackageJson.scripts['convert:paddleocr']).toContain('paddleocr-to-onnx')
    expect(rootPackageJson.scripts['sync:ocr']).toBe('node scripts/sync-ocr-assets.mjs')
  })

  it('ignores the generated PaddleOCR asset directories', () => {
    const lines = gitignore.split('\n').map((line) => line.trim())
    expect(lines).toContain('apps/medical-parser/public/paddleocr/')
    expect(lines).toContain('models/paddleocr/')
  })

  it('caches the PaddleOCR assets for a month and keeps them same-origin', () => {
    expect(normalizedNginx).toMatch(/location \/paddleocr\/ \{/)
    expect(normalizedNginx).toMatch(/location \/paddleocr\/ \{ .*?expires 30d;/)
  })

  it('ships the reproducible conversion script', () => {
    expect(existsSync(repoPath('scripts/paddleocr-to-onnx/convert.py'))).toBe(true)
  })

  it('pins the SHA-256 and size of every downloaded asset', () => {
    // The pins are the same values the runtime asset module documents, so a
    // drift between the preparation script and the engine is caught here.
    for (const sha256 of [
      PADDLE_OCR_DETECTOR_MODEL_SHA256,
      PADDLE_OCR_RECOGNIZER_MODEL_SHA256,
      PADDLE_OCR_DICTIONARY_SHA256,
    ]) {
      expect(convertScript).toContain(sha256)
    }
    expect(convertScript).toContain('actual_sha256 != source.sha256')
    expect(convertScript).toContain('actual_size != source.size')
  })
})
