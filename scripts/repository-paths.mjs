// Resolves the repository layout used by the root-level OCR build scripts.
//
// The layout is derived from this module's own location rather than from the
// current working directory, so a script resolves the same paths no matter
// where it is invoked from. Each application workspace owns its sources and its
// generated `public/` directory, while `models/`, `node_modules/` and the
// Medical Parser build output stay at the repository root. The two applications
// are named targets so a shared script can address exactly one of them through
// an explicit `--app` selector instead of silently resolving the other.
//
// Every directory has exactly one explicit default per target. There is
// deliberately no fallback to an alternative directory when the default is
// absent: a missing required resource must fail loudly instead of being
// silently read from a different location (for example the neighbouring
// application).

import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Absolute path of the repository root, derived from this module's location. */
export const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Named application targets a shared script can address.
 *
 * Every target has exactly one fixed source, public and build output directory
 * relative to the repository root. The shared directories (`models/`,
 * `node_modules/`) are intentionally not part of a target: they are resolved
 * once for the repository and shared by both applications, so the prepared
 * `models/paddleocr/` assets are copied from a single location.
 */
export const APP_TARGETS = Object.freeze({
  'medical-parser': Object.freeze({
    sourceDir: 'apps/medical-parser/src',
    publicDir: 'apps/medical-parser/public',
    buildOutputDir: 'dist',
  }),
  'ocr-reader': Object.freeze({
    sourceDir: 'apps/ocr-reader/src',
    publicDir: 'apps/ocr-reader/public',
    buildOutputDir: 'apps/ocr-reader/dist',
  }),
})

/**
 * Application target used when no explicit selector is given.
 *
 * It keeps the historical Medical Parser defaults for every existing caller
 * that does not pass `--app`.
 */
export const DEFAULT_APP = 'medical-parser'

/** Command-line flag that selects an application target. */
export const APP_SELECTOR_FLAG = '--app'

/**
 * Validate an application target name and return its fixed directory layout.
 *
 * Args:
 *   app: Target name, for example `medical-parser`.
 *
 * Returns:
 *   The frozen target definition.
 *
 * Raises:
 *   Error: When the target is not one of {@link APP_TARGETS}. An unsupported
 *     target is an error rather than a fallback to the default application.
 */
export const resolveAppTarget = (app) => {
  const target = APP_TARGETS[app]
  if (!target) {
    const supported = Object.keys(APP_TARGETS).join(', ')
    throw new Error(`Unknown application target "${app}". Expected one of: ${supported}.`)
  }
  return target
}

/**
 * Extract an explicit `--app <target>` selector from an argument list.
 *
 * The selector is recognized both as `--app value` and as `--app=value`. Every
 * other argument is returned unchanged in {@link ParsedAppSelector.rest} so a
 * script can keep handling its positional arguments.
 *
 * Args:
 *   argv: Argument list, typically `process.argv.slice(2)`.
 *
 * Returns:
 *   An object with the validated `app` (or `undefined` when no selector was
 *   given) and the remaining positional arguments.
 *
 * Raises:
 *   Error: When the flag has no value, when it is repeated with a conflicting
 *     value, or when the selected target is unsupported. A contradictory
 *     selector is an error instead of silently picking one of the values.
 */
export const parseAppSelector = (argv) => {
  const rest = []
  let app

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument !== APP_SELECTOR_FLAG && !argument.startsWith(`${APP_SELECTOR_FLAG}=`)) {
      rest.push(argument)
      continue
    }

    let value
    if (argument === APP_SELECTOR_FLAG) {
      index += 1
      value = argv[index]
    } else {
      value = argument.slice(APP_SELECTOR_FLAG.length + 1)
    }
    if (!value) {
      throw new Error(`${APP_SELECTOR_FLAG} requires an application target value.`)
    }
    if (app !== undefined && app !== value) {
      throw new Error(
        `Conflicting ${APP_SELECTOR_FLAG} values: "${app}" and "${value}". ` +
          'Pass a single application target.',
      )
    }
    app = value
    resolveAppTarget(app)
  }

  return { app, rest }
}

/**
 * Environment variables that override the canonical directories.
 *
 * A relative value is resolved against the repository root (or against the
 * overridden repository root), never against the current working directory.
 * `OCR_ASSETS_VERIFY_DIR` is the historical alias of the build output
 * directory; `OCR_ASSETS_BUILD_DIR` takes precedence when both are set.
 */
export const PATH_ENV = Object.freeze({
  repositoryRoot: 'OCR_ASSETS_REPOSITORY_ROOT',
  sourceDir: 'OCR_ASSETS_SOURCE_DIR',
  publicDir: 'OCR_ASSETS_PUBLIC_DIR',
  modelsDir: 'OCR_ASSETS_MODELS_DIR',
  nodeModulesDir: 'OCR_ASSETS_NODE_MODULES_DIR',
  buildOutputDir: 'OCR_ASSETS_BUILD_DIR',
  buildOutputDirLegacy: 'OCR_ASSETS_VERIFY_DIR',
  paddleOcrDir: 'OCR_ASSETS_PADDLEOCR_DIR',
})

/** Read a non-empty override from `env`, or `undefined` when unset/blank. */
const readOverride = (env, name) => {
  const value = env[name]
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Resolve `value` against `base`; an absolute `value` is returned unchanged. */
const resolveAgainst = (base, value) => (isAbsolute(value) ? value : resolve(base, value))

/**
 * Resolve the repository layout the root scripts operate on.
 *
 * Args:
 *   env: Environment source; defaults to `process.env`.
 *   options: Optional settings.
 *     - `app`: Explicit application target; defaults to {@link DEFAULT_APP}.
 *
 * Returns:
 *   An object with the resolved `app` and the absolute `repositoryRoot`,
 *   `sourceDir`, `publicDir`, `modelsDir`, `nodeModulesDir`, `buildOutputDir`
 *   and `paddleOcrDir`. The target determines the default source, public and
 *   build output directories; an explicit directory override always wins over
 *   the target default. The `paddleOcrDir` default follows `modelsDir`, so
 *   overriding the models directory moves the prepared PaddleOCR assets with
 *   it.
 *
 * Raises:
 *   Error: When `options.app` is not a supported target.
 */
export const resolveRepositoryPaths = (env = process.env, options = {}) => {
  const app = options.app ?? DEFAULT_APP
  const target = resolveAppTarget(app)

  const rootOverride = readOverride(env, PATH_ENV.repositoryRoot)
  const root = rootOverride ? resolveAgainst(repositoryRoot, rootOverride) : repositoryRoot

  const directory = (name, fallback) => {
    const value = readOverride(env, name)
    return value ? resolveAgainst(root, value) : join(root, fallback)
  }

  const modelsDir = directory(PATH_ENV.modelsDir, 'models')
  const buildOverride =
    readOverride(env, PATH_ENV.buildOutputDir) ?? readOverride(env, PATH_ENV.buildOutputDirLegacy)
  const paddleOverride = readOverride(env, PATH_ENV.paddleOcrDir)

  return {
    app,
    repositoryRoot: root,
    sourceDir: directory(PATH_ENV.sourceDir, target.sourceDir),
    publicDir: directory(PATH_ENV.publicDir, target.publicDir),
    modelsDir,
    nodeModulesDir: directory(PATH_ENV.nodeModulesDir, 'node_modules'),
    buildOutputDir: buildOverride
      ? resolveAgainst(root, buildOverride)
      : join(root, target.buildOutputDir),
    paddleOcrDir: paddleOverride
      ? resolveAgainst(root, paddleOverride)
      : join(modelsDir, 'paddleocr'),
  }
}
