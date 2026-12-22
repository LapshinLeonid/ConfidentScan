import react from '@vitejs/plugin-react'
import { defineConfig, type UserConfig } from 'vite'

import { resolveViteAppPaths } from '../../scripts/vite-paths.mjs'
import { createOcrCdnRewritePlugin } from '../../scripts/vite-ocr-cdn-plugin.mjs'

// Every path is resolved from the shared `APP_TARGETS` contract in
// `scripts/repository-paths.mjs`, so the Reader never defines a second,
// independent root/public/outDir. Its Vite root, its `index.html`, its sources
// and its `public/` directory live in this workspace, and its build output
// stays inside the workspace so a manual build never empties or overwrites the
// Medical Parser production `dist/` at the repository root.
const { applicationRoot, sourceDir, publicDir, indexHtml, buildOutputDir } =
  resolveViteAppPaths('ocr-reader')

// The Reader has a single HTML entry point (no diagnostic detector probe) and
// its own build output directory inside the workspace. It does not inherit the
// Medical Parser Vite configuration, its `@/` alias or its root `dist/`.
const config: UserConfig = {
  root: applicationRoot,
  base: '/',
  publicDir,
  plugins: [react(), createOcrCdnRewritePlugin()],
  resolve: {
    alias: {
      '@': sourceDir,
    },
  },
  build: {
    // The output stays inside the Reader workspace, so a manual build never
    // touches the Medical Parser production `dist/` at the repository root.
    outDir: buildOutputDir,
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        main: indexHtml,
      },
    },
  },
  worker: {
    // The OCR worker is loaded with `{ type: 'module' }` and imports the
    // neutral engine subpaths, so it must be emitted as an ES module bundle.
    format: 'es',
    // The worker is bundled in its own Rollup build, so the rewrite plugin must
    // be registered for it as well to catch the Tesseract.js defaults there.
    plugins: () => [createOcrCdnRewritePlugin()],
  },
}

export default defineConfig(config)
