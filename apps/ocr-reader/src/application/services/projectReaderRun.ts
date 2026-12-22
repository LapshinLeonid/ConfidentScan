import type { OCRError, OCRTask, OCRTaskOutcome } from '@confidentscan/ocr-core'

import type { ReaderFileResult, ReaderRunResult } from '../types/ReaderResult.ts'

/**
 * Failure used when the core returns no outcome for a task.
 *
 * The neutral orchestration always returns exactly one outcome per input task,
 * so this is a defensive fallback: it keeps the projection total (every input
 * file still gets an outcome) without inventing a recognized document.
 */
const MISSING_OUTCOME_ERROR: OCRError = {
  code: 'unknown_error',
  message: 'The recognition returned no outcome for this file.',
}

/**
 * Project the neutral outcomes of a run onto the reader result model.
 *
 * The tasks are the immutable ordered snapshot captured when the run started,
 * and the outcomes are the neutral results reported by the core. Outcomes are
 * matched by `taskId` and re-emitted in the order of the input tasks, so the
 * displayed order always follows the selection order even if the core reported
 * the outcomes out of order. A recognized document whose text is empty or
 * whitespace-only is reported as `empty`; a failed outcome carries its
 * structured error. The full neutral document is preserved unchanged in the
 * per-file outcome.
 *
 * Args:
 *   tasks: Ordered snapshot of the tasks that were recognized.
 *   outcomes: Neutral outcomes reported by the core.
 *
 * Returns:
 *   The {@link ReaderRunResult} with one outcome per input task, in the order
 *   of the input tasks.
 */
export function projectReaderRun(
  tasks: readonly OCRTask[],
  outcomes: readonly OCRTaskOutcome[],
): ReaderRunResult {
  const byTaskId = new Map<string, OCRTaskOutcome>()
  for (const outcome of outcomes) {
    byTaskId.set(outcome.taskId, outcome)
  }

  const files = tasks.map((task) => toFileResult(task, byTaskId.get(task.id)))

  return { files }
}

/** Map a single task and its outcome onto a per-file result. */
function toFileResult(task: OCRTask, outcome: OCRTaskOutcome | undefined): ReaderFileResult {
  if (!outcome) {
    return { taskId: task.id, status: 'failed', document: null, error: MISSING_OUTCOME_ERROR }
  }

  if (outcome.result.status === 'failed') {
    return { taskId: task.id, status: 'failed', document: null, error: outcome.result.error }
  }

  const document = outcome.result.document
  const status = document.text.trim().length > 0 ? 'recognized' : 'empty'
  return { taskId: task.id, status, document, error: null }
}
