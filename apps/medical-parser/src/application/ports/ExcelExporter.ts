/**
 * Application port for serializing the export rows into an `.xlsx` container.
 *
 * The application maps the extraction results to {@link ExcelRow} values and
 * hands them to this port, which produces the binary content of the workbook.
 * The concrete SheetJS implementation lives in the infrastructure layer, so the
 * application never imports the spreadsheet library and a test can supply a
 * fake exporter that captures the exact rows it receives.
 */

import type { ExcelRow } from '@/domain/extraction/ExcelRow.ts'

/**
 * Serializer of export rows into the binary content of an `.xlsx` file.
 */
export interface ExcelExporter {
  /**
   * Serialize the given rows into the raw `.xlsx` container.
   *
   * Args:
   *   rows: Export rows to write, in worksheet order.
   *
   * Returns:
   *   The binary content of the `.xlsx` file as an `ArrayBuffer`.
   */
  toArrayBuffer(rows: readonly ExcelRow[]): ArrayBuffer

  /**
   * Serialize the given rows into an `.xlsx` `Blob`.
   *
   * Args:
   *   rows: Export rows to write, in worksheet order.
   *
   * Returns:
   *   A `Blob` carrying the `.xlsx` container, ready to be downloaded.
   */
  toBlob(rows: readonly ExcelRow[]): Blob
}
