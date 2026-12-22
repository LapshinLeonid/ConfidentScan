/** Default timeout for the browser stage, in milliseconds. */
export declare const DEFAULT_TIMEOUT_MS: number

/** Default timeout for the batch processing stage, in milliseconds. */
export declare const DEFAULT_PROCESSING_TIMEOUT_MS: number

/** Default timeout for the engine initialization wait, in milliseconds. */
export declare const DEFAULT_ENGINE_INIT_TIMEOUT_MS: number

/** `data-testid` of the root element of the batch processing page. */
export declare const PAGE_READY_TEST_ID: string

/** `data-testid` of the hidden `input[type=file]` upload control. */
export declare const UPLOAD_INPUT_TEST_ID: string

/** `data-testid` of an accepted document entry in the upload list. */
export declare const DOCUMENT_TEST_ID: string

/** `data-testid` of a rejected file entry in the upload list. */
export declare const REJECTED_TEST_ID: string

/** Attribute that carries the file name of an upload list entry. */
export declare const FILE_NAME_ATTRIBUTE: string

/** Attribute that carries the rejection code of a rejected upload entry. */
export declare const ERROR_CODE_ATTRIBUTE: string

/** `data-testid` of the control that starts the recognition run. */
export declare const START_PROCESSING_TEST_ID: string

/** `data-testid` of the control that downloads the produced workbook. */
export declare const DOWNLOAD_TEST_ID: string

/** `data-testid` of the overall batch progress bar. */
export declare const PROCESSING_PROGRESS_TEST_ID: string

/** Attribute that carries the phase of the batch run. */
export declare const PROCESSING_PHASE_ATTRIBUTE: string

/** Attribute that carries the number of documents processed so far. */
export declare const PROCESSING_COMPLETED_ATTRIBUTE: string

/** Attribute that carries the total number of documents in the batch. */
export declare const PROCESSING_TOTAL_ATTRIBUTE: string

/** Attribute that carries the number of successfully processed documents. */
export declare const PROCESSING_SUCCEEDED_ATTRIBUTE: string

/** Attribute that carries the number of documents that failed processing. */
export declare const PROCESSING_FAILED_ATTRIBUTE: string

/**
 * Rejection codes that describe a violation of the documented upload policy
 * rather than a processing failure.
 */
export declare const CONFIGURATION_REJECTION_CODES: readonly string[]

/** One entry of the ordered upload plan. */
export interface UploadPlanEntry {
  /** File name as written in the reference workbook. */
  readonly file: string

  /** Absolute path of the image on disk. */
  readonly path: string
}

/** Minimal dataset shape required to build the upload plan. */
export interface UploadPlanSource {
  /** Reference rows, in workbook order. */
  readonly rows: readonly { readonly file: string }[]

  /** Absolute path of the images directory. */
  readonly imagesDir: string
}

/** Result of a successful upload stage. */
export interface UploadStageResult {
  /** Uploaded file names in their verified order. */
  readonly uploadedFiles: string[]

  /** Number of documents processed, successfully or not. */
  readonly processedCount: number

  /** Number of documents processed successfully. */
  readonly succeededCount: number

  /** Number of documents that failed processing. */
  readonly failedCount: number
}

/** Error raised when the browser stage cannot complete. */
export declare class UploadStageError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/** Minimal browser request shape used for the local-resource check. */
export interface UploadRequestLike {
  /** URL of the request. */
  url(): string
}

/** Minimal browser response shape used by the navigation check. */
export interface UploadResponseLike {
  /** HTTP status code of the response. */
  status(): number
}

/** Minimal DOM node shape used to read file names back from the page. */
export interface UploadNodeLike {
  /** Read an attribute of the node. */
  getAttribute(name: string): string | null
}

/** Minimal browser download shape used to store the produced workbook. */
export interface UploadDownloadLike {
  /** Save the download to a filesystem path. */
  saveAs(path: string): Promise<void>
}

/** Minimal Playwright page shape used by the upload stage. */
export interface UploadPageLike {
  /** Subscribe to browser events. */
  on(event: 'request', handler: (request: UploadRequestLike) => void): void

  /** Open a URL. */
  goto(
    url: string,
    options: { waitUntil: 'domcontentloaded'; timeout: number },
  ): Promise<UploadResponseLike | null>

  /** Wait for a selector to reach the requested state. */
  waitForSelector(
    selector: string,
    options: { state: 'attached'; timeout: number },
  ): Promise<unknown>

  /** Set the files of a file input. */
  setInputFiles(selector: string, files: readonly string[]): Promise<void>

  /** Activate a control by its selector. */
  click(selector: string): Promise<void>

  /** Wait for a page event such as a download. */
  waitForEvent(event: 'download', options: { timeout: number }): Promise<UploadDownloadLike>

  /** Wait until a predicate evaluated in the page returns `true`. */
  waitForFunction(
    pageFunction: (arg: unknown) => boolean,
    arg: unknown,
    options: { timeout: number },
  ): Promise<unknown>

  /** Evaluate a function against every node matching a selector. */
  $$eval(
    selector: string,
    pageFunction: (nodes: readonly UploadNodeLike[], arg: unknown) => unknown,
    arg: unknown,
  ): Promise<unknown>

  /** Evaluate a function in the page and return its result. */
  evaluate<TArg, TResult>(
    pageFunction: (arg: TArg) => TResult | Promise<TResult>,
    arg: TArg,
  ): Promise<TResult>
}

/** Minimal Playwright browser context shape. */
export interface UploadBrowserContextLike {
  /** Subscribe to browser context events, including worker requests. */
  on(event: 'request', handler: (request: UploadRequestLike) => void): void

  /** Open a new page. */
  newPage(): Promise<UploadPageLike>
}

/** Minimal Playwright browser shape. */
export interface UploadBrowserLike {
  /** Create a fresh browser context. */
  newContext(): Promise<UploadBrowserContextLike>

  /** Close the browser. */
  close(): Promise<void>
}

/** Minimal Playwright Chromium launcher shape. */
export interface ChromiumLauncherLike {
  /** Launch a browser. */
  launch(options: { headless: boolean }): Promise<UploadBrowserLike>
}

/** Options of {@link runUploadStage}. */
export interface RunUploadStageOptions {
  /** Base URL of the deployed application. */
  readonly appUrl: string

  /** Ordered upload plan. */
  readonly plan: readonly UploadPlanEntry[]

  /** Timeout in milliseconds. */
  readonly timeoutMs?: number

  /** Timeout of the recognition run, in milliseconds. */
  readonly processingTimeoutMs?: number

  /** Timeout of the engine initialization wait, in milliseconds. */
  readonly engineInitTimeoutMs?: number

  /** Absolute path the produced workbook is saved to. */
  readonly downloadPath?: string

  /** Chromium launcher; defaults to `playwright-core`. */
  readonly chromium?: ChromiumLauncherLike
}

/**
 * Map an upload-stage failure onto the exit code of the scenario.
 *
 * Args:
 *   error: Failure raised by {@link runUploadStage}.
 *
 * Returns:
 *   The exit code the runner should terminate with.
 */
export declare function exitCodeForUploadError(error: UploadStageError): number

/**
 * Build the ordered upload plan from a validated dataset.
 *
 * Args:
 *   dataset: Dataset returned by `validateDataset`.
 *
 * Returns:
 *   One entry per reference row, in workbook order.
 */
export declare function buildUploadPlan(dataset: UploadPlanSource): UploadPlanEntry[]

/**
 * Check that the interface kept the planned upload order.
 *
 * Args:
 *   expectedFiles: File names in the order they were handed to the input.
 *   observedFiles: File names in the order the interface displays them.
 *
 * Raises:
 *   UploadStageError: When the counts differ or a position does not match.
 */
export declare function verifyUploadOrder(
  expectedFiles: readonly string[],
  observedFiles: readonly string[],
): void

/**
 * Check whether a request targets the application itself.
 *
 * Args:
 *   requestUrl: URL of the request as reported by the browser.
 *   appUrl: Base URL of the deployed application.
 *
 * Returns:
 *   `true` when the request is served locally.
 */
export declare function isLocalRequest(requestUrl: string, appUrl: string): boolean

/**
 * Run the whole upload and processing stage against the deployed application.
 *
 * Args:
 *   options: Stage configuration.
 *
 * Returns:
 *   The uploaded file names in their verified order together with the outcome
 *   of the processing run.
 *
 * Raises:
 *   UploadStageError: On any failure of the stage.
 */
export declare function runUploadStage(options: RunUploadStageOptions): Promise<UploadStageResult>
