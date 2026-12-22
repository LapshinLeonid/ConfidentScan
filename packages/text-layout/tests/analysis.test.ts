import { describe, expect, it } from 'vitest'

import type { OCRNativeStructure, TextBlock } from '@confidentscan/ocr-core'

import { analyzeTextLayout, type TextLayoutInput } from '@confidentscan/text-layout'

/**
 * Independent consumer of the neutral analysis.
 *
 * The test reaches the layout only through the public `@confidentscan/ocr-core` and
 * `@confidentscan/text-layout` entry points and never injects an application policy, so
 * it proves the neutral pipeline works without the medical hooks.
 */

/** Build a recognized block with a box. */
function block(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
): TextBlock {
  return { id, text, confidence: 90, bounds: { x, y, width, height } }
}

/**
 * A synthetic, non-medical page.
 *
 * The first line ends with a colon and is separated from the body, the two body
 * lines sit next to each other, and a short line far below is small enough to
 * look like a caption.
 */
function syntheticBlocks(): TextBlock[] {
  return [
    block('b0', 'Section:', 20, 20, 120, 16),
    block('b1', 'alpha beta gamma', 20, 60, 300, 16),
    block('b2', 'delta epsilon', 20, 84, 220, 16),
    block('b3', 'note', 20, 400, 40, 10),
  ]
}

const geometricInput: TextLayoutInput = {
  blocks: syntheticBlocks(),
  mode: 'geometric',
  imageWidth: 1000,
  imageHeight: 1400,
}

describe('neutral analyzeTextLayout', () => {
  it('reconstructs ordered lines, paragraphs, candidates and gaps', () => {
    const result = analyzeTextLayout(geometricInput)

    expect(result.lines.map((line) => line.text)).toEqual([
      'Section:',
      'alpha beta gamma',
      'delta epsilon',
      'note',
    ])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1, 2, 3])

    // The heading starts its own paragraph, the two body lines share one and
    // the trailing caption is alone.
    expect(result.paragraphs.map((paragraph) => paragraph.lines.length)).toEqual([1, 2, 1])
    expect(result.paragraphs.map((paragraph) => paragraph.text)).toEqual([
      'Section:',
      'alpha beta gamma\ndelta epsilon',
      'note',
    ])

    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Section:'])
    expect(result.captions.map((candidate) => candidate.text)).toEqual(['note'])
    expect(result.lineGaps).toHaveLength(result.lines.length - 1)

    expect(result.trace.rawBlockCount).toBe(4)
    expect(result.trace.effectiveBlockCount).toBe(4)
    expect(result.trace.rejectedBlocks).toEqual([])
    expect(result.selection).toBeNull()
    expect(result.recovery).toBeNull()
  })

  it('uses the native hierarchy without regrouping its paragraphs', () => {
    const native: OCRNativeStructure = {
      blocks: [
        {
          id: 'nb0',
          text: 'native heading',
          order: 0,
          confidence: 90,
          bounds: { x: 0, y: 0, width: 200, height: 16 },
          paragraphs: [
            {
              id: 'np0',
              text: 'native heading',
              order: 0,
              confidence: 90,
              bounds: { x: 0, y: 0, width: 200, height: 16 },
              lines: [
                {
                  id: 'nl0',
                  text: 'native heading',
                  order: 0,
                  confidence: 90,
                  bounds: { x: 0, y: 0, width: 200, height: 16 },
                },
              ],
            },
          ],
        },
        {
          id: 'nb1',
          text: 'native body line one native body line two',
          order: 1,
          confidence: 90,
          bounds: { x: 0, y: 40, width: 400, height: 40 },
          paragraphs: [
            {
              id: 'np1',
              text: 'native body line one native body line two',
              order: 1,
              confidence: 90,
              bounds: { x: 0, y: 40, width: 400, height: 40 },
              lines: [
                {
                  id: 'nl1',
                  text: 'native body line one',
                  order: 1,
                  confidence: 90,
                  bounds: { x: 0, y: 40, width: 400, height: 16 },
                },
                {
                  id: 'nl2',
                  text: 'native body line two',
                  order: 2,
                  confidence: 90,
                  bounds: { x: 0, y: 64, width: 400, height: 16 },
                },
              ],
            },
          ],
        },
      ],
    }

    const result = analyzeTextLayout({
      blocks: syntheticBlocks(),
      mode: 'tesseract',
      nativeStructure: native,
      imageWidth: 1000,
      imageHeight: 1400,
    })

    expect(result.lines.map((line) => line.text)).toEqual([
      'native heading',
      'native body line one',
      'native body line two',
    ])
    expect(result.paragraphs.map((paragraph) => paragraph.lines.length)).toEqual([1, 2])
    expect(result.trace.flow.source).toBe('native')
    expect(result.trace.nominalHeight).toBeNull()
  })

  it('falls back to the geometric reconstruction without a native hierarchy', () => {
    const result = analyzeTextLayout({
      blocks: syntheticBlocks(),
      mode: 'tesseract',
      imageWidth: 1000,
      imageHeight: 1400,
    })

    expect(result.lines).toHaveLength(4)
    expect(result.trace.flow.source).not.toBe('native')
  })

  it('drops blocks without bounds and records them in the trace', () => {
    const blocks: TextBlock[] = [
      ...syntheticBlocks(),
      { id: 'missing', text: 'no box', confidence: 80 },
    ]

    const result = analyzeTextLayout({ ...geometricInput, blocks })

    expect(result.lines).toHaveLength(4)
    expect(result.trace.rawBlockCount).toBe(5)
    expect(result.trace.rejectedBlocks).toEqual([{ blockId: 'missing', reason: 'missing-bounds' }])
  })

  it('applies no medical filtering or extra heading matching by default', () => {
    // The synthetic body keeps every located block and no line is promoted by
    // a clinical caption vocabulary: without policies the analysis is purely
    // spatial.
    const result = analyzeTextLayout(geometricInput)

    expect(result.trace.effectiveBlockCount).toBe(result.trace.locatedBlockCount)
    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Section:'])
  })
})
