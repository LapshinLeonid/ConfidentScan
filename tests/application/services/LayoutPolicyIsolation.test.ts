import { describe, expect, it } from 'vitest'

import { analyzeTextLayout } from '@/application/services/TextLayoutAnalyzer.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import { analyzeTextLayout as analyzeNeutralTextLayout } from '@confidentscan/text-layout'

type Block = TextBlock & { readonly bounds: TextBounds }

/** Build a level text block with the given box and text. */
function block(id: string, text: string, x: number, y: number, width: number, height = 16): Block {
  return { id, text, confidence: 95, bounds: { x, y, width, height } }
}

/**
 * Build a tilted text block from the left end of its baseline, carrying both
 * the inflated axis-aligned box and the rotation an engine would report.
 */
function tiltedBlock(
  id: string,
  text: string,
  x: number,
  y: number,
  length: number,
  thickness: number,
  angle: number,
): Block {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const width = length * Math.abs(cos) + thickness * Math.abs(sin)
  const height = length * Math.abs(sin) + thickness * Math.abs(cos)
  const centerX = x + (length / 2) * cos
  const centerY = y + (length / 2) * sin

  return {
    id,
    text,
    confidence: 95,
    bounds: { x: centerX - width / 2, y: centerY - height / 2, width, height },
    rotation: { angle, length, thickness },
  }
}

/** The medical main column with a repeated separate left sidebar. */
function mainWithSidebar(): Block[] {
  return [
    block('side-a', 'Строка А', 30, 145, 90),
    block('side-b', 'Строка Б', 31, 185, 95),
    block('side-c', 'Строка В', 29, 225, 90),
    block('side-d', 'Строка Г', 30, 265, 95),
    block('side-e', 'Строка Д', 30, 305, 91),
    block('header', 'Сведения о пациенте:', 220, 130, 200),
    block('a', 'Длинная строка основного документа', 220, 160, 600),
    block('b', 'Другая длинная строка документа', 220, 190, 600),
    block('history', 'Анамнез заболевания', 220, 220, 200),
    block('c', 'Продолжение основного текста документа', 220, 250, 600),
    block('d', 'Время осмотра 18:45. Продолжение записи', 220, 280, 600),
    block('e', 'Последняя строка основного документа', 220, 310, 600),
  ]
}

/** A tilted page whose header adds two far rotated fragments to a tilted body. */
function tiltedPageWithHeader(): Block[] {
  return [
    tiltedBlock('h1', 'Служебная строка первая', 620, 100, 400, 14, -0.05),
    tiltedBlock('h2', 'Служебная строка вторая', 620, 130, 400, 14, -0.05),
    tiltedBlock('p1', 'Сведения о пациенте', 20, 200, 250, 14, -0.05),
    tiltedBlock('p2', 'Пациент поступил в отделение в тяжёлом состоянии.', 20, 230, 900, 14, -0.05),
    tiltedBlock('d1', 'Заключительный диагноз', 20, 290, 260, 14, -0.05),
    tiltedBlock('d2', 'Основное заболевание требует уточнения по данным.', 20, 320, 850, 14, -0.05),
    tiltedBlock('m1', 'Анамнез заболевания', 20, 380, 250, 14, -0.05),
    tiltedBlock('m2', 'Заболел остро несколько дней назад, лечился дома.', 20, 410, 880, 14, -0.05),
  ]
}

const blockIds = (lines: readonly { readonly blocks: readonly TextBlock[] }[]): string[] =>
  lines.flatMap((line) => line.blocks.map((item) => item.id))

/**
 * Boundary between the neutral package and the medical policies.
 *
 * Without the injected policies the neutral analysis must keep every located
 * block and must fall back to the row-major ordering on a competing column,
 * proving that the region selection and the body replay live entirely in the
 * medical parser and are not baked into the shared package.
 */
describe('layout policy isolation', () => {
  it('keeps every located block without the medical region-selection policy', () => {
    const raw = mainWithSidebar()

    const neutral = analyzeNeutralTextLayout({
      blocks: raw,
      mode: 'geometric',
      imageWidth: 1000,
      imageHeight: 900,
    })

    expect(neutral.selection).toBeNull()
    expect([...blockIds(neutral.lines)].sort()).toEqual(raw.map((item) => item.id).sort())

    const medical = analyzeTextLayout({
      blocks: raw,
      mode: 'geometric',
      imageWidth: 1000,
      imageHeight: 900,
    })

    expect(medical.regionSelection?.sidebar).toBe('excluded')
    expect(blockIds(medical.lines)).not.toContain('side-a')
  })

  it('uses the neutral row-major fallback on a competing column without the replay policy', () => {
    const blocks = tiltedPageWithHeader()

    const neutral = analyzeNeutralTextLayout({
      blocks,
      mode: 'geometric',
      imageWidth: 1000,
      imageHeight: 600,
    })

    expect(neutral.recovery).toBeNull()
    expect(neutral.trace.flow.source).toBe('row-major')
    expect(neutral.trace.flow.reason).toBe('competing column')

    const medical = analyzeTextLayout({
      blocks,
      mode: 'geometric',
      imageWidth: 1000,
      imageHeight: 600,
    })

    expect(medical.decisionTrace?.flow.source).toBe('tilted-flow')
    expect(medical.decisionTrace?.flow.bodyReplay?.accepted).toBe(true)
  })
})
