export declare const MEDICAL_PROFILE: string
export declare const READER_PROFILE: string
export declare const PADDLEOCR_ENGINE_ID: string
export declare const MEDICAL_ROOT_TEST_ID: string
export declare const READER_ROOT_TEST_ID: string
export declare const APP_VERSION_ATTRIBUTE: string
export declare const APP_COMMIT_ATTRIBUTE: string
export declare const DEFAULT_PAGE_TIMEOUT_MS: number
export declare const DEFAULT_ENGINE_TIMEOUT_MS: number
export declare const DEFAULT_PROCESSING_TIMEOUT_MS: number
export declare const DEFAULT_DOWNLOAD_TIMEOUT_MS: number
export declare const DEFAULT_TOTAL_TIMEOUT_MS: number

export declare class SmokeError extends Error {
  readonly code: string
  constructor(code: string, message: string)
}

export interface SmokeConfig {
  readonly profile: string
  readonly appUrl: string
  readonly imageTag: string
}

export interface ExpectedIdentity {
  readonly commit: string | null
  readonly version: string | null
}

export interface RunFunctionalSmokeOptions {
  readonly profile: string
  readonly appUrl: string
  readonly imageTag: string
  readonly chromium?: unknown
  readonly fixturePath?: string
  readonly pageTimeoutMs?: number
  readonly engineTimeoutMs?: number
  readonly processingTimeoutMs?: number
  readonly downloadTimeoutMs?: number
  readonly totalTimeoutMs?: number
  readonly log?: (message: string) => void
}

export declare function resolveSmokeConfig(env?: Record<string, string | undefined>): SmokeConfig
export declare function resolveImageTag(env: Record<string, string | undefined>): string
export declare function expectedIdentity(tag: string): ExpectedIdentity
export declare function verifyBuildIdentity(options: {
  readonly tag: string
  readonly version: string | null
  readonly commit: string | null
}): void
export declare function normalizeSmokeText(value: unknown): string
export declare function verifyWorkbookStructure(grid: unknown): void
export declare function runFunctionalSmoke(options: RunFunctionalSmokeOptions): Promise<void>
export declare function main(env?: Record<string, string | undefined>): Promise<number>
