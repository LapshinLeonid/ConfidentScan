import { OCROrchestratorError } from '@confidentscan/ocr-core'

import type {
  BatchOCROrchestrator,
  ProcessDocumentsOptions,
} from '@/application/ports/OCROrchestrator.ts'
import {
  analyzeOCRLayout,
  layoutCandidateOrders,
} from '@/application/services/DocumentLayoutService.ts'
import {
  analyzeDocumentStructure,
  attachDocumentSections,
} from '@/application/services/DocumentStructureAnalyzer.ts'
import {
  describeTargetFields,
  type TargetExtractionDetail,
} from '@/application/services/FieldExtractionService.ts'
import type { TextLayoutResult } from '@/application/services/TextLayoutAnalyzer.ts'
import type { Document } from '@/domain/document/Document.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import { DEFAULT_LAYOUT_MODE, type LayoutMode } from '@/domain/document/LayoutMode.ts'
import type { ProcessingJob, ProcessingJobResult } from '@/domain/document/ProcessingJob.ts'
import { createUpstreamFailureResult } from '@/domain/extraction/index.ts'
import { describeOCRError, OCR_ERROR_MESSAGES } from '@/domain/ocr/index.ts'
import {
  DEFAULT_OCR_ENGINE_ID,
  isOCRError,
  type OCREngineId,
  type OCRProgressCallback,
} from '@confidentscan/ocr-core'
import { createUniqueId } from '@/shared/utils/id.ts'

/**
 * Phases of a batch processing run shown in the interface.
 *
 * The phases follow the two analysis stages of the batch pipeline: the
 * `recognizing` phase covers OCR, the `extracting` phase covers the structural
 * analysis of the recognized document, and `completed`/`failed` describe the
 * final outcome of the whole batch. Declared as a constant tuple so the
 * matching union type can be derived from it and the phases can also be
 * inspected at runtime.
 */
export const BATCH_PROCESSING_PHASES = ['recognizing', 'extracting', 'completed', 'failed'] as const

/** Phase of a batch processing run. */
export type BatchProcessingPhase = (typeof BATCH_PROCESSING_PHASES)[number]

/**
 * Progress of a batch processing run.
 *
 * `progress` is the fraction of the batch that has been finished, in the closed
 * range from `0` to `1`, so the interface can render a single bar. The fraction
 * only advances when a whole document has been processed, so a document that is
 * being recognized or analyzed never inflates the displayed progress.
 *
 * `completedCount` counts documents that have been processed, successfully or
 * not, so the value only ever grows and the interface cannot get stuck after a
 * document fails. `succeededCount` and `failedCount` split that total into the
 * two outcomes, which is what the processing screen reports to the user.
 */
export interface BatchProcessingProgress {
  /** Current phase of the run. */
  readonly phase: BatchProcessingPhase

  /** Finished fraction of the batch in the range from 0 to 1. */
  readonly progress: number

  /** Number of documents that have been processed, successfully or not. */
  readonly completedCount: number

  /** Total number of documents in the batch. */
  readonly totalCount: number

  /** Number of documents processed successfully. */
  readonly succeededCount: number

  /** Number of documents that failed processing. */
  readonly failedCount: number

  /** Identifier of the document being processed right now, or `null`. */
  readonly currentDocumentId: string | null
}

/** Callback invoked whenever the progress of a batch run changes. */
export type BatchProcessingProgressCallback = (progress: BatchProcessingProgress) => void

/** Options that tune a single {@link BatchProcessor.process} call. */
export interface ProcessBatchOptions {
  /** Callback receiving the progress of the whole batch. */
  readonly onProgress?: BatchProcessingProgressCallback

  /**
   * Whether image preprocessing runs before OCR for this run.
   *
   * The value is captured when {@link BatchProcessingService.process} is
   * called and applied to every document of the run, so switching the setting
   * afterwards never affects an in-flight batch. Defaults to `true`, which
   * preserves the previous behavior when no explicit choice is provided.
   */
  readonly preprocessingEnabled?: boolean

  /**
   * Layout source used to reconstruct the document structure for this run.
   *
   * The value is captured when {@link BatchProcessingService.process} is
   * called and applied to every document of the run, so switching the setting
   * afterwards never affects an in-flight batch. It is used by both the
   * structural analysis and the field extraction, and it also applies to
   * documents that already carry an OCR result: their structure is re-analyzed
   * with the chosen mode without running OCR again. Defaults to
   * {@link DEFAULT_LAYOUT_MODE}, which prefers the native Tesseract
   * segmentation and falls back to the geometric reconstruction when the OCR
   * result carries no usable native hierarchy.
   */
  readonly layoutMode?: LayoutMode

  /**
   * Identifier of the OCR engine used for this run.
   *
   * The value is captured when {@link BatchProcessingService.process} is
   * called and applied to every document of the run, so switching the engine
   * afterwards never affects an in-flight batch and a single batch never mixes
   * results from two engines. Defaults to {@link DEFAULT_OCR_ENGINE_ID}.
   */
  readonly engineId?: OCREngineId
}

/**
 * Structural analyzer used by {@link BatchProcessingService}.
 *
 * The function receives a document that carries its OCR result and returns the
 * target sections found in it, using the layout mode selected for the run. The
 * override exists so tests can exercise the service without running the layout
 * and structure analysis.
 */
export type BatchStructureAnalyzer = (
  document: Document,
  layoutMode: LayoutMode,
) => readonly DocumentSection[]

/**
 * Field extractor used by {@link BatchProcessingService}.
 *
 * The function receives a document that carries its OCR result and sections
 * and the layout mode selected for the run, and returns the assembled target
 * fields together with the detail snapshot of the same extraction run. The
 * override exists so tests can exercise the service without running the layout
 * and extraction algorithms.
 */
export type BatchFieldExtractor = (
  document: Document,
  sections: readonly DocumentSection[],
  layoutMode: LayoutMode,
) => TargetExtractionDetail

/** Options that tune how {@link BatchProcessingService} is constructed. */
export interface BatchProcessingServiceOptions {
  /**
   * OCR orchestrator used to recognize the documents.
   *
   * A required dependency: the service never creates an orchestrator on its
   * own, so the production composition root decides which orchestrator (and
   * which worker factory) the service drives, and a test can supply a fake
   * orchestrator that never loads a real engine.
   */
  readonly orchestrator: BatchOCROrchestrator

  /**
   * Structural analyzer applied to each recognized document.
   *
   * Defaults to {@link analyzeDocumentSections}. The override exists so tests
   * can supply stable sections.
   */
  readonly analyzeStructure?: BatchStructureAnalyzer

  /**
   * Field extractor applied to each analyzed document.
   *
   * Defaults to {@link extractDocumentFields}. The override exists so tests can
   * supply stable values or simulate an extraction failure.
   */
  readonly extractFields?: BatchFieldExtractor

  /**
   * Generator of job identifiers.
   *
   * Defaults to the shared unique-id generator. The override exists so tests
   * can produce stable identifiers.
   */
  readonly createJobId?: () => string
}

/**
 * Orchestrator of a whole batch of documents.
 *
 * The contract is kept separate from {@link BatchProcessingService} so callers
 * (and tests) can depend on the operation instead of the concrete class.
 */
export interface BatchProcessor {
  /**
   * Process a batch of documents and resolve with the resulting job.
   *
   * Args:
   *   documents: Documents to process, in selection order.
   *   options: Optional progress callback and per-run preprocessing, layout and
   *     engine selection for the whole batch.
   *
   * Returns:
   *   The processing job with the aggregated per-document results.
   */
  process(documents: readonly Document[], options?: ProcessBatchOptions): Promise<ProcessingJob>

  /**
   * Load the selected OCR engine ahead of a batch.
   *
   * Optional so that a processor that never loads a real engine can omit it;
   * when absent the caller treats the engine as immediately ready. When
   * present, it loads the engine so the interface can show its initialization
   * state and surface a clear error before a batch is started.
   *
   * Args:
   *   engineId: Identifier of the engine to load.
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   */
  initializeEngine?(engineId: OCREngineId, onProgress?: OCRProgressCallback): Promise<void>

  /**
   * Cancel the batch that is currently being processed.
   *
   * The run stops as soon as possible and releases the OCR engine, so the
   * processor can be used again for a later run. Cancelling when no run is in
   * flight is a no-op, and cancelling the same run more than once has no extra
   * effect, so callers do not have to guard the call.
   */
  cancel(): void
}

/**
 * Locate the target sections of a recognized document.
 *
 * The document is first re-laid out from its OCR blocks with the requested
 * layout mode and then analyzed for the known section headings. The layout mode
 * is a per-run choice, so a document is always re-analyzed from its OCR result:
 * sections left over from a previous run may have been produced by another mode
 * and are therefore not reused. A document without an OCR result yields no
 * sections.
 *
 * Args:
 *   document: Document that may carry an OCR result.
 *   layoutMode: Layout source used to reconstruct the document structure.
 *     Defaults to {@link DEFAULT_LAYOUT_MODE}.
 *
 * Returns:
 *   The target sections of the document, or an empty array.
 */
export function analyzeDocumentSections(
  document: Document,
  layoutMode: LayoutMode = DEFAULT_LAYOUT_MODE,
): readonly DocumentSection[] {
  const layout = analyzeDocumentLayout(document, layoutMode)

  if (!layout) {
    return []
  }

  return analyzeDocumentStructure(layout)
}

/**
 * Extract the target fields of an analyzed document.
 *
 * The layout lines are reconstructed from the document's OCR blocks with the
 * requested layout mode (the same input the structural analysis consumes) and
 * handed to {@link describeTargetFields} together with the already recognized
 * sections. The lines flagged by the layout analysis as headings or captions
 * are passed along as well, so a distorted field caption may be matched with a
 * relaxed threshold on those lines only. A document without an OCR result
 * yields an empty layout, so its fields are reported as not found instead of
 * being guessed from other data.
 *
 * Args:
 *   document: Document that carries its OCR result and sections.
 *   sections: Sections recognized by the structural analysis.
 *   layoutMode: Layout source used to reconstruct the document structure.
 *     Defaults to {@link DEFAULT_LAYOUT_MODE}.
 *
 * Returns:
 *   The {@link TargetExtractionDetail} of the document: the assembled
 *   structured extraction result together with the detail snapshot of the same
 *   extraction run.
 */
export function extractDocumentFields(
  document: Document,
  sections: readonly DocumentSection[],
  layoutMode: LayoutMode = DEFAULT_LAYOUT_MODE,
): TargetExtractionDetail {
  const layout = analyzeDocumentLayout(document, layoutMode)
  const bottomInterfaceBand = document.ocrDocument?.preprocessing?.bottomInterfaceBand?.band ?? null

  if (!layout) {
    return describeTargetFields(sections, [], { bottomInterfaceBand })
  }

  const captionOrders = layoutCandidateOrders(layout)

  return describeTargetFields(sections, layout.lines, { captionOrders, bottomInterfaceBand })
}

/** Reconstruct the shared layout without introducing a second cache. */
export function analyzeDocumentLayout(
  document: Document,
  layoutMode: LayoutMode,
): TextLayoutResult | null {
  return analyzeOCRLayout(document.ocrDocument, layoutMode)
}

/**
 * Drive a batch of documents through OCR and structural analysis.
 *
 * Documents are processed strictly one after another, in the order they were
 * provided, which keeps the peak memory usage bounded and matches the
 * sequential batch-processing design. For every document the service first asks
 * the OCR orchestrator to recognize it and then runs the structural analysis on
 * the recognized result and extracts its target fields, so each document yields
 * exactly one aggregated {@link ProcessingJobResult} and the job's documents
 * keep the original order. A document that was recognized but whose fields are
 * missing is still `completed`: its fields are reported as not found instead of
 * being invented.
 *
 * A failure of an individual document is recorded as a `failed` result and does
 * not interrupt the rest of the batch. Such a result also carries a typed
 * upstream-failure extraction result, so the export stage always finds one row
 * per document and never has to special-case a failure. A failure that affects
 * the whole batch (for example an engine that cannot be initialized) stops the
 * run, marks the job `failed` with a human-readable reason and leaves the
 * already processed documents in the job. The OCR engine is always released
 * once the batch has finished, whether it succeeded or not.
 *
 * A run can be cancelled through {@link BatchProcessingService.cancel}. The
 * cancellation rejects any initialization or recognition that is still in
 * flight and stops the run at the next document boundary, releasing the engine
 * exactly like a batch-wide failure. The resulting job is `failed` with the
 * `aborted` reason, and the documents that had already been processed before
 * the cancellation are kept in the job together with their results, so no
 * completed work is lost. Documents that were not processed are simply absent
 * from the job and can be processed again by a later run.
 *
 * The service publishes its overall progress, including the successful and
 * failed counts, through the {@link ProcessBatchOptions.onProgress} callback and
 * keeps no state between calls, so the same instance can process several batches
 * one after another.
 */
export class BatchProcessingService implements BatchProcessor {
  /** OCR orchestrator used to recognize the documents. */
  private readonly orchestrator: BatchOCROrchestrator

  /** Structural analyzer applied to each recognized document. */
  private readonly analyzeStructure: BatchStructureAnalyzer

  /** Field extractor applied to each analyzed document. */
  private readonly extractFields: BatchFieldExtractor

  /** Generator of job identifiers. */
  private readonly createJobId: () => string

  /** Whether a {@link BatchProcessingService.process} call is in flight. */
  private running = false

  /** Whether the in-flight run has been cancelled through {@link cancel}. */
  private cancelled = false

  /**
   * Create a batch processing service.
   *
   * Args:
   *   options: Required OCR orchestrator, plus optional analyzer and job-id
   *     generator overrides.
   */
  constructor(options: BatchProcessingServiceOptions) {
    this.orchestrator = options.orchestrator
    this.analyzeStructure = options.analyzeStructure ?? analyzeDocumentSections
    this.extractFields = options.extractFields ?? extractDocumentFields
    this.createJobId = options.createJobId ?? createUniqueId
  }

  /**
   * Load the selected OCR engine ahead of a batch.
   *
   * The engine is loaded through the orchestrator so the interface can show its
   * initialization state and surface a clear error before a batch is started.
   * The real orchestrator releases the current worker first when the requested
   * engine differs from the loaded one, so a later batch always uses the
   * selected engine. An orchestrator without an `initializeEngine` method (such as a
   * test fake that never loads a real engine) is treated as immediately ready.
   *
   * Args:
   *   engineId: Identifier of the engine to load.
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   */
  async initializeEngine(engineId: OCREngineId, onProgress?: OCRProgressCallback): Promise<void> {
    await this.orchestrator.initializeEngine?.(engineId, onProgress)
  }

  /**
   * Process a batch of documents sequentially.
   *
   * An empty batch yields a `completed` job without touching the OCR engine, so
   * no worker is created. Every other batch recognizes and analyzes the
   * documents one after another, publishing progress as it goes.
   *
   * Args:
   *   documents: Documents to process, in selection order.
   *   options: Optional progress callback and per-run preprocessing, layout and
   *     engine selection for the whole batch.
   *
   * Returns:
   *   A promise resolving to the {@link ProcessingJob} describing the outcome of
   *   the batch. The job is `completed` when the batch was processed, even when
   *   some documents failed individually, and `failed` when the batch could not
   *   be processed at all.
   */
  async process(
    documents: readonly Document[],
    options: ProcessBatchOptions = {},
  ): Promise<ProcessingJob> {
    const onProgress = options.onProgress
    // The mode is captured once, before any document is recognized, so the
    // whole run uses a single, stable value even if the caller changes the
    // setting while the batch is in flight.
    const preprocessingEnabled = options.preprocessingEnabled ?? true
    const layoutMode = options.layoutMode ?? DEFAULT_LAYOUT_MODE
    const engineId = options.engineId ?? DEFAULT_OCR_ENGINE_ID
    const totalCount = documents.length
    const id = this.createJobId()

    const processed: Document[] = []
    const results: ProcessingJobResult[] = []
    let succeededCount = 0
    let failedCount = 0

    const emitProgress = (phase: BatchProcessingPhase, currentDocumentId: string | null): void => {
      const completedCount = succeededCount + failedCount
      onProgress?.({
        phase,
        progress: totalCount === 0 ? 1 : completedCount / totalCount,
        completedCount,
        totalCount,
        succeededCount,
        failedCount,
        currentDocumentId,
      })
    }

    // The phase after a document is reported from how far it got in the
    // pipeline rather than being repeated by hand at every outcome: a document
    // whose OCR failed stays in `recognizing`, while a document that reached
    // the structural analysis is `extracting` whether the analysis succeeded or
    // not. Keeping the choice in one place prevents an outcome from reporting a
    // phase that contradicts the work that produced it.
    const emitDocumentOutcome = (reachedAnalysis: boolean): void => {
      emitProgress(reachedAnalysis ? 'extracting' : 'recognizing', null)
    }

    if (totalCount === 0) {
      emitProgress('completed', null)
      return {
        id,
        documents: [],
        status: 'completed',
        results: [],
        preprocessingEnabled,
        layoutMode,
      }
    }

    this.running = true
    this.cancelled = false

    try {
      for (const document of documents) {
        // The cancellation is checked at every document boundary, so a run
        // cancelled between two documents stops without starting the next
        // recognition (and without creating a fresh worker after the previous
        // one has been released).
        if (this.cancelled) {
          throw abortedError()
        }

        emitProgress('recognizing', document.id)

        const recognized = await this.recognize(document, preprocessingEnabled, engineId)

        if (recognized.status === 'failed' || !recognized.ocrDocument) {
          const message = ocrFailureMessage(recognized)
          const extractionResult = createUpstreamFailureResult(message)
          // A previous run may have left an extraction result, a snapshot, the
          // structural sections or a processing error on the document. None of
          // them belong to this run, so the failed document starts from its
          // base state and carries only the fresh typed failure.
          const failed = withoutDerivedState(recognized)
          // The failed document and its result carry the very same immutable
          // typed failure, so a consumer reading the stored document result
          // sees the same value as the job result.
          processed.push({ ...failed, status: 'failed', extractionResult })
          results.push({
            documentId: document.id,
            status: 'failed',
            extractionResult,
            errorMessage: message,
          })
          failedCount += 1
          emitDocumentOutcome(false)
          continue
        }

        emitProgress('extracting', document.id)

        const analyzed = this.applyStructureAnalysis(recognized, layoutMode)
        processed.push(analyzed.document)
        results.push(analyzed.result)

        if (analyzed.result.status === 'completed') {
          succeededCount += 1
        } else {
          failedCount += 1
        }
        emitDocumentOutcome(true)
      }

      emitProgress('completed', null)
      return {
        id,
        documents: processed,
        status: 'completed',
        results,
        preprocessingEnabled,
        layoutMode,
      }
    } catch (error) {
      emitProgress('failed', null)
      return {
        id,
        documents: processed,
        status: 'failed',
        results,
        preprocessingEnabled,
        layoutMode,
        errorMessage: isAbortedError(error) ? OCR_ERROR_MESSAGES.aborted : describeError(error),
      }
    } finally {
      this.running = false
      this.cancelled = false
      try {
        await this.orchestrator.terminate()
      } catch {
        // Releasing the engine is best-effort: the accumulated run result is
        // more important than a failed shutdown, so a rejection here must not
        // discard the documents and results already produced.
      }
    }
  }

  /**
   * Cancel the batch that is currently being processed.
   *
   * The OCR engine is released through {@link BatchOCROrchestrator.terminate},
   * which rejects any initialization or recognition that is still in flight
   * with the `aborted` code, and the run stops at the next document boundary.
   * The resulting job is `failed` and carries the documents and results
   * accumulated so far.
   *
   * Cancelling when no run is in flight is a no-op and has no side effects, so
   * the processor can be reused for a later run. Cancelling the same run more
   * than once is also a no-op: the flag is only acted upon once. A cancellation
   * that races with the end of the run leaves the already produced result
   * untouched; the caller decides whether to apply it. Releasing the engine is
   * best-effort: a failed shutdown is swallowed, because the run observes the
   * cancellation through the flag and its own release in `process`.
   */
  cancel(): void {
    if (!this.running || this.cancelled) {
      return
    }

    this.cancelled = true
    void this.orchestrator.terminate().catch(() => undefined)
  }

  /**
   * Recognize a single document, skipping work that has already been done.
   *
   * A document that already carries an {@link Document.ocrDocument} is returned
   * unchanged, so re-running a batch never duplicates the recognition, and the
   * input is kept when the orchestrator returns no document for it.
   */
  private async recognize(
    document: Document,
    preprocessingEnabled: boolean,
    engineId: OCREngineId,
  ): Promise<Document> {
    if (document.ocrDocument) {
      return document
    }

    // The engine is forwarded only when it differs from the default so that a
    // caller relying on the previous behavior keeps receiving the same options.
    const options: ProcessDocumentsOptions =
      engineId === DEFAULT_OCR_ENGINE_ID
        ? { preprocessingEnabled }
        : { preprocessingEnabled, engineId }

    const [recognized] = await this.orchestrator.processDocuments([document], options)
    return recognized ?? document
  }

  /**
   * Analyze and extract a recognized document.
   *
   * The target sections are attached to the document and its target fields are
   * extracted from them, both with the layout mode selected for the run. A
   * failure of either stage is contained: the document is marked `failed` with
   * the reason and a typed upstream-failure extraction result, so the rest of
   * the batch keeps running and the export stage still finds one row.
   */
  private applyStructureAnalysis(
    recognized: Document,
    layoutMode: LayoutMode,
  ): {
    readonly document: Document
    readonly result: ProcessingJobResult
  } {
    // The structural analysis and the extraction must never inherit the
    // derived state of an earlier run: the sections, the extraction result and
    // its snapshot and the processing error are all produced by this run only.
    // The original document, its image and the reusable OCR result are kept.
    const base = withoutDerivedState(recognized)

    try {
      const sections = this.analyzeStructure(base, layoutMode)
      const withSections = attachDocumentSections(base, sections)
      const { result: extractionResult, snapshot: extractionSnapshot } = this.extractFields(
        withSections,
        sections,
        layoutMode,
      )
      return {
        document: { ...withSections, status: 'completed', extractionResult, extractionSnapshot },
        result: {
          documentId: base.id,
          status: 'completed',
          extractionResult,
          extractionSnapshot,
        },
      }
    } catch (error) {
      const message = describeError(error)
      const extractionResult = createUpstreamFailureResult(message)
      return {
        document: { ...base, status: 'failed', processingError: message, extractionResult },
        result: {
          documentId: base.id,
          status: 'failed',
          extractionResult,
          errorMessage: message,
        },
      }
    }
  }
}

/**
 * Strip the derived state a previous processing run may have left on a
 * document.
 *
 * The structural sections, the structured extraction result, its detail
 * snapshot and the later-stage processing error are all produced by a single
 * run. Reusing a document across runs (for example to re-analyze it with
 * another layout mode) must not carry them into the new run, so the fresh run
 * starts from the original document, its image and its OCR result only.
 *
 * Args:
 *   document: Document that may carry the derived state of an earlier run.
 *
 * Returns:
 *   A copy of the document without the sections, extraction result, extraction
 *   snapshot and processing error.
 */
function withoutDerivedState(document: Document): Document {
  return {
    id: document.id,
    image: document.image,
    status: document.status,
    ...(document.ocrDocument !== undefined ? { ocrDocument: document.ocrDocument } : {}),
    ...(document.ocrError !== undefined ? { ocrError: document.ocrError } : {}),
  }
}

/** Turn an unknown thrown value into a human-readable message. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Build the `aborted` failure raised when a run is cancelled between documents.
 *
 * The instance satisfies the {@link OCRError} contract, so the same check that
 * recognizes the `aborted` failure produced by the orchestrator also recognizes
 * this one.
 */
function abortedError(): OCROrchestratorError {
  return new OCROrchestratorError('aborted', 'The batch was cancelled before it finished')
}

/** Check whether a thrown value reports that the run was cancelled. */
function isAbortedError(error: unknown): boolean {
  return isOCRError(error) && error.code === 'aborted'
}

/** Build the failure message of a document that the OCR stage rejected. */
function ocrFailureMessage(document: Document): string {
  if (document.ocrError) {
    return describeOCRError(document.ocrError)
  }

  return 'Не удалось распознать текст на этом изображении.'
}
