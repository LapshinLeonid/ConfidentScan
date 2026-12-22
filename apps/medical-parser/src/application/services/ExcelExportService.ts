import type { ExcelExporter } from '@/application/ports/ExcelExporter.ts'
import type { ExcelRow } from '@/domain/extraction/ExcelRow.ts'
import { toExtractionValues } from '@/domain/extraction/ExtractionResult.ts'
import type { ExtractionValues } from '@/domain/extraction/ExtractionValues.ts'
import type { ProcessingJob, ProcessingJobResult } from '@/domain/document/ProcessingJob.ts'

/**
 * Convert a flat {@link ExtractionValues} projection into an {@link ExcelRow}.
 *
 * The function is a pure, deterministic mapping between the two models: it
 * reads the scalar fields of the projection and copies them into the export row
 * without modifying the input and without any side effect. The projection is
 * the only shape the export reads: the structured result is projected once, at
 * the boundary, so the export never has to interpret a status. Missing values
 * are mapped by type: a text field becomes an empty string, while the numeric
 * number-of-days field stays `null` so that the cell is left empty. A genuine
 * value of `0` is preserved and never turned into an empty cell.
 *
 * A `null` or `undefined` projection (for example a document whose processing
 * failed and therefore never produced a result) yields a row with all fields
 * empty, so the batch keeps one row per document.
 *
 * Args:
 *   values: Flat projection of a document's extraction result, or
 *     `null`/`undefined` when the document produced no result.
 *
 * Returns:
 *   A fresh {@link ExcelRow} with the four columns filled in or empty.
 */
export function toExcelRow(values: ExtractionValues | null | undefined): ExcelRow {
  return {
    ФИО: values?.fullName ?? '',
    'История болезни': values?.medicalHistory ?? '',
    'Количество дней в стационаре': values?.inpatientDays ?? null,
    'Вид фибрилляции предсердий': values?.atrialFibrillationType ?? '',
  }
}

/**
 * Aggregate the per-document results of a batch job into export rows.
 *
 * The function is a pure, deterministic projection of a {@link ProcessingJob}:
 * it walks the job's documents in their original (upload) order and emits
 * exactly one {@link ExcelRow} for each of them, so the row order always
 * matches the order in which the documents were loaded and a document is never
 * dropped, duplicated or reordered.
 *
 * The matching between a document and its result is done through the stable
 * document identifier rather than through the position in the result list, so
 * the correspondence survives a shuffled result list. When several results
 * share the same identifier, only the first one is considered, so a document
 * that (incorrectly) produced more than one result still yields a single row.
 *
 * A document whose result is missing, `failed` or carries no extraction result
 * contributes a row with empty cells, which keeps the batch export running even
 * when a single image could not be processed. A completed result is projected
 * from its structured extraction result with `toExtractionValues`, so the
 * export reads only the flat projection and never a second stored copy of the
 * scalar values.
 *
 * Args:
 *   job: Aggregated batch job whose documents and results are exported. Only
 *     the `documents` and `results` collections are read.
 *
 * Returns:
 *   A fresh array with one {@link ExcelRow} per job document, in document
 *   order.
 */
export function toExcelRows(job: Pick<ProcessingJob, 'documents' | 'results'>): ExcelRow[] {
  const resultByDocumentId = new Map<string, ProcessingJobResult>()
  for (const result of job.results) {
    if (!resultByDocumentId.has(result.documentId)) {
      resultByDocumentId.set(result.documentId, result)
    }
  }

  return job.documents.map((document) => {
    const result = resultByDocumentId.get(document.id)

    if (!result || result.status === 'failed' || !result.extractionResult) {
      return toExcelRow(null)
    }

    return toExcelRow(toExtractionValues(result.extractionResult))
  })
}

/**
 * Application service that turns the extraction results of a batch into the
 * binary content of the export `.xlsx` file.
 *
 * The service is the bridge between the domain models and the SheetJS-based
 * infrastructure: it maps every extraction result to an {@link ExcelRow} with
 * {@link toExcelRow} and hands the resulting rows to a {@link SheetJSExporter},
 * which produces the `.xlsx` container. One input entry maps to exactly one
 * worksheet row, so a document that failed extraction still contributes a row
 * with empty cells instead of being dropped. An empty batch produces a valid
 * workbook that contains only the header row.
 *
 * Next to the low-level mapping of extraction results, the service also
 * aggregates a whole {@link ProcessingJob}: {@link ExcelExportService.toRowsFromJob}
 * walks the job documents in upload order and emits one row per document,
 * filling failed or missing results with empty cells so the whole batch is
 * always exported as a single, correctly ordered sheet.
 *
 * The exporter is a required dependency supplied by the composition root, so
 * the application service never imports the SheetJS implementation and a test
 * can inject a fake exporter that captures the rows it receives. The service
 * holds no state and performs no network request or file-system access: the
 * file is built entirely in memory and returned as a `Blob` ready to be handed
 * to the browser download API.
 */
export class ExcelExportService {
  /** Exporter used to serialize the mapped rows. */
  private readonly exporter: ExcelExporter

  /**
   * Create the service.
   *
   * Args:
   *   exporter: Exporter used to serialize the rows. Required, so the concrete
   *     SheetJS implementation is chosen by the composition root; tests may
   *     pass a fake that captures the rows.
   */
  constructor(exporter: ExcelExporter) {
    this.exporter = exporter
  }

  /**
   * Map a batch of extraction results to export rows.
   *
   * Args:
   *   extractionValues: Flat projections of the batch extraction results, in
   *     document order. A `null`/`undefined` entry (a document that produced no
   *     result) becomes a row with empty cells.
   *
   * Returns:
   *   A fresh array with one {@link ExcelRow} per input entry, in the same
   *   order.
   */
  toRows(extractionValues: readonly (ExtractionValues | null | undefined)[]): ExcelRow[] {
    return extractionValues.map((values) => toExcelRow(values))
  }

  /**
   * Aggregate the results of a batch job into export rows.
   *
   * The documents of the job drive the result: one row is produced for every
   * document, in the job's document order, and a document whose result is
   * missing or `failed` yields a row with empty cells.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are exported.
   *
   * Returns:
   *   A fresh array with one {@link ExcelRow} per job document, in document
   *   order.
   */
  toRowsFromJob(job: Pick<ProcessingJob, 'documents' | 'results'>): ExcelRow[] {
    return toExcelRows(job)
  }

  /**
   * Serialize a batch of extraction results into an `.xlsx` `Blob`.
   *
   * Args:
   *   extractionValues: Flat projections of the batch extraction results, in
   *     document order.
   *
   * Returns:
   *   A `Blob` carrying the `.xlsx` container, ready to be downloaded.
   */
  toBlob(extractionValues: readonly (ExtractionValues | null | undefined)[]): Blob {
    return this.exporter.toBlob(this.toRows(extractionValues))
  }

  /**
   * Serialize the aggregated results of a batch job into an `.xlsx` `Blob`.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are exported.
   *
   * Returns:
   *   A `Blob` carrying the `.xlsx` container, ready to be downloaded.
   */
  toBlobFromJob(job: Pick<ProcessingJob, 'documents' | 'results'>): Blob {
    return this.exporter.toBlob(this.toRowsFromJob(job))
  }

  /**
   * Serialize a batch of extraction results into the raw `.xlsx` container.
   *
   * Args:
   *   extractionValues: Flat projections of the batch extraction results, in
   *     document order.
   *
   * Returns:
   *   The binary content of the `.xlsx` file as an `ArrayBuffer`.
   */
  toArrayBuffer(extractionValues: readonly (ExtractionValues | null | undefined)[]): ArrayBuffer {
    return this.exporter.toArrayBuffer(this.toRows(extractionValues))
  }

  /**
   * Serialize the aggregated results of a batch job into the raw `.xlsx`
   * container.
   *
   * Args:
   *   job: Aggregated batch job whose documents and results are exported.
   *
   * Returns:
   *   The binary content of the `.xlsx` file as an `ArrayBuffer`.
   */
  toArrayBufferFromJob(job: Pick<ProcessingJob, 'documents' | 'results'>): ArrayBuffer {
    return this.exporter.toArrayBuffer(this.toRowsFromJob(job))
  }
}
