/** Absolute path of the repository root, derived from the shared path module. */
export declare const repositoryRoot: string

/** Absolute directory of the repository-level Node.js scripts. */
export declare const repositoryScriptsDir: string

/** Absolute Vite paths of one named application target. */
export interface ViteAppPaths {
  /** Named application target the paths belong to. */
  app: string
  /** Absolute Vite root; the workspace package directory. */
  applicationPackageDir: string
  /** Absolute Vite root; identical to {@link ViteAppPaths.applicationPackageDir}. */
  applicationRoot: string
  /** Absolute directory of the application sources. */
  sourceDir: string
  /** Absolute directory copied verbatim into the build output. */
  publicDir: string
  /** Absolute build output directory. */
  buildOutputDir: string
  /** Absolute path of the main SPA HTML entry point. */
  indexHtml: string
}

/**
 * Resolve the absolute Vite paths of one application target.
 *
 * Args:
 *   app: Named application target, for example `medical-parser`. Defaults to the
 *     shared default application.
 */
export declare function resolveViteAppPaths(app?: string): ViteAppPaths

/** Absolute path of the `apps/medical-parser` workspace package. */
export declare const applicationPackageDir: string

/** Absolute path of the Medical Parser (Vite) root; the workspace package. */
export declare const applicationRoot: string

/** Absolute directory of the Medical Parser sources. */
export declare const sourceDir: string

/** Absolute directory copied verbatim into the Medical Parser build output. */
export declare const publicDir: string

/** Absolute Medical Parser build output directory. */
export declare const buildOutputDir: string

/** Absolute path of the Medical Parser SPA HTML entry point. */
export declare const indexHtml: string

/** Absolute path of the Medical Parser diagnostic detector-probe HTML entry point. */
export declare const detectorProbeHtml: string

/** Absolute path of the Medical Parser diagnostic recognition-probe HTML entry point. */
export declare const recognitionProbeHtml: string

/** Absolute output directory of the Medical Parser OCR tooling build. */
export declare const toolingBuildOutputDir: string
