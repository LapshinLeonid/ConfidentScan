import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'
import { build, type Plugin } from 'vite'

import { FORBIDDEN_CDN_HOSTS } from '../../scripts/ocr-cdn-rewrites.mjs'
import { repoPath } from '../helpers/paths.ts'

// The two applications build with their own Vite configuration into separate
// temporary output directories, so the assertions below exercise the real
// production bundles without ever touching a user build (`dist/` or
// `apps/ocr-reader/dist/`).

const MEDICAL_APP = 'apps/medical-parser'
const READER_APP = 'apps/ocr-reader'

interface BuildResult {
  /** Absolute temporary output directory the application was built into. */
  outDir: string
  /** Every source module id that ended up in the emitted chunks. */
  moduleIds: readonly string[]
}

interface SnapshotEntry {
  path: string
  size: number
}

/** Collect every module id that ends up in the emitted chunks of one build. */
const collectModuleIdsPlugin = (into: Set<string>): Plugin => ({
  name: 'collect-module-ids',
  generateBundle(_options, bundle) {
    for (const output of Object.values(bundle)) {
      if (output.type === 'chunk') {
        for (const id of output.moduleIds) {
          into.add(id.split('\\').join('/'))
        }
      }
    }
  },
})

/** Build one application into `outDir` using its own Vite configuration. */
const buildApp = async (appDir: string, outDir: string): Promise<BuildResult> => {
  const moduleIds = new Set<string>()
  await build({
    configFile: repoPath(appDir, 'vite.config.ts'),
    build: { outDir, emptyOutDir: true },
    logLevel: 'silent',
    plugins: [collectModuleIdsPlugin(moduleIds)],
  })
  return { outDir, moduleIds: [...moduleIds] }
}

/**
 * Build the Medical Parser tooling bundle (the unlisted recognition probe) into
 * a temporary directory using its dedicated tooling configuration.
 */
const buildTooling = async (): Promise<BuildResult> => {
  const outDir = mkdtempSync(join(tmpdir(), 'medical-tooling-'))
  await build({
    configFile: repoPath(MEDICAL_APP, 'vite.tooling.config.ts'),
    build: { outDir, emptyOutDir: true },
    logLevel: 'silent',
  })
  return { outDir, moduleIds: [] }
}

/** Snapshot the file list (path + size) of a directory tree. */
const snapshot = (dir: string): SnapshotEntry[] => {
  const entries: SnapshotEntry[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else {
        entries.push({ path: relative(dir, full), size: statSync(full).size })
      }
    }
  }
  walk(dir)
  return entries.sort((left, right) => left.path.localeCompare(right.path))
}

/** Every emitted JavaScript module file (assets and worker chunks). */
const emittedScripts = (outDir: string): string[] => {
  const found: string[] = []
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else if (/\.m?js$/.test(entry.name)) {
        found.push(full)
      }
    }
  }
  walk(outDir)
  return found
}

/** The `src`/`href` asset URLs referenced by an emitted HTML entry point. */
const assetReferences = (html: string): string[] =>
  [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1] as string)

/** Find an emitted asset file whose name matches `pattern`. */
const findAsset = (outDir: string, pattern: RegExp): string => {
  const name = readdirSync(join(outDir, 'assets')).find((asset) => pattern.test(asset))
  if (!name) {
    throw new Error(`No emitted asset matched ${pattern}`)
  }
  return name
}

const readAsset = (outDir: string, name: string): string =>
  readFileSync(join(outDir, 'assets', name), 'utf8')

let medical: BuildResult
let reader: BuildResult
let medicalTooling: BuildResult

// The separation sentinels prove that building one application never empties or
// rewrites the other application's output directory.
let readerBeforeMedical: SnapshotEntry[] = []
let readerAfterMedical: SnapshotEntry[] = []
let medicalAfterBuild: SnapshotEntry[] = []
let medicalAfterReader: SnapshotEntry[] = []

describe('OCR production build artifacts', () => {
  beforeAll(async () => {
    const medicalOut = mkdtempSync(join(tmpdir(), 'medical-build-'))
    const readerOut = mkdtempSync(join(tmpdir(), 'reader-build-'))

    // A sentinel in the neighbouring output directory must survive the build.
    writeFileSync(join(readerOut, 'reader-sentinel.txt'), 'reader-sentinel')
    writeFileSync(join(medicalOut, 'medical-sentinel.txt'), 'medical-sentinel')

    readerBeforeMedical = snapshot(readerOut)

    medical = await buildApp(MEDICAL_APP, medicalOut)
    readerAfterMedical = snapshot(readerOut)
    medicalAfterBuild = snapshot(medicalOut)

    medicalTooling = await buildTooling()

    reader = await buildApp(READER_APP, readerOut)
    medicalAfterReader = snapshot(medicalOut)
  }, 180_000)

  it('builds both applications without touching the neighbouring output directory', () => {
    // Building the Medical Parser leaves the Reader output directory (and its
    // sentinel) untouched; building the Reader leaves the Medical Parser output
    // untouched. `emptyOutDir` is scoped to the application's own target.
    expect(readerAfterMedical).toEqual(readerBeforeMedical)
    expect(existsSync(join(reader.outDir, 'reader-sentinel.txt'))).toBe(false)
    expect(medicalAfterReader).toEqual(medicalAfterBuild)

    // Positive control: the Medical Parser sentinel really was removed by its
    // own build, so the snapshot comparison is not vacuous.
    expect(medicalAfterBuild.some((entry) => entry.path === 'medical-sentinel.txt')).toBe(false)
  })

  it('emits the main SPA with resolvable assets and no diagnostic page', () => {
    const index = readFileSync(join(medical.outDir, 'index.html'), 'utf8')

    // `base: '/'` keeps every emitted URL absolute and same-origin.
    const references = assetReferences(index)
    expect(references.length).toBeGreaterThan(0)
    for (const reference of references) {
      const file = join(medical.outDir, reference.replace(/^\//, ''))
      expect(existsSync(file), `${reference} must resolve to an emitted file`).toBe(true)
    }

    // The detector probe is a tooling-only entry point, so the public
    // production build must not carry it.
    expect(existsSync(join(medical.outDir, 'scripts', 'ocr-dump', 'detector-probe.html'))).toBe(
      false,
    )
  })

  it('keeps both diagnostic probes out of the public production build', () => {
    // The probes are tooling-only entry points: the public production bundle
    // must never carry them, neither as HTML entry points nor as JS chunks.
    for (const probe of ['recognition-probe', 'detector-probe']) {
      expect(
        existsSync(join(medical.outDir, 'scripts', 'ocr-dump', `${probe}.html`)),
        `${probe}.html must not be published`,
      ).toBe(false)
      expect(
        readdirSync(join(medical.outDir, 'assets')).some((name) => name.includes(probe)),
        `${probe} must not be emitted into the production assets`,
      ).toBe(false)
    }
  })

  it('emits both unlisted diagnostic pages in the tooling build with resolvable assets', () => {
    for (const probe of ['recognition-probe', 'detector-probe']) {
      const html = readFileSync(
        join(medicalTooling.outDir, 'scripts', 'ocr-dump', `${probe}.html`),
        'utf8',
      )

      const references = assetReferences(html)
      expect(references.length).toBeGreaterThan(0)
      for (const reference of references) {
        const file = join(medicalTooling.outDir, reference.replace(/^\//, ''))
        expect(existsSync(file), `${reference} must resolve to an emitted file`).toBe(true)
      }
      expect(html).toContain(`/assets/${probe}-`)
    }
  })

  it('emits the Reader SPA without the detector probe or its diagnostic worker', () => {
    const index = readFileSync(join(reader.outDir, 'index.html'), 'utf8')
    const references = assetReferences(index)
    expect(references.length).toBeGreaterThan(0)
    for (const reference of references) {
      expect(existsSync(join(reader.outDir, reference.replace(/^\//, '')))).toBe(true)
    }

    // The Reader owns only its own SPA: no diagnostic detector probe page and
    // no diagnostic worker entrypoint is emitted.
    expect(existsSync(join(reader.outDir, 'scripts', 'ocr-dump', 'detector-probe.html'))).toBe(
      false,
    )
    expect(
      readdirSync(join(reader.outDir, 'assets')).some((name) => name.includes('detector-probe')),
    ).toBe(false)
  })

  it('keeps the PaddleOCR engine and ONNX Runtime out of every worker bootstrap', () => {
    for (const result of [medical, reader]) {
      const workerChunk = findAsset(result.outDir, /^ocr\.worker-.*\.js$/)
      const code = readAsset(result.outDir, workerChunk)

      // The worker bootstrap is loaded for every OCR run, including the default
      // Tesseract one, so it must not pull in the heavy PaddleOCR engine or its
      // ONNX Runtime Web dependency; those load lazily only when selected.
      expect(code).not.toContain('InferenceSession')
      expect(code).not.toContain('onnxruntime')

      // The PaddleOCR adapter is a separate lazily loaded chunk that the
      // bootstrap references dynamically.
      const paddleChunk = findAsset(result.outDir, /^PaddleOcrEngine-.*\.js$/)
      expect(code).toContain(paddleChunk.replace(/\.js$/, ''))
    }
  })

  it('emits both OCR engine chunks for each application', () => {
    for (const result of [medical, reader]) {
      // Positive controls: the PaddleOCR adapter and the Tesseract engine are
      // both present, so the "not in the bootstrap" assertions are not vacuous.
      const paddleChunk = findAsset(result.outDir, /^PaddleOcrEngine-.*\.js$/)
      expect(readAsset(result.outDir, paddleChunk)).toContain('InferenceSession')
      expect(
        readdirSync(join(result.outDir, 'assets')).some((name) =>
          /^TesseractEngine-.*\.js$/.test(name),
        ),
      ).toBe(true)
    }
  })

  it('emits no reference to a forbidden external CDN in any JavaScript module', () => {
    for (const result of [medical, reader]) {
      for (const file of emittedScripts(result.outDir)) {
        const code = readFileSync(file, 'utf8')
        for (const host of FORBIDDEN_CDN_HOSTS) {
          expect(code, `${relative(result.outDir, file)} must not reference ${host}`).not.toContain(
            `//${host}`,
          )
        }
      }
    }
  })
})

describe('Reader bundle module graph', () => {
  it('bundles its own entry point and the shared core without medical modules', () => {
    const ids = reader.moduleIds
    const has = (fragment: string): boolean => ids.some((id) => id.includes(fragment))

    // Positive controls: the Reader entry and the shared core really are part
    // of the bundle, so the exclusions below are not vacuous.
    expect(has(`${READER_APP}/src/main.tsx`)).toBe(true)
    expect(has('packages/ocr-core/src')).toBe(true)

    // The Reader bundle must not transitively include any medical, extraction,
    // layout or detector-probe module. The Reader owns its own client-side
    // workbook export, so its own Excel module and the neutral `xlsx` library
    // are allowed; the Medical Parser's Excel code stays forbidden. This
    // inspects the build graph's module ids rather than searching the minified
    // output for stray strings.
    for (const forbidden of [
      `${MEDICAL_APP}/src/`,
      '/domain/extraction/',
      `${MEDICAL_APP}/src/infrastructure/excel/`,
      'packages/text-layout/',
      'scripts/ocr-dump/',
      'detector-probe',
    ]) {
      expect(
        ids.filter((id) => id.includes(forbidden)),
        `Reader must not bundle ${forbidden}`,
      ).toEqual([])
    }
  })

  it('bundles the medical-specific modules in the Medical Parser graph', () => {
    // Positive control for the exclusion above: the Medical Parser graph does
    // contain the extraction/Excel modules the Reader must never reach.
    const ids = medical.moduleIds
    expect(ids.some((id) => id.includes('node_modules/xlsx/'))).toBe(true)
    expect(ids.some((id) => id.includes('/domain/extraction/'))).toBe(true)
  })
})
