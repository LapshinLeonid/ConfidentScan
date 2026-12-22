import react from '@vitejs/plugin-react'
import { defineConfig, type UserConfig } from 'vite'

import {
  applicationRoot,
  detectorProbeHtml,
  recognitionProbeHtml,
  sourceDir,
  toolingBuildOutputDir,
} from '../../scripts/vite-paths.mjs'
import { createOcrCdnRewritePlugin } from '../../scripts/vite-ocr-cdn-plugin.mjs'

/**
 * Tooling-only Vite configuration of the Medical Parser.
 *
 * It emits the two unlisted diagnostic entry points — the recognition-probe
 * page and the detector-probe page, together with the modules they import —
 * into a dedicated output directory that is never the public production bundle.
 * The production build (`vite.config.ts`) therefore does not carry the probes,
 * and the diagnostic scenarios serve this output on a loopback port instead.
 *
 * Both pages are served from the same tooling bundle, so the ordinary
 * diagnostic dump and the detector probe always run against one version of the
 * tooling code from one checkout.
 *
 * The tooling build reuses the application root, the `@/` alias and the OCR CDN
 * rewrite plugin, so the probe drives the very same application modules the
 * production build does. `publicDir` is disabled because the probe page loads
 * every OCR runtime asset (Tesseract WASM/language data and PaddleOCR ONNX
 * models) from the deployed application origin at runtime, so the tooling
 * bundle never duplicates those large binaries.
 */
const config: UserConfig = {
  root: applicationRoot,
  base: '/',
  publicDir: false,
  plugins: [react(), createOcrCdnRewritePlugin()],
  resolve: {
    alias: {
      '@': sourceDir,
    },
  },
  build: {
    outDir: toolingBuildOutputDir,
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        'recognition-probe': recognitionProbeHtml,
        'detector-probe': detectorProbeHtml,
      },
    },
  },
  worker: {
    format: 'es',
    plugins: () => [createOcrCdnRewritePlugin()],
  },
}

export default defineConfig(config)
