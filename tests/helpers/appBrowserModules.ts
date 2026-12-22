/**
 * Centralised re-exports of application browser modules read by the tests.
 *
 * The detector probe browser worker lives in the medical application workspace.
 * Routing the imports through this module keeps the physical location in one
 * explicit place, while the tests themselves stay independent of where the
 * module lives.
 */
export * from '../../apps/medical-parser/scripts/ocr-dump/detector-probe.worker.ts'
export * from '../../apps/medical-parser/scripts/ocr-dump/diagnosis-line-retry.ts'
