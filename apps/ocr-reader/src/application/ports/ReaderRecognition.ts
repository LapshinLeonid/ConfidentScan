import type {
  OCRBatchProgressCallback,
  OCREngineId,
  OCRProgressCallback,
  OCRTask,
  OCRTaskOutcome,
} from '@confidentscan/ocr-core'

/**
 * Options of a single recognition run.
 *
 * The engine and the preprocessing mode are captured when the run starts and
 * applied to every task of the run, so a single run never mixes results
 * produced under two different configurations.
 */
export interface ReaderProcessOptions {
  /** Identifier of the OCR engine used for the whole run. */
  readonly engineId: OCREngineId

  /** Whether image preprocessing runs before each recognition of the run. */
  readonly preprocessingEnabled: boolean

  /** Callback receiving the progress of the whole run. */
  readonly onProgress?: OCRBatchProgressCallback
}

/**
 * Narrow recognition port the state controller depends on.
 *
 * The operations are the only ones the controller needs, so the production
 * composition root owns the neutral orchestrator and its worker lifecycle and
 * a test can drive the controller with a fake port that never loads a Web
 * Worker. The port is deliberately neutral: it works on the neutral
 * {@link OCRTask} and returns the neutral {@link OCRTaskOutcome} outcomes.
 */
export interface ReaderRecognitionPort {
  /**
   * Recognize a batch of tasks sequentially, preserving the input order.
   *
   * Args:
   *   tasks: Tasks to recognize, in selection order.
   *   options: Engine, preprocessing mode and progress callback of the run.
   *
   * Returns:
   *   The outcomes in the same order as the input tasks.
   */
  readonly processTasks: (
    tasks: readonly OCRTask[],
    options: ReaderProcessOptions,
  ) => Promise<readonly OCRTaskOutcome[]>

  /**
   * Load the selected OCR engine ahead of a run.
   *
   * Args:
   *   engineId: Identifier of the engine to load.
   *   onProgress: Optional callback receiving initialization progress.
   *
   * Returns:
   *   A promise that resolves once the engine is ready.
   */
  readonly initializeEngine: (
    engineId: OCREngineId,
    onProgress?: OCRProgressCallback,
  ) => Promise<void>

  /**
   * Release the OCR engine and stop the worker.
   *
   * Returns:
   *   A promise that resolves once the shutdown request has been handed over.
   */
  readonly terminate: () => Promise<void>
}
