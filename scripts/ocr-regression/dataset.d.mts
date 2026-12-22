/** File name of the reference workbook inside the test set directory. */
export declare const EXPECTED_WORKBOOK_NAME: string

/** Name of the directory that holds the source images. */
export declare const IMAGES_DIRECTORY_NAME: string

/** Header of the column that links a reference row to an image. */
export declare const FILE_COLUMN: string

/** Reference columns, in the exact order required by the format. */
export declare const EXPECTED_COLUMNS: readonly string[]

/** Image file extensions accepted by the upload flow. */
export declare const SUPPORTED_IMAGE_EXTENSIONS: readonly string[]

/** Value of a single reference cell. */
export type ReferenceCellValue = string | number | null

/** A single reference row of the workbook. */
export interface ReferenceRow {
  /** One-based Excel row number. */
  readonly rowNumber: number

  /** Value of the `Файл` column, as written in the workbook. */
  readonly file: string

  /** Cell values keyed by the reference column names. */
  readonly values: Record<string, ReferenceCellValue>
}

/** A fully validated test set. */
export interface ValidatedDataset {
  /** Test set directory. */
  readonly dataDir: string

  /** Absolute path of the reference workbook. */
  readonly workbookPath: string

  /** Absolute path of the images directory. */
  readonly imagesDir: string

  /** Reference rows, in worksheet order. */
  readonly rows: ReferenceRow[]

  /** Image file names, sorted. */
  readonly images: string[]
}

/** Error raised when the input set does not match the reference format. */
export declare class DatasetValidationError extends Error {
  /** Stable machine-readable reason. */
  readonly code: string

  constructor(code: string, message: string)
}

/**
 * Read and validate the reference workbook.
 *
 * Args:
 *   workbookPath: Path of the `expected.xlsx` file.
 *
 * Returns:
 *   The reference rows, in worksheet order.
 *
 * Raises:
 *   DatasetValidationError: When the workbook is invalid.
 */
export declare function readExpectedWorkbook(workbookPath: string): ReferenceRow[]

/**
 * Validate the whole input set and load its reference rows.
 *
 * Args:
 *   dataDir: Test set directory that holds `expected.xlsx` and `images/`.
 *
 * Returns:
 *   The validated dataset.
 *
 * Raises:
 *   DatasetValidationError: On the first inconsistency found.
 */
export declare function validateDataset(dataDir: string): ValidatedDataset
