// Copies the Tesseract.js and PaddleOCR runtime assets into the selected
// application's local static directory so that the application never loads the
// worker, the WASM core, the language models or the ONNX runtime from an
// external CDN at runtime.
//
// The application is selected explicitly with `--app medical-parser|ocr-reader`
// (or omitted to keep the historical Medical Parser default). The source,
// public and build output directories come from `scripts/repository-paths.mjs`,
// so a sync of one application never touches the neighbouring one, and the
// shared `models/` and `node_modules/` directories are read from a single
// location (the prepared `models/paddleocr/` assets are never re-downloaded).
//
// The assets are taken from the pinned npm packages (`tesseract.js`,
// `tesseract.js-core` and `@tesseract.js-data/*`), so a normal `npm ci`
// followed by `npm run build` produces a fully self-contained bundle. Running
// this script twice is a no-op: files that are already up to date are skipped.
//
// Layout produced inside the selected application's `public/` directory:
//   tessdata/<lang>.traineddata.gz          — language models (rus, eng)
//   tesseract/worker.min.js                 — OCR Web Worker script
//   tesseract/core/tesseract-core*.wasm.js  — WASM core (one file per feature set)
//
// The PaddleOCR ONNX prototype assets are optional: when the conversion output
// is present (see `docs/paddleocr-onnx.md`) they are copied into the
// application's `public/` directory as well, otherwise the sync reports them as
// skipped and the build keeps working without them. Layout:
//   paddleocr/<det|rec model>.onnx          — PaddleOCR ONNX models
//   paddleocr/ppocrv5_eslav_dict.txt        — recognition dictionary
//   paddleocr/runtime/ort-wasm-*.{mjs,wasm} — ONNX Runtime Web WASM binaries

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'

import { parseAppSelector, resolveRepositoryPaths } from './repository-paths.mjs'
import {
  PADDLE_OCR_MODEL_FILES,
  PADDLE_OCR_MODELS_RELATIVE_DIR,
  PADDLE_OCR_RUNTIME_FILES,
  PADDLE_OCR_RUNTIME_RELATIVE_DIR,
  TESSERACT_CORE_RELATIVE_DIR,
  TESSERACT_LANGUAGES,
  TESSERACT_TRAINEDDATA_VARIANT,
  TESSERACT_WORKER_RELATIVE,
  tesseractTraineddataRelative,
} from './ocr-asset-manifest.mjs'

// The repository layout is resolved by `repository-paths.mjs`, which derives
// the defaults from the repository root rather than the current working
// directory. The application is selected explicitly; tests override the
// individual directories through the same environment variables.
const { app, rest } = parseAppSelector(process.argv.slice(2))
const paths = resolveRepositoryPaths(process.env, { app })
const projectRoot = paths.repositoryRoot
const nodeModules = paths.nodeModulesDir
const publicDir = paths.publicDir

// The runtime file names, the language list and the model set live in the
// shared `ocr-asset-manifest.mjs`, which `verify-ocr-assets.mjs` consumes as
// well so the two scripts can never drift apart.

const workerSource = join(nodeModules, 'tesseract.js', 'dist', 'worker.min.js')
const workerDestination = join(publicDir, TESSERACT_WORKER_RELATIVE)

const coreSourceDir = join(nodeModules, 'tesseract.js-core')
const coreDestinationDir = join(publicDir, TESSERACT_CORE_RELATIVE_DIR)

// Prepared PaddleOCR assets; overridable for tests. When the directory is
// absent the PaddleOCR assets are skipped.
const paddleSourceDir = paths.paddleOcrDir
const paddleModelDestinationDir = join(publicDir, PADDLE_OCR_MODELS_RELATIVE_DIR)
const paddleRuntimeDestinationDir = join(publicDir, PADDLE_OCR_RUNTIME_RELATIVE_DIR)
const onnxRuntimeDistDir = join(nodeModules, 'onnxruntime-web', 'dist')

// Strict mode makes every required asset mandatory and non-empty: a missing or
// empty source file, an incomplete PaddleOCR model set or a missing ONNX
// Runtime file fails the command instead of silently shipping an incomplete
// bundle. It is enabled by `--strict` or by the production flag
// `OCR_ASSETS_REQUIRE_PADDLEOCR` (which the Docker build sets), and is never
// satisfied by a stale file already present in the target `public/` directory.
const strict =
  rest.includes('--strict') ||
  ['1', 'true', 'yes', 'on'].includes(
    (process.env.OCR_ASSETS_REQUIRE_PADDLEOCR ?? '').trim().toLowerCase(),
  )

// The published worker script still contains jsDelivr URLs as *default*
// fallbacks. We always pass explicit `workerPath`/`langPath`/`corePath` to
// Tesseract.js, so those defaults are dead code, but they would still show up
// in a CDN audit of the production bundle. Rewrite them to same-origin paths
// so that the built application provably contains no external CDN references.
const CDN_REWRITES = [
  ['https://cdn.jsdelivr.net/npm/tesseract.js-core@v', '/tesseract/core/'],
  ['https://cdn.jsdelivr.net/npm/@tesseract.js-data/', '/tessdata/'],
]

const traineddataSources = TESSERACT_LANGUAGES.map((language) => ({
  language,
  source: join(
    nodeModules,
    `@tesseract.js-data/${language}`,
    TESSERACT_TRAINEDDATA_VARIANT,
    `${language}.traineddata.gz`,
  ),
  destination: join(publicDir, tesseractTraineddataRelative(language)),
}))

/**
 * Throw a descriptive error instead of silently producing an incomplete bundle.
 *
 * In strict mode an empty source file is rejected as well: a zero-byte model,
 * dictionary or runtime file would otherwise be copied and the bundle would
 * look complete while the engine could never initialize.
 */
const requireFile = (path, hint = 'Run "npm ci" so the pinned packages are installed.') => {
  if (!existsSync(path)) {
    throw new Error(`OCR asset is missing: ${path}. ${hint}`)
  }
  if (strict && statSync(path).size === 0) {
    throw new Error(`OCR asset is empty: ${path}. ${hint}`)
  }
}

/**
 * Copy `source` to `destination`, skipping the copy when the content is
 * already identical.
 *
 * The comparison is byte-for-byte (not size-based) so that a pinned package
 * shipping changed content of the same length can never be silently ignored.
 */
const copyIfChanged = (source, destination, hint) => {
  requireFile(source, hint)
  mkdirSync(dirname(destination), { recursive: true })

  if (existsSync(destination) && readFileSync(destination).equals(readFileSync(source))) {
    return false
  }

  copyFileSync(source, destination)
  return true
}

/** The WASM core ships one self-contained `*.wasm.js` file per CPU feature set. */
const coreFiles = () =>
  readdirSync(coreSourceDir)
    .filter((name) => name.endsWith('.wasm.js'))
    .sort()

/**
 * Runtime files the bundled ONNX Runtime browser build requests.
 *
 * The default `onnxruntime-web` browser entry resolves to a bundle whose
 * JavaScript names the `ort-wasm-simd-threaded*` runtime files it loads (the
 * JSEP build uses the `.jsep` variants). Reading those names lets the sync
 * prove that the copied runtime set matches the bundled build instead of
 * silently drifting.
 *
 * Returns:
 *   The referenced runtime file names, or an empty set when the bundle is not
 *   installed.
 */
const onnxRuntimeFilesRequestedByBundle = () => {
  const requested = new Set()
  for (const bundle of ['ort.bundle.min.mjs', 'ort.all.bundle.min.mjs']) {
    const path = join(onnxRuntimeDistDir, bundle)
    if (!existsSync(path)) {
      continue
    }
    for (const match of readFileSync(path, 'utf8').matchAll(
      /ort-wasm-simd-threaded[a-zA-Z0-9._-]*\.(?:wasm|mjs)/g,
    )) {
      requested.add(match[0])
    }
  }
  return requested
}

/**
 * Copy the worker script and rewrite its default CDN fallbacks to local paths.
 *
 * Returns `true` when the destination file was (re)written.
 */
const syncWorker = () => {
  requireFile(workerSource)
  const source = readFileSync(workerSource, 'utf8')
  const expected = CDN_REWRITES.reduce(
    (content, [from, to]) => content.split(from).join(to),
    source,
  )

  if (expected.includes('cdn.jsdelivr.net')) {
    throw new Error(
      'The Tesseract.js worker still references an external CDN after rewriting. ' +
        'Check the default URLs in the pinned tesseract.js version.',
    )
  }

  mkdirSync(dirname(workerDestination), { recursive: true })
  if (existsSync(workerDestination) && readFileSync(workerDestination, 'utf8') === expected) {
    return false
  }

  writeFileSync(workerDestination, expected)
  return true
}

const main = () => {
  const copied = []
  const skipped = []

  const record = (source, destination, hint) => {
    const target = relative(projectRoot, destination)
    if (copyIfChanged(source, destination, hint)) {
      copied.push(target)
    } else {
      skipped.push(target)
    }
  }

  const syncPaddleOcr = () => {
    // A model file that exists but is empty is as unusable as a missing one, so
    // strict mode treats both as an incomplete model set.
    const missingModels = PADDLE_OCR_MODEL_FILES.filter((name) => {
      const path = join(paddleSourceDir, name)
      if (!existsSync(path)) {
        return true
      }
      return strict && statSync(path).size === 0
    })

    if (missingModels.length > 0) {
      const missing = missingModels.join(', ')
      if (strict) {
        throw new Error(
          `PaddleOCR assets are required (--strict / OCR_ASSETS_REQUIRE_PADDLEOCR) but missing ` +
            `or empty in ` +
            `${relative(projectRoot, paddleSourceDir)}: ${missing}. ` +
            'Generate them with "npm run convert:paddleocr" (see docs/paddleocr-onnx.md).',
        )
      }
      console.log(
        `PaddleOCR assets not found in ${relative(projectRoot, paddleSourceDir)}; skipping. ` +
          `Missing: ${missing}. ` +
          'Generate them with "npm run convert:paddleocr" (see docs/paddleocr-onnx.md).',
      )
      return
    }

    const modelHint =
      'Run "npm run convert:paddleocr" (see docs/paddleocr-onnx.md) to generate the PaddleOCR models.'
    for (const name of PADDLE_OCR_MODEL_FILES) {
      record(join(paddleSourceDir, name), join(paddleModelDestinationDir, name), modelHint)
    }

    const runtimeHint = 'Run "npm ci" so the pinned onnxruntime-web package is installed.'
    for (const name of PADDLE_OCR_RUNTIME_FILES) {
      record(join(onnxRuntimeDistDir, name), join(paddleRuntimeDestinationDir, name), runtimeHint)
    }

    // Guard against the class of bug where the bundled ONNX Runtime build asks
    // for a runtime file we do not copy (for example the JSEP variants): the
    // engine would then fetch a missing file and never initialize. The browser
    // bundle the application resolves names the runtime files it loads, so the
    // copied set must cover every name it references.
    const requested = onnxRuntimeFilesRequestedByBundle()
    const uncovered = [...requested].filter((name) => !PADDLE_OCR_RUNTIME_FILES.includes(name))
    if (uncovered.length > 0) {
      throw new Error(
        `The installed onnxruntime-web bundle requests runtime files that are not copied: ` +
          `${uncovered.join(', ')}. Update PADDLE_OCR_RUNTIME_FILES in ` +
          'scripts/ocr-asset-manifest.mjs and ONNXRUNTIME_WEB_WASM_FILES in ' +
          'packages/ocr-core/src/paddleOcrAssets.ts.',
      )
    }
  }

  const workerTarget = relative(projectRoot, workerDestination)
  if (syncWorker()) {
    copied.push(workerTarget)
  } else {
    skipped.push(workerTarget)
  }

  const coreNames = coreFiles()
  if (coreNames.length === 0) {
    throw new Error(
      `No WASM core files found in ${coreSourceDir}. Run "npm ci" to install tesseract.js-core.`,
    )
  }
  for (const name of coreNames) {
    record(join(coreSourceDir, name), join(coreDestinationDir, name))
  }

  for (const { source, destination } of traineddataSources) {
    record(source, destination)
  }

  syncPaddleOcr()

  console.log(`OCR assets synced: ${copied.length} written, ${skipped.length} up to date.`)
  for (const path of copied) {
    console.log(`  + ${path}`)
  }
}

main()
