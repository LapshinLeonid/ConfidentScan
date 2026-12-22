import { describe, expect, it } from 'vitest'

import { readRepoFile } from '../../helpers/paths.ts'

/**
 * Neutral engine sources that must stay free of any medical decision or
 * application build dependency. They live in the neutral `@confidentscan/ocr-core`
 * package, and the medical diagnosis-prefix policy is injected by the worker
 * composition root and must never be reached from there.
 */
const NEUTRAL_ENGINE_SOURCES = [
  'packages/ocr-core/src/PaddleOcrEngine.ts',
  'packages/ocr-core/src/paddleOcrPostprocess.ts',
]

const MEDICAL_MARKERS = [
  'DiagnosisPrefixRetry',
  'prefixRetry',
  '@/shared/config/app',
  'APP_VERSION',
  'APP_COMMIT',
]

describe('PaddleOCR engine medical isolation', () => {
  it('does not import the medical policy or the application build config', () => {
    for (const file of NEUTRAL_ENGINE_SOURCES) {
      const source = readRepoFile(file)
      for (const marker of MEDICAL_MARKERS) {
        expect(source.includes(marker), `${file} must not reference ${marker}`).toBe(false)
      }
    }
  })

  it('exposes the neutral additional-recognition strategy instead', () => {
    const source = readRepoFile('packages/ocr-core/src/PaddleOcrEngine.ts')
    expect(source).toContain('OCRAdditionalRecognitionStrategy')
    expect(source).toContain('additionalRecognition')
  })
})
