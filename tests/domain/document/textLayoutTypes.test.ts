import { describe, expect, it } from 'vitest'

import { analyzeTextLayout } from '@/application/services/TextLayoutAnalyzer.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { TextParagraph } from '@/domain/document/TextParagraph.ts'
import type { MedicalTextBlock } from '@/domain/ocr/OCRDocument.ts'

/**
 * Consumer contract of the neutral layout models.
 *
 * The neutral `@confidentscan/text-layout` line and paragraph are parameterised by the
 * block type, so the medical application binds them to {@link MedicalTextBlock}
 * and keeps the prefix-retry evidence statically typed. These checks fail to
 * compile if the medical extension is ever widened to the neutral block or
 * pushed into an untyped payload.
 */

const evidenceBlock: MedicalTextBlock = {
  id: 'b1',
  text: 'line',
  confidence: 90,
  bounds: { x: 10, y: 20, width: 100, height: 16 },
  prefixRetry: {
    status: 'skipped',
    reason: 'synthetic',
    firstAnchorWord: null,
    secondAnchorWord: null,
    confirmedCode: null,
    crops: [],
  },
  prefixRetrySkippedReason: 'synthetic',
}

describe('medical text-layout consumer types', () => {
  it('keeps the medical block type on a line and a paragraph', () => {
    const line: TextLine = {
      text: 'line',
      bounds: { x: 10, y: 20, width: 100, height: 16 },
      order: 0,
      blocks: [evidenceBlock],
    }
    const paragraph: TextParagraph = {
      text: 'line',
      bounds: { x: 10, y: 20, width: 100, height: 16 },
      order: 0,
      lines: [line],
    }

    // Assigning to the concrete type proves the block was not widened.
    const lineBlock: MedicalTextBlock | undefined = line.blocks[0]
    const paragraphBlock: MedicalTextBlock | undefined = paragraph.lines[0]?.blocks[0]

    expect(lineBlock?.prefixRetrySkippedReason).toBe('synthetic')
    expect(paragraphBlock?.prefixRetrySkippedReason).toBe('synthetic')
  })

  it('does not drop the medical evidence when a line is reconstructed', () => {
    const result = analyzeTextLayout({ blocks: [evidenceBlock], mode: 'geometric' })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.blocks[0]?.prefixRetrySkippedReason).toBe('synthetic')
    expect(result.paragraphs[0]?.lines[0]?.blocks[0]?.prefixRetrySkippedReason).toBe('synthetic')
  })
})
