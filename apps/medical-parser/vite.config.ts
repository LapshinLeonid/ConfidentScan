import react from '@vitejs/plugin-react'
import { defineConfig, type UserConfig } from 'vite'

import {
  applicationRoot,
  buildOutputDir,
  indexHtml,
  publicDir,
  repositoryRoot,
  sourceDir,
} from '../../scripts/vite-paths.mjs'
import { createOcrCdnRewritePlugin } from '../../scripts/vite-ocr-cdn-plugin.mjs'

// The configuration is declared as a variable rather than an inline literal so
// the Vitest-only `test` block can be carried next to the Vite options without
// pulling in a second configuration file. Vitest reuses this object; the plain
// Vite build ignores the extra key.
const config: UserConfig & { test: { dir: string } } = {
  // The Vite root is the application workspace: its own `index.html`, its
  // sources and its `public/` directory all live here. Every path is set
  // explicitly so the build never depends on the current working directory.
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
    // The build output stays at the repository root so the production image
    // keeps copying a single root `dist/`. Because that directory is outside
    // the Vite root, the build would otherwise refuse to empty it; enabling it
    // explicitly limits the clean-up to this one output directory.
    outDir: buildOutputDir,
    emptyOutDir: true,
    // Only the main SPA is built into the production bundle. Both diagnostic
    // pages (the recognition-probe page and the detector-probe page) are
    // tooling-only entry points emitted by `vite.tooling.config.ts` and served
    // on a loopback port by the diagnostic scenarios, so the public production
    // bundle never carries them and no diagnostic endpoint is published.
    rolldownOptions: {
      input: {
        main: indexHtml,
      },
    },
  },
  worker: {
    // The OCR worker is loaded with `{ type: 'module' }` and imports the
    // Tesseract.js engine, so it must be emitted as an ES module bundle.
    format: 'es',
    // The worker is bundled in its own Rollup build, so the rewrite plugin must
    // be registered for it as well to catch the Tesseract.js defaults there.
    plugins: () => [createOcrCdnRewritePlugin()],
  },
  test: {
    // Vitest reuses the Vite root (the application workspace), while the test
    // suite lives in the repository-level `tests/` directory. Pinning the test
    // discovery base to the repository root keeps the suite discoverable
    // without moving it into the workspace or duplicating the configuration.
    dir: repositoryRoot,
  },
}

export default defineConfig(config)
