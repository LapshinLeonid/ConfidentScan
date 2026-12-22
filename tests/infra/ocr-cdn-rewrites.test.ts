import { describe, expect, it } from 'vitest'

import { assertNoExternalCdn, rewriteOcrCdnDefaults } from '../../scripts/ocr-cdn-rewrites.mjs'

describe('scripts/ocr-cdn-rewrites.mjs', () => {
  it('rewrites the tesseract.js default worker URL to a local path', () => {
    const source = 'workerPath:`https://cdn.jsdelivr.net/npm/tesseract.js@v${n}/dist/worker.min.js`'

    const rewritten = rewriteOcrCdnDefaults(source)

    expect(rewritten).not.toContain('cdn.jsdelivr.net')
    expect(rewritten).toContain('/tesseract/')
  })

  it('leaves content without CDN defaults unchanged', () => {
    const source = 'const workerPath = "/tesseract/worker.min.js"'

    expect(rewriteOcrCdnDefaults(source)).toBe(source)
  })

  it('accepts a bundle that no longer references an external CDN', () => {
    expect(() =>
      assertNoExternalCdn('const url = "/tesseract/worker.min.js"', 'chunk.js'),
    ).not.toThrow()
  })

  it('fails with a clear error when an external CDN reference remains', () => {
    expect(() =>
      assertNoExternalCdn('const cdn = "https://unpkg.com/pkg/index.js"', 'chunk.js'),
    ).toThrow(/external CDN/)
  })
})
