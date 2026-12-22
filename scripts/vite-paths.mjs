// Resolves the file layout the Vite builds operate on.
//
// The canonical source, public and build output directories are owned by
// `scripts/repository-paths.mjs` (`APP_TARGETS`), so the Vite layer never
// defines a second, independent set of paths. `resolveViteAppPaths(app)` turns
// one named application target into the absolute Vite root, sources, public
// directory, HTML entry point and build output directory for that application.
//
// The Medical Parser paths are additionally re-exported as named constants
// because the existing root Vite configuration and the infrastructure tests
// read them by name. Those legacy exports are derived from the same target
// definition, so they can never drift away from the shared contract.

import { dirname, join } from 'node:path'

import { DEFAULT_APP, repositoryRoot, resolveAppTarget } from './repository-paths.mjs'

/** Absolute path of the repository root, derived from the shared path module. */
export { repositoryRoot }

/**
 * Absolute directory of the repository-level Node.js scripts.
 *
 * These stay at the repository root while the applications move, so their
 * location is tracked separately from every application root.
 */
export const repositoryScriptsDir = join(repositoryRoot, 'scripts')

/**
 * Resolve the absolute Vite paths of one application target.
 *
 * Args:
 *   app: Named application target, for example `medical-parser`. Defaults to the
 *     shared {@link DEFAULT_APP}.
 *
 * Returns:
 *   An object with the absolute `applicationPackageDir` (the Vite root), the
 *   `sourceDir`, `publicDir`, `buildOutputDir` and `indexHtml` of that
 *   application. Every value is derived from the single `APP_TARGETS` contract
 *   in `scripts/repository-paths.mjs`.
 *
 * Raises:
 *   Error: When the target is not one of the shared application targets.
 */
export const resolveViteAppPaths = (app = DEFAULT_APP) => {
  const target = resolveAppTarget(app)
  // `target.sourceDir` is `<package>/src`, so its parent is the Vite root.
  const applicationPackageDir = join(repositoryRoot, dirname(target.sourceDir))

  return {
    app,
    applicationPackageDir,
    applicationRoot: applicationPackageDir,
    sourceDir: join(repositoryRoot, target.sourceDir),
    publicDir: join(repositoryRoot, target.publicDir),
    buildOutputDir: join(repositoryRoot, target.buildOutputDir),
    indexHtml: join(applicationPackageDir, 'index.html'),
  }
}

const medicalPaths = resolveViteAppPaths('medical-parser')

/**
 * Absolute path of the `apps/medical-parser` workspace package.
 *
 * The workspace owns its `index.html`, its Vite configuration, its `public/`
 * directory and the browser entry points of the detector probe.
 */
export const applicationPackageDir = medicalPaths.applicationPackageDir

/**
 * Absolute path of the Medical Parser (Vite) root.
 *
 * It coincides with {@link applicationPackageDir}: the application is a
 * self-contained Vite workspace.
 */
export const applicationRoot = medicalPaths.applicationRoot

/** Absolute directory of the Medical Parser sources. */
export const sourceDir = medicalPaths.sourceDir

/** Absolute directory copied verbatim into the Medical Parser build output. */
export const publicDir = medicalPaths.publicDir

/**
 * Absolute Medical Parser build output directory.
 *
 * It stays at the repository root, outside the application workspace, so the
 * production image keeps copying the root `dist/` directory.
 */
export const buildOutputDir = medicalPaths.buildOutputDir

/** Absolute path of the Medical Parser SPA HTML entry point. */
export const indexHtml = medicalPaths.indexHtml

/** Absolute path of the Medical Parser diagnostic detector-probe HTML entry point. */
export const detectorProbeHtml = join(applicationRoot, 'scripts', 'ocr-dump', 'detector-probe.html')

/** Absolute path of the Medical Parser diagnostic recognition-probe HTML entry point. */
export const recognitionProbeHtml = join(
  applicationRoot,
  'scripts',
  'ocr-dump',
  'recognition-probe.html',
)

/**
 * Absolute output directory of the Medical Parser OCR tooling build.
 *
 * The tooling build emits the unlisted recognition-probe and detector-probe
 * pages together with their dependencies, so the diagnostic entry points are
 * never part of the public production bundle (the root `dist/`). They are
 * served on a loopback port by the diagnostic scenarios instead.
 */
export const toolingBuildOutputDir = join(repositoryRoot, 'dist-ocr-tooling')
