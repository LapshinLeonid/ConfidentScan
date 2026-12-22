// Shared Vite plugin that rewrites and audits the external CDN defaults that
// `tesseract.js` ships inside its own code.
//
// The application always passes explicit same-origin paths to the OCR engine,
// so those defaults are never used at runtime, but they would still end up in
// the bundle and trip the production CDN audit in `Dockerfile`. The rewrite
// runs while the chunks are being rendered, i.e. before their content hashes
// are computed, so an emitted asset file name always matches its contents.
//
// Both application builds register the plugin for the main bundle and for the
// separate worker bundle, so the two configurations share one implementation
// instead of duplicating the `renderChunk` hook.

import { assertNoExternalCdn, rewriteOcrCdnDefaults } from './ocr-cdn-rewrites.mjs'

/**
 * Create the OCR CDN rewrite/audit plugin.
 *
 * Returns:
 *   A Vite plugin whose `renderChunk` hook rewrites the known external CDN
 *   defaults to same-origin paths and fails the build when a forbidden host
 *   survives.
 */
export const createOcrCdnRewritePlugin = () => ({
  name: 'rewrite-ocr-cdn-defaults',
  renderChunk(code, chunk) {
    const rewritten = rewriteOcrCdnDefaults(code)
    assertNoExternalCdn(rewritten, chunk.fileName)
    return rewritten === code ? null : rewritten
  },
})
