#!/usr/bin/env node
//
// Verifies that a built OCR bundle contains every runtime asset the
// application references, so an incomplete bundle can never be deployed.
//
// The Tesseract.js assets (worker, WASM core and both language models) are
// always required: the default engine cannot run without them. The PaddleOCR
// assets (two ONNX models, the dictionary and the ONNX Runtime Web WASM
// binaries) are required in strict mode (`--strict` or
// `OCR_ASSETS_REQUIRE_PADDLEOCR`), which is what the Docker build does so the
// alternative engine is never shipped without its assets; otherwise they are
// reported as informational only and their absence is not proof of production
// readiness.
//
// Usage:
//   node scripts/verify-ocr-assets.mjs [--app medical-parser|ocr-reader] [--strict] [directory]
//
// Without `--app` the historical Medical Parser build output is inspected. A
// relative `directory` argument is resolved against the repository root and
// takes precedence over the selected target; a directory that does not exist is
// an error rather than a fallback to the neighbouring application.
//
// Environment:
//   OCR_ASSETS_BUILD_DIR         Directory to inspect. Default: the selected
//                                application's build output.
//   OCR_ASSETS_VERIFY_DIR        Historical alias of the above.
//   OCR_ASSETS_REQUIRE_PADDLEOCR Strict mode: require the PaddleOCR assets
//                                (1/true/yes/on).
//
// Exit codes:
//   0  every required asset is present;
//   1  at least one required asset is missing or empty.
//
// All diagnostics mention file names only. They never contain medical values.

import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

import { parseAppSelector, resolveRepositoryPaths } from './repository-paths.mjs'
import {
  PADDLE_OCR_MODEL_FILES,
  PADDLE_OCR_MODELS_RELATIVE_DIR,
  PADDLE_OCR_RUNTIME_FILES,
  PADDLE_OCR_RUNTIME_RELATIVE_DIR,
  TESSERACT_CORE_RELATIVE_DIR,
  TESSERACT_CORE_SUFFIX,
  TESSERACT_LANGUAGES,
  TESSERACT_WORKER_RELATIVE,
  tesseractTraineddataRelative,
} from './ocr-asset-manifest.mjs'

const { app, rest } = parseAppSelector(process.argv.slice(2))
const strict =
  rest.includes('--strict') ||
  ['1', 'true', 'yes', 'on'].includes(
    (process.env.OCR_ASSETS_REQUIRE_PADDLEOCR ?? '').trim().toLowerCase(),
  )
const positionalDir = rest.filter((argument) => argument !== '--strict')

const paths = resolveRepositoryPaths(process.env, { app })
const projectRoot = paths.repositoryRoot

/**
 * Directory that is inspected; defaults to the Vite build output.
 *
 * A relative CLI argument is resolved against the repository root, not the
 * current working directory, so the script behaves the same wherever it runs.
 */
const targetDir = positionalDir[0] ? resolve(projectRoot, positionalDir[0]) : paths.buildOutputDir

/** Tesseract.js assets the default engine needs at runtime. */
const TESSERACT_FILES = [
  TESSERACT_WORKER_RELATIVE,
  ...TESSERACT_LANGUAGES.map((language) => tesseractTraineddataRelative(language)),
]

/** PaddleOCR assets the alternative engine needs at runtime. */
const PADDLE_OCR_FILES = [
  ...PADDLE_OCR_MODEL_FILES.map((name) => `${PADDLE_OCR_MODELS_RELATIVE_DIR}/${name}`),
  ...PADDLE_OCR_RUNTIME_FILES.map((name) => `${PADDLE_OCR_RUNTIME_RELATIVE_DIR}/${name}`),
]

/**
 * Check whether a path is a non-empty regular file.
 *
 * A missing file, a directory or a zero-byte file is not a usable runtime
 * asset, so the verifier rejects all of them instead of accepting a name that
 * merely exists.
 */
const isNonEmptyFile = (path) => {
  if (!existsSync(path)) {
    return false
  }
  const stats = statSync(path)
  return stats.isFile() && stats.size > 0
}

/** Check whether a directory contains at least one non-empty Tesseract.js WASM core. */
const hasTesseractCore = (directory) => {
  if (!existsSync(directory)) {
    return false
  }
  return readdirSync(directory).some(
    (name) => name.endsWith(TESSERACT_CORE_SUFFIX) && isNonEmptyFile(join(directory, name)),
  )
}

if (!existsSync(targetDir)) {
  process.stderr.write(
    `verify-ocr-assets: the selected directory does not exist: ${relative(projectRoot, targetDir)}\n`,
  )
  process.exit(1)
}

const missing = []
for (const file of TESSERACT_FILES) {
  if (!isNonEmptyFile(join(targetDir, file))) {
    missing.push(file)
  }
}
if (!hasTesseractCore(join(targetDir, TESSERACT_CORE_RELATIVE_DIR))) {
  missing.push(`${TESSERACT_CORE_RELATIVE_DIR}/tesseract-core*${TESSERACT_CORE_SUFFIX}`)
}

const missingPaddleOcr = PADDLE_OCR_FILES.filter((file) => !isNonEmptyFile(join(targetDir, file)))
if (strict) {
  missing.push(...missingPaddleOcr)
} else if (missingPaddleOcr.length > 0) {
  process.stdout.write(
    `verify-ocr-assets: PaddleOCR assets are absent from ${relative(projectRoot, targetDir)}: ` +
      `${missingPaddleOcr.join(', ')} (allowed in non-strict mode; not proof of production readiness).\n`,
  )
}

if (missing.length > 0) {
  process.stderr.write(
    `verify-ocr-assets: required OCR assets are missing from ${relative(projectRoot, targetDir)}:\n`,
  )
  for (const file of missing) {
    process.stderr.write(`  - ${file}\n`)
  }
  process.stderr.write(
    'Run "npm run sync:ocr" (and "npm run convert:paddleocr" for PaddleOCR) before verifying.\n',
  )
  process.exit(1)
}

process.stdout.write(
  `verify-ocr-assets: all required OCR assets are present in ${relative(projectRoot, targetDir)}\n`,
)
