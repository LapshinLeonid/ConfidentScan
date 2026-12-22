import { describe, expect, it } from 'vitest'

import { analyzeTextLayout } from '@/application/services/TextLayoutAnalyzer.ts'
import {
  horizontalGap,
  projectedCenterY,
  unionBounds,
  verticalGap,
  verticalOverlapRatio,
} from '@confidentscan/text-layout'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import type {
  OCRNativeBlock,
  OCRNativeLine,
  OCRNativeParagraph,
  OCRNativeStructure,
} from '@confidentscan/ocr-core'

/** Build a text block with the given box and text. */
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
 * Build a tilted text block from the left end of its baseline.
 *
 * The block starts at `x`/`y` (the center of its left edge), runs `length`
 * pixels along a baseline tilted by `angle` radians and is `thickness` pixels
 * thick across it. The axis-aligned bounding box that an engine would report is
 * derived from that oriented geometry, so the block carries both the inflated
 * box and the rotation, exactly like a real slanted line.
 */
function tiltedBlock(
  id: string,
  text: string,
  x: number,
  y: number,
  length: number,
  thickness: number,
  angle: number,
): TextBlock {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const width = length * Math.abs(cos) + thickness * Math.abs(sin)
  const height = length * Math.abs(sin) + thickness * Math.abs(cos)
  const centerX = x + (length / 2) * cos
  const centerY = y + (length / 2) * sin

  return {
    id,
    text,
    confidence: 90,
    bounds: { x: centerX - width / 2, y: centerY - height / 2, width, height },
    rotation: { angle, length, thickness },
  }
}

/** Build a native Tesseract line with the given box and text. */
function nativeLine(
  id: string,
  text: string,
  x: number,
  y: number,
  width: number,
  height: number,
  order = 0,
): OCRNativeLine {
  return { id, text, order, confidence: 90, bounds: { x, y, width, height } }
}

/** Build a native Tesseract paragraph from its lines. */
function nativeParagraph(
  id: string,
  lines: readonly OCRNativeLine[],
  order = 0,
): OCRNativeParagraph {
  return {
    id,
    text: lines.map((line) => line.text).join('\n'),
    order,
    confidence: 90,
    bounds: unionBounds(lines.map((line) => line.bounds)),
    lines,
  }
}

/** Build a native Tesseract block from its paragraphs. */
function nativeBlock(
  id: string,
  paragraphs: readonly OCRNativeParagraph[],
  order = 0,
): OCRNativeBlock {
  return {
    id,
    text: paragraphs.map((paragraph) => paragraph.text).join('\n'),
    order,
    confidence: 90,
    bounds: unionBounds(paragraphs.map((paragraph) => paragraph.bounds)),
    paragraphs,
  }
}

/** Wrap native blocks into a native structure. */
function nativeStructure(blocks: readonly OCRNativeBlock[]): OCRNativeStructure {
  return { blocks }
}

describe('analyzeTextLayout', () => {
  it('returns empty collections for an empty document', () => {
    const result = analyzeTextLayout({ blocks: [] })

    expect(result.lines).toEqual([])
    expect(result.paragraphs).toEqual([])
    expect(result.headings).toEqual([])
    expect(result.captions).toEqual([])
    expect(result.lineGaps).toEqual([])
  })

  it('keeps a single block as one line and one paragraph', () => {
    const result = analyzeTextLayout({ blocks: [block('b1', 'Пациент', 10, 10, 60, 12)] })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('Пациент')
    expect(result.lines[0]?.order).toBe(0)
    expect(result.lines[0]?.blocks).toHaveLength(1)
    expect(result.paragraphs).toHaveLength(1)
    expect(result.paragraphs[0]?.text).toBe('Пациент')
    expect(result.paragraphs[0]?.lines).toHaveLength(1)
  })

  it('skips blocks without coordinates instead of fabricating a box', () => {
    const located = block('b1', 'Пациент', 10, 10, 60, 12)
    const withoutBounds: TextBlock = { id: 'b2', text: 'без координат' }

    const result = analyzeTextLayout({ blocks: [located, withoutBounds] })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('Пациент')
    expect(result.lines[0]?.blocks.map((item) => item.id)).toEqual(['b1'])
  })

  it('groups side-by-side blocks into a single line in left-to-right order', () => {
    const result = analyzeTextLayout({
      blocks: [block('right', 'Петров', 70, 10, 60, 12), block('left', 'Иван', 10, 11, 50, 12)],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('Иван Петров')
    expect(result.lines[0]?.blocks.map((item) => item.id)).toEqual(['left', 'right'])
    expect(result.lines[0]?.bounds).toEqual({ x: 10, y: 10, width: 120, height: 13 })
  })

  it('tolerates small vertical deviations when grouping a line', () => {
    const result = analyzeTextLayout({
      blocks: [block('a', 'Анамнез', 10, 10, 60, 14), block('b', 'заболевания', 80, 14, 80, 14)],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('Анамнез заболевания')
  })

  it('keeps a single line whole when a word sits between two neighbours', () => {
    // `отчество` has a draft on its left (`Фамилия, имя,`) and a nearer one on
    // its right (`(при`). It must join the line on its left, otherwise the
    // caption is split across two lines and stops being recognized as one.
    const result = analyzeTextLayout({
      blocks: [
        block('w1', 'Фамилия,', 10, 10, 90, 12),
        block('w2', 'имя,', 110, 12, 40, 10),
        block('w3', 'отчество', 160, 12, 90, 10),
        block('w4', '(при', 255, 11, 40, 12),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual(['Фамилия, имя, отчество', '(при'])
  })

  it('separates blocks with a large horizontal gap into different lines', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('left', 'Левая колонка', 10, 10, 120, 14),
        block('right', 'Правая колонка', 400, 10, 120, 14),
      ],
    })

    expect(result.lines).toHaveLength(2)
    expect(result.lines.map((line) => line.text)).toEqual(['Левая колонка', 'Правая колонка'])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1])
  })

  it('orders lines top to bottom', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('bottom', 'Вторая строка', 10, 40, 100, 12),
        block('top', 'Первая строка', 10, 10, 100, 12),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual(['Первая строка', 'Вторая строка'])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1])
  })

  it('reads a visual row left to right before the next row', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('r1', 'Право', 400, 10, 60, 12),
        block('l1', 'Лево', 10, 10, 60, 12),
        block('l2', 'Низ', 10, 40, 60, 12),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual(['Лево', 'Право', 'Низ'])
  })

  it('merges tightly spaced lines into a single paragraph', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('l1', 'Первая строка', 10, 10, 100, 12),
        block('l2', 'Вторая строка', 10, 28, 100, 12),
        block('l3', 'Третья строка', 10, 46, 100, 12),
      ],
    })

    expect(result.lines).toHaveLength(3)
    expect(result.paragraphs).toHaveLength(1)
    expect(result.paragraphs[0]?.text).toBe('Первая строка\nВторая строка\nТретья строка')
    expect(result.paragraphs[0]?.lines).toHaveLength(3)
  })

  it('starts a new paragraph when the vertical gap is large', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('l1', 'Первый абзац', 10, 10, 100, 12),
        block('l2', 'Второй абзац', 10, 60, 100, 12),
      ],
    })

    expect(result.paragraphs).toHaveLength(2)
    expect(result.paragraphs.map((paragraph) => paragraph.order)).toEqual([0, 1])
  })

  it('does not merge lines from different columns into one paragraph', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('a1', 'Колонка А', 10, 10, 100, 12),
        block('a2', 'Колонка А2', 10, 28, 100, 12),
        block('b1', 'Колонка Б', 400, 10, 100, 12),
        block('b2', 'Колонка Б2', 400, 28, 100, 12),
      ],
    })

    expect(result.paragraphs).toHaveLength(2)
    expect(result.paragraphs[0]?.lines.map((line) => line.text)).toEqual([
      'Колонка А',
      'Колонка А2',
    ])
    expect(result.paragraphs[1]?.lines.map((line) => line.text)).toEqual([
      'Колонка Б',
      'Колонка Б2',
    ])
  })

  it('starts a new paragraph when the indentation changes', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('l1', 'Первая строка', 10, 10, 100, 12),
        block('l2', 'Значение с отступом', 70, 28, 100, 12),
      ],
    })

    expect(result.paragraphs).toHaveLength(2)
    expect(result.paragraphs[0]?.lines.map((line) => line.text)).toEqual(['Первая строка'])
    expect(result.paragraphs[1]?.lines.map((line) => line.text)).toEqual(['Значение с отступом'])
  })

  it('starts a new paragraph when a line is clearly taller than its neighbour', () => {
    const result = analyzeTextLayout(
      {
        blocks: [
          block('l1', 'Тело документа', 10, 10, 100, 12),
          block('l2', 'Крупная подпись', 10, 24, 100, 20),
        ],
      },
      { headingHeightRatio: 100 },
    )

    expect(result.paragraphs).toHaveLength(2)
  })

  it('starts a new paragraph at a heading inside a run of lines', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('l1', 'Первая строка', 10, 10, 120, 12),
        block('l2', 'Анамнез заболевания', 10, 28, 120, 12),
        block('l3', 'Пациент болеет.', 10, 46, 120, 12),
      ],
    })

    expect(result.paragraphs.map((paragraph) => paragraph.text)).toEqual([
      'Первая строка',
      'Анамнез заболевания',
      'Пациент болеет.',
    ])
  })

  it('starts a new paragraph at a field label inside a run of lines', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('l1', 'Предыдущее значение', 10, 10, 120, 12),
        block('l2', 'Пол:', 10, 28, 120, 12),
        block('l3', 'мужской', 10, 46, 120, 12),
      ],
    })

    expect(result.paragraphs.map((paragraph) => paragraph.text)).toEqual([
      'Предыдущее значение',
      'Пол:',
      'мужской',
    ])
  })

  it('honours the paragraph indent and height overrides', () => {
    const blocks = [
      block('l1', 'Первая строка', 10, 10, 100, 12),
      block('l2', 'Вторая строка', 16, 28, 100, 12),
    ]

    // A tolerance of zero rejects even the small six-pixel indentation drift.
    expect(analyzeTextLayout({ blocks }, { maxParagraphIndentRatio: 0 }).paragraphs).toHaveLength(2)
    // The default tolerance accepts it.
    expect(analyzeTextLayout({ blocks }).paragraphs).toHaveLength(1)
  })

  it('tolerates overlapping block coordinates', () => {
    const result = analyzeTextLayout({
      blocks: [block('a', 'Диагноз', 10, 10, 60, 14), block('b', 'основной', 55, 9, 60, 15)],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('Диагноз основной')
  })

  it('does not pull a word into a line whose tall tilted box merely overlaps it', () => {
    // The wide box spans 50 px because of the tilt, so it vertically covers the
    // word below it, yet their centers are far apart: only the center distance
    // must decide, not the overlap.
    const result = analyzeTextLayout({
      blocks: [
        block('wide', 'длинная наклонная строка', 10, 100, 1100, 50),
        block('word', 'слово', 20, 140, 60, 20),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual(['длинная наклонная строка', 'слово'])
  })

  it('measures a tilted block by its oriented thickness, not the bounding box', () => {
    // The bounding box is 60 px tall because of the tilt, but the real line is
    // only 22 px thick across its baseline. The reported line height must be
    // the thickness, so a tilted line is not mistaken for a multi-line block.
    const tilted: TextBlock = {
      id: 'tilted',
      text: 'наклонная строка',
      confidence: 90,
      bounds: { x: 10, y: 100, width: 600, height: 60 },
      rotation: { angle: 0.1, length: 600, thickness: 22 },
    }

    const result = analyzeTextLayout({ blocks: [tilted] })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.bounds.height).toBeCloseTo(22)
  })

  it('groups a tilted block with a level block on the same visual line', () => {
    // The tilted block's bounding box reaches down to the level block, but
    // their oriented centers coincide, so they belong to one line.
    const tilted: TextBlock = {
      id: 'tilted',
      text: 'наклонная',
      confidence: 90,
      bounds: { x: 10, y: 100, width: 600, height: 60 },
      rotation: { angle: 0.1, length: 600, thickness: 22 },
    }

    const result = analyzeTextLayout({
      blocks: [tilted, block('level', 'строка', 620, 120, 80, 20)],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('наклонная строка')
  })

  it('falls back to the bounding box when the thickness is not positive', () => {
    const degenerate: TextBlock = {
      id: 'degenerate',
      text: 'текст',
      confidence: 90,
      bounds: { x: 10, y: 100, width: 60, height: 20 },
      rotation: { angle: 0.1, length: 60, thickness: 0 },
    }

    const result = analyzeTextLayout({ blocks: [degenerate] })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.bounds.height).toBeCloseTo(20)
  })

  it('orders a tilted heading before the long line under it', () => {
    // The long line is tilted up to the right, so its inflated bounding-box
    // center sits above the short heading even though the heading is the line
    // that comes first along the shared left edge. Projecting both centers onto
    // the left edge recovers the reading order.
    const heading = tiltedBlock('head', 'Анамнез заболевания', 20, 200, 250, 14, -0.2)
    const long = tiltedBlock(
      'long',
      'Пациент болеет в течение пяти лет подряд.',
      20,
      230,
      900,
      14,
      -0.2,
    )

    const result = analyzeTextLayout({ blocks: [long, heading], imageWidth: 1000 })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания',
      'Пациент болеет в течение пяти лет подряд.',
    ])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1])
  })

  it('orders a tilted flow for positive, negative and zero slopes at any scale', () => {
    for (const angle of [-0.2, 0, 0.2]) {
      for (const scale of [1, 2]) {
        const value = (input: number): number => input * scale
        const heading = tiltedBlock(
          'head',
          'Анамнез заболевания',
          value(20),
          value(200),
          value(250),
          value(14),
          angle,
        )
        const long = tiltedBlock(
          'long',
          'Пациент болеет в течение пяти лет подряд.',
          value(20),
          value(230),
          value(900),
          value(14),
          angle,
        )

        const result = analyzeTextLayout({
          blocks: [long, heading],
          imageWidth: value(1000),
        })

        expect(result.lines.map((line) => line.text)).toEqual([
          'Анамнез заболевания',
          'Пациент болеет в течение пяти лет подряд.',
        ])
      }
    }
  })

  it('keeps the previous ordering when the caller passes no image width', () => {
    const heading = tiltedBlock('head', 'Анамнез заболевания', 20, 200, 250, 14, -0.2)
    const long = tiltedBlock(
      'long',
      'Пациент болеет в течение пяти лет подряд.',
      20,
      230,
      900,
      14,
      -0.2,
    )

    const result = analyzeTextLayout({ blocks: [heading, long] })

    // Without the raster width the tilted flow cannot be recognised, so the
    // inflated bounding boxes decide and the long line comes first.
    expect(result.lines.map((line) => line.text)).toEqual([
      'Пациент болеет в течение пяти лет подряд.',
      'Анамнез заболевания',
    ])
  })

  it('corrects a tilted column that has an indented continuation line', () => {
    // Only two long rotated lines are present and one of them is indented, so
    // the reference must stay on the margin: the lower median keeps it there,
    // while an upper median would jump to the indented edge and drop the flow.
    const heading = tiltedBlock('head', 'Анамнез заболевания', 20, 200, 250, 14, -0.2)
    const long = tiltedBlock(
      'long',
      'Пациент болеет в течение пяти лет подряд.',
      20,
      230,
      900,
      14,
      -0.2,
    )
    const indented = tiltedBlock(
      'indent',
      'Продолжение предложения на второй строке.',
      120,
      260,
      700,
      14,
      -0.2,
    )

    const result = analyzeTextLayout({ blocks: [indented, long, heading], imageWidth: 1000 })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания',
      'Пациент болеет в течение пяти лет подряд.',
      'Продолжение предложения на второй строке.',
    ])
  })

  it('keeps the row-major ordering of a tilted two-column page', () => {
    const left = (id: string, text: string, y: number): TextBlock =>
      tiltedBlock(id, text, 20, y, 400, 14, -0.15)
    const right = (id: string, text: string, y: number): TextBlock =>
      tiltedBlock(id, text, 620, y, 400, 14, -0.15)

    const result = analyzeTextLayout({
      blocks: [
        left('l1', 'Левая колонка первая', 200),
        left('l2', 'Левая колонка вторая', 230),
        right('r1', 'Правая колонка первая', 200),
        right('r2', 'Правая колонка вторая', 230),
      ],
      imageWidth: 1000,
    })

    // A competing second column disables the tilted-flow correction, so the
    // rows are still read left to right.
    expect(result.lines.map((line) => line.text)).toEqual([
      'Левая колонка первая',
      'Правая колонка первая',
      'Левая колонка вторая',
      'Правая колонка вторая',
    ])
  })

  it('keeps the row-major ordering of an unbalanced tilted two-column page', () => {
    // The left column is longer than the right one, so the second column is
    // only a fraction of the rotated lines. It must still disable the
    // tilted-flow correction, otherwise the shorter column is projected
    // differently and jumps ahead of the left one.
    const left = (id: string, text: string, y: number): TextBlock =>
      tiltedBlock(id, text, 20, y, 400, 14, -0.15)
    const right = (id: string, text: string, y: number): TextBlock =>
      tiltedBlock(id, text, 620, y, 400, 14, -0.15)

    const blocks = [
      left('l1', 'Левая колонка первая', 200),
      left('l2', 'Левая колонка вторая', 230),
      left('l3', 'Левая колонка третья', 260),
      right('r1', 'Правая колонка первая', 200),
      right('r2', 'Правая колонка вторая', 230),
    ]

    const result = analyzeTextLayout({ blocks, imageWidth: 1000 })
    const base = analyzeTextLayout({ blocks })

    expect(result.lines.map((line) => line.text)).toEqual(base.lines.map((line) => line.text))
    expect(result.lines.map((line) => line.text)).toEqual([
      'Левая колонка первая',
      'Правая колонка первая',
      'Левая колонка вторая',
      'Правая колонка вторая',
      'Левая колонка третья',
    ])
  })

  it('keeps the row-major ordering when the shorter column is on the left', () => {
    const left = (id: string, text: string, y: number): TextBlock =>
      tiltedBlock(id, text, 20, y, 400, 14, -0.15)
    const right = (id: string, text: string, y: number): TextBlock =>
      tiltedBlock(id, text, 620, y, 400, 14, -0.15)

    const blocks = [
      left('l1', 'Левая колонка первая', 200),
      left('l2', 'Левая колонка вторая', 230),
      right('r1', 'Правая колонка первая', 200),
      right('r2', 'Правая колонка вторая', 230),
      right('r3', 'Правая колонка третья', 260),
    ]

    const result = analyzeTextLayout({ blocks, imageWidth: 1000 })
    const base = analyzeTextLayout({ blocks })

    expect(result.lines.map((line) => line.text)).toEqual(base.lines.map((line) => line.text))
  })

  it('still corrects a tilted single column that has one block at the page edge', () => {
    // A lone block far to the right (a stamp) is not a second column, so the
    // tilted-flow correction must still apply to the main column.
    const heading = tiltedBlock('head', 'Анамнез заболевания', 20, 200, 250, 14, -0.2)
    const long = tiltedBlock(
      'long',
      'Пациент болеет в течение пяти лет подряд.',
      20,
      230,
      900,
      14,
      -0.2,
    )
    const stamp = tiltedBlock('stamp', 'М.П.', 900, 600, 60, 14, -0.2)

    const result = analyzeTextLayout({ blocks: [long, heading, stamp], imageWidth: 1000 })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания',
      'Пациент болеет в течение пяти лет подряд.',
      'М.П.',
    ])
  })

  it('separates two overlapping full blocks with close centers into different lines', () => {
    // Two long blocks overlap almost completely in X, so they cannot be two
    // words of one line even though their centers are within the vertical
    // tolerance.
    const result = analyzeTextLayout({
      blocks: [
        block('a', 'Заключительный клинический диагноз', 20, 194, 900, 12),
        block('b', 'Анамнез заболевания', 20, 196, 250, 12),
      ],
    })

    expect(result.lines).toHaveLength(2)
    expect(result.lines.map((line) => line.text)).toEqual([
      'Заключительный клинический диагноз',
      'Анамнез заболевания',
    ])
  })

  it('keeps adjacent words of one line together when they only touch', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('w1', 'Анамнез', 10, 10, 100, 12),
        block('w2', 'заболевания', 108, 10, 160, 12),
      ],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('Анамнез заболевания')
  })

  it('keeps a near-duplicate block on the same line instead of splitting it', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('a', 'Анамнез заболевания', 10, 10, 250, 12),
        block('b', 'Анамнез заболевания', 11, 10.5, 249, 12),
      ],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.blocks.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('keeps a homoglyph near-duplicate on the same line through the medical normalization', () => {
    // The two texts differ only by a Latin homoglyph that the medical OCR
    // normalization folds onto the Cyrillic letter, so the medical configuration
    // of the neutral grouping still treats the pair as one recognized line. A
    // neutral consumer without that folding would keep them apart.
    const result = analyzeTextLayout({
      blocks: [
        block('a', 'Анамнез заболевания', 10, 10, 250, 12),
        block('b', 'Анамнeз заболевания', 11, 10.5, 249, 12),
      ],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.blocks.map((item) => item.id)).toEqual(['a', 'b'])
  })

  it('keeps same-row blocks of very different heights apart when their centers differ', () => {
    // The short block sits inside the tall one, so their boxes overlap fully,
    // yet their centers are far apart because of the height difference. This
    // pins the intended behavior on a non-tilted document: the center distance
    // decides, so the pair is no longer joined by the old overlap rule.
    const result = analyzeTextLayout({
      blocks: [
        block('tall', 'Крупный заголовок строки', 10, 10, 300, 40),
        block('short', 'мелкий', 20, 40, 60, 10),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual(['Крупный заголовок строки', 'мелкий'])
  })

  it('computes the gaps between consecutive lines', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('l1', 'Первая', 10, 10, 100, 12),
        block('l2', 'Вторая', 10, 40, 100, 12),
        block('l3', 'Третья', 10, 62, 100, 12),
      ],
    })

    expect(result.lineGaps).toEqual([18, 10])
  })

  it('flags a taller line as a potential heading', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('body', 'Обычный текст', 10, 40, 200, 12),
        block('heading', 'Анамнез заболевания', 10, 10, 220, 22),
      ],
    })

    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Анамнез заболевания'])
    expect(result.headings[0]?.order).toBe(0)
  })

  it('flags a short trailing-colon label as a potential heading', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('body', 'Обычный текст строки', 10, 10, 200, 12),
        block('label', 'Диагноз:', 10, 40, 80, 12),
      ],
    })

    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Диагноз:'])
  })

  it('flags a standalone section heading kept at the body height without a colon', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('heading', 'Анамнез заболевания', 10, 10, 220, 12),
        block('body', 'Пациент болеет в течение 5 лет.', 10, 34, 300, 12),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])
    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Анамнез заболевания'])
    expect(result.headings[0]?.order).toBe(0)
  })

  it('keeps a section heading on its own line when it sits next to the body', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('heading', 'Анамнез заболевания', 10, 10, 220, 12),
        block('body', 'Пациент болеет.', 10, 24, 200, 12),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания',
      'Пациент болеет.',
    ])
    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Анамнез заболевания'])
  })

  it('keeps a wrapped multi-line heading as separate lines', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('h1', 'Количество дней нахождения', 10, 10, 240, 12),
        block('h2', 'в медицинской организации', 10, 28, 240, 12),
        block('value', '45', 10, 46, 30, 12),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Количество дней нахождения',
      'в медицинской организации',
      '45',
    ])
  })

  it('does not flag a body line that merely starts with a caption word', () => {
    const result = analyzeTextLayout({
      blocks: [block('body', 'Анамнез заболевания длится пять лет.', 10, 10, 300, 12)],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.headings).toEqual([])
  })

  it('does not flag a heading merged with adjacent text as a heading candidate', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('merged', 'Анамнез заболевания Название-Района', 10, 10, 300, 12),
        block('body', 'Пациент болеет.', 10, 34, 200, 12),
      ],
    })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания Название-Района',
      'Пациент болеет.',
    ])
    expect(result.headings).toEqual([])
  })

  it('flags a small short line as a potential caption', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('body1', 'Основной текст документа', 10, 10, 200, 20),
        block('body2', 'Продолжение текста', 10, 40, 200, 20),
        block('caption', 'Рис. 1', 10, 70, 60, 10),
      ],
    })

    expect(result.captions.map((candidate) => candidate.text)).toEqual(['Рис. 1'])
  })

  it('does not flag ordinary body lines as headings or captions', () => {
    const result = analyzeTextLayout({
      blocks: [
        block('l1', 'Первая строка текста', 10, 10, 200, 12),
        block('l2', 'Вторая строка текста', 10, 28, 200, 12),
      ],
    })

    expect(result.headings).toEqual([])
    expect(result.captions).toEqual([])
  })

  it('accepts threshold overrides', () => {
    const result = analyzeTextLayout(
      {
        blocks: [block('l1', 'Первая', 10, 10, 100, 12), block('l2', 'Вторая', 10, 40, 100, 12)],
      },
      { maxParagraphGapRatio: 10 },
    )

    expect(result.paragraphs).toHaveLength(1)
  })

  it('ignores empty text when building line text', () => {
    const result = analyzeTextLayout({
      blocks: [block('empty', '   ', 10, 10, 20, 12), block('text', 'Диагноз', 40, 10, 60, 12)],
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.text).toBe('Диагноз')
  })
})

describe('analyzeTextLayout in tesseract mode', () => {
  it('builds lines and paragraphs from the native structure and attaches the blocks', () => {
    const first = nativeLine('nl1', 'Первая строка', 10, 10, 200, 12, 0)
    const second = nativeLine('nl2', 'Вторая строка', 10, 40, 200, 12, 1)
    const structure = nativeStructure([
      nativeBlock('nb1', [nativeParagraph('np1', [first, second])]),
    ])

    const result = analyzeTextLayout({
      blocks: [
        block('w1', 'Первая', 10, 10, 50, 12),
        block('w2', 'строка', 65, 10, 60, 12),
        block('w3', 'Вторая', 10, 40, 50, 12),
        block('w4', 'строка', 65, 40, 60, 12),
      ],
      mode: 'tesseract',
      nativeStructure: structure,
    })

    expect(result.lines.map((line) => line.text)).toEqual(['Первая строка', 'Вторая строка'])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1])
    expect(result.lines[0]?.bounds).toEqual({ x: 10, y: 10, width: 200, height: 12 })
    expect(result.lines[0]?.blocks.map((item) => item.id)).toEqual(['w1', 'w2'])
    expect(result.lines[1]?.blocks.map((item) => item.id)).toEqual(['w3', 'w4'])
    expect(result.paragraphs).toHaveLength(1)
    expect(result.paragraphs[0]?.text).toBe('Первая строка\nВторая строка')
    expect(result.paragraphs[0]?.lines.map((line) => line.text)).toEqual([
      'Первая строка',
      'Вторая строка',
    ])
    expect(result.lineGaps).toEqual([18])
  })

  it('preserves the native reading order even when it differs from the geometric order', () => {
    const right = nativeLine('nr', 'Правая колонка', 400, 10, 100, 12, 0)
    const left = nativeLine('nl', 'Левая колонка', 10, 10, 100, 12, 1)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [right, left])])])

    const result = analyzeTextLayout({ blocks: [], mode: 'tesseract', nativeStructure: structure })

    expect(result.lines.map((line) => line.text)).toEqual(['Правая колонка', 'Левая колонка'])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1])
    expect(result.paragraphs[0]?.lines.map((line) => line.text)).toEqual([
      'Правая колонка',
      'Левая колонка',
    ])
  })

  it('falls back to the geometric layout when the native structure is absent', () => {
    const blocks = [block('l1', 'Первая', 10, 10, 100, 12), block('l2', 'Вторая', 10, 40, 100, 12)]

    const fallback = analyzeTextLayout({ blocks, mode: 'tesseract' })
    const geometric = analyzeTextLayout({ blocks })

    expect(fallback).toEqual(geometric)
  })

  it('falls back to the geometric layout when the native structure has no lines', () => {
    const blocks = [block('l1', 'Первая', 10, 10, 100, 12)]

    const result = analyzeTextLayout({
      blocks,
      mode: 'tesseract',
      nativeStructure: { blocks: [] },
    })

    expect(result.lines.map((line) => line.text)).toEqual(['Первая'])
  })

  it('keeps an empty block list for a native line without words', () => {
    const withWords = nativeLine('n1', 'Слова', 10, 10, 100, 12, 0)
    const withoutWords = nativeLine('n2', 'Без слов', 10, 40, 100, 12, 1)
    const structure = nativeStructure([
      nativeBlock('nb', [nativeParagraph('np', [withWords, withoutWords])]),
    ])

    const result = analyzeTextLayout({
      blocks: [block('w', 'Слова', 10, 10, 100, 12)],
      mode: 'tesseract',
      nativeStructure: structure,
    })

    expect(result.lines[0]?.blocks.map((item) => item.id)).toEqual(['w'])
    expect(result.lines[1]?.blocks).toEqual([])
  })

  it('skips a native paragraph without lines', () => {
    const line = nativeLine('n1', 'Текст', 10, 10, 100, 12, 1)
    const structure = nativeStructure([
      nativeBlock('nb', [nativeParagraph('np0', [], 0), nativeParagraph('np1', [line], 1)]),
    ])

    const result = analyzeTextLayout({ blocks: [], mode: 'tesseract', nativeStructure: structure })

    expect(result.paragraphs).toHaveLength(1)
    expect(result.paragraphs[0]?.lines.map((item) => item.text)).toEqual(['Текст'])
  })

  it('flags heading and caption candidates with the same heuristics as the geometric mode', () => {
    const body = nativeLine('n-body', 'Обычный текст строки', 10, 10, 200, 12, 0)
    const heading = nativeLine('n-head', 'Анамнез заболевания', 10, 40, 220, 22, 1)
    const caption = nativeLine('n-cap', 'Рис. 1', 10, 70, 60, 10, 2)
    const structure = nativeStructure([
      nativeBlock('nb', [nativeParagraph('np', [body, heading, caption])]),
    ])

    const result = analyzeTextLayout({ blocks: [], mode: 'tesseract', nativeStructure: structure })

    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Анамнез заболевания'])
    expect(result.headings[0]?.order).toBe(1)
    expect(result.captions.map((candidate) => candidate.text)).toEqual(['Рис. 1'])
  })

  it('flags a standalone native section heading kept at the body height', () => {
    const heading = nativeLine('n-head', 'Анамнез заболевания', 10, 10, 220, 12, 0)
    const body = nativeLine('n-body', 'Пациент болеет в течение 5 лет.', 10, 34, 300, 12, 1)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [heading, body])])])

    const result = analyzeTextLayout({ blocks: [], mode: 'tesseract', nativeStructure: structure })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания',
      'Пациент болеет в течение 5 лет.',
    ])
    expect(result.headings.map((candidate) => candidate.text)).toEqual(['Анамнез заболевания'])
    expect(result.headings[0]?.order).toBe(0)
  })

  it('preserves the native line boundaries of a structure that merged a heading with text', () => {
    const merged = nativeLine('n-merged', 'Анамнез заболевания Ё В = zo', 10, 10, 300, 12, 0)
    const body = nativeLine('n-body', 'Пациент болеет.', 10, 34, 200, 12, 1)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [merged, body])])])

    const result = analyzeTextLayout({ blocks: [], mode: 'tesseract', nativeStructure: structure })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Анамнез заболевания Ё В = zo',
      'Пациент болеет.',
    ])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1])
  })

  it('handles degenerate native bounds without crashing', () => {
    const degenerate = nativeLine('n', 'Текст', 0, 0, 0, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [degenerate])])])

    const result = analyzeTextLayout({
      blocks: [block('w', 'Текст', 0, 0, 10, 12)],
      mode: 'tesseract',
      nativeStructure: structure,
    })

    expect(result.lines).toHaveLength(1)
    expect(result.lines[0]?.blocks).toEqual([])
    expect(result.lineGaps).toEqual([])
  })

  it('returns empty collections for an empty tesseract document', () => {
    const result = analyzeTextLayout({
      blocks: [],
      mode: 'tesseract',
      nativeStructure: { blocks: [] },
    })

    expect(result).toEqual({ lines: [], paragraphs: [], headings: [], captions: [], lineGaps: [] })
  })

  it('does not run the geometric region selector on the native path', () => {
    const line = nativeLine('nl', 'Текст', 10, 10, 100, 12, 0)
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', [line])])])

    const result = analyzeTextLayout({
      blocks: [block('w', 'Текст', 10, 10, 100, 12)],
      mode: 'tesseract',
      nativeStructure: structure,
      imageWidth: 1000,
      imageHeight: 600,
    })

    expect(result.regionSelection).toBeUndefined()
    expect(result.decisionTrace?.flow.source).toBe('native')
  })
})

describe('analyzeTextLayout source selection', () => {
  /**
   * Words of two adjacent native lines on a skewed page.
   *
   * The second word of the first line and the first word of the second line sit
   * at almost the same vertical center and close horizontally, which is exactly
   * the case where the geometric grouping merges words of two different lines.
   * Tesseract's native hierarchy keeps them apart.
   */
  const skewedBlocks = (): TextBlock[] => [
    block('w1', 'Гемодинамически', 0, 100, 90, 14),
    block('w2', 'значимых', 100, 118, 90, 14),
    block('w3', 'стенозов,', 0, 124, 90, 14),
    block('w4', 'НЕ', 100, 142, 90, 14),
  ]

  /** The native hierarchy that keeps the skewed words on their original lines. */
  const skewedNative = (): OCRNativeStructure =>
    nativeStructure([
      nativeBlock('nb', [
        nativeParagraph('np', [
          nativeLine('nl1', 'Гемодинамически значимых', 0, 100, 190, 32, 0),
          nativeLine('nl2', 'стенозов, НЕ', 0, 124, 190, 32, 1),
        ]),
      ]),
    ])

  it('prefers the native Tesseract segmentation when no mode is requested', () => {
    const blocks = skewedBlocks()
    const native = skewedNative()

    const geometric = analyzeTextLayout({ blocks, mode: 'geometric' })
    const result = analyzeTextLayout({ blocks, nativeStructure: native })
    const explicit = analyzeTextLayout({ blocks, mode: 'tesseract', nativeStructure: native })

    // The skewed words are regrouped across the native lines by the geometric
    // reconstruction: «значимых» leaves the first line and joins «стенозов,».
    expect(geometric.lines.map((line) => line.text)).toEqual([
      'Гемодинамически',
      'стенозов, значимых',
      'НЕ',
    ])

    // The default source keeps the native lines, exactly like the explicit
    // native mode.
    expect(result.lines.map((line) => line.text)).toEqual([
      'Гемодинамически значимых',
      'стенозов, НЕ',
    ])
    expect(result).toEqual(explicit)
  })

  it('keeps every word in its native line and preserves the reading order', () => {
    const result = analyzeTextLayout({ blocks: skewedBlocks(), nativeStructure: skewedNative() })

    // Composition of each native line.
    expect(result.lines.map((line) => line.text)).toEqual([
      'Гемодинамически значимых',
      'стенозов, НЕ',
    ])
    // No word crosses a line boundary and the order inside a line is kept.
    expect(result.lines.map((line) => line.blocks.map((item) => item.id))).toEqual([
      ['w1', 'w2'],
      ['w3', 'w4'],
    ])
    // The order of the native lines is preserved.
    expect(result.lines.map((line) => line.order)).toEqual([0, 1])
    expect(result.paragraphs[0]?.lines.map((line) => line.text)).toEqual([
      'Гемодинамически значимых',
      'стенозов, НЕ',
    ])
  })

  it('keeps the explicit geometric choice even when a native hierarchy is present', () => {
    const result = analyzeTextLayout({
      blocks: skewedBlocks(),
      mode: 'geometric',
      nativeStructure: skewedNative(),
    })

    expect(result.lines.map((line) => line.text)).toEqual([
      'Гемодинамически',
      'стенозов, значимых',
      'НЕ',
    ])
  })

  it('falls back to the geometric reconstruction when the native hierarchy is absent', () => {
    const blocks = skewedBlocks()

    expect(analyzeTextLayout({ blocks })).toEqual(analyzeTextLayout({ blocks, mode: 'geometric' }))
  })

  it('falls back to the geometric reconstruction when the native hierarchy has no lines', () => {
    const blocks = skewedBlocks()

    expect(analyzeTextLayout({ blocks, nativeStructure: { blocks: [] } })).toEqual(
      analyzeTextLayout({ blocks, mode: 'geometric' }),
    )
  })

  it('keeps the PaddleOCR geometric grouping unchanged without a native hierarchy', () => {
    const blocks = skewedBlocks()

    // An engine that reports no native hierarchy (PaddleOCR) keeps the previous
    // geometric grouping both by default and when the geometric mode is chosen.
    expect(analyzeTextLayout({ blocks })).toEqual(analyzeTextLayout({ blocks, mode: 'geometric' }))
  })
})

/**
 * Bounding boxes of the 51 blocks of the anonymized reference dump.
 *
 * Only the coordinates are stored: the recognized text is deliberately omitted
 * because the source document carries personal data. The block at position `i`
 * (1-based) is exposed to the tests as `dump-i`, mirroring the block numbering
 * of the dump.
 */
const OCR_DUMP_BOUNDS: ReadonlyArray<readonly [number, number, number, number]> = [
  [451.85, 60.89, 381.16, 34.16],
  [18.41, 119.67, 147.63, 21.67],
  [202.05, 115.08, 131.79, 27.4],
  [361.79, 98.72, 843.78, 43.36],
  [17.19, 122.09, 1197.18, 49.68],
  [17.59, 146.5, 1160.45, 45.81],
  [18.93, 180.11, 545.9, 34.17],
  [11.43, 196.59, 645.91, 41.83],
  [24.24, 220.73, 777.81, 39.76],
  [18.68, 248.24, 636.02, 32.05],
  [20.56, 275.67, 365.16, 29.03],
  [18.55, 308.81, 244.01, 24.38],
  [757.85, 298.31, 27.99, 35.38],
  [20.26, 323.32, 664.93, 38.54],
  [18.31, 353.24, 257.07, 29.43],
  [341.33, 351.24, 71.03, 25.46],
  [35.2, 365.72, 1039.48, 42.92],
  [19.94, 389.83, 1045.92, 41.93],
  [18.17, 428.43, 255.62, 29.15],
  [22.69, 441.8, 888.44, 42.26],
  [17.22, 472.46, 604.73, 29.43],
  [17.99, 501.89, 459.19, 23.29],
  [17.35, 525.18, 378.6, 28.24],
  [13.34, 542.37, 503.78, 32.59],
  [19.37, 570.64, 552.11, 23.52],
  [18.69, 594.16, 463.71, 23.4],
  [18.8, 617.56, 289.87, 19.03],
  [15.03, 636.59, 802.44, 34.17],
  [19.4, 660.35, 291.1, 29.94],
  [15.72, 679.94, 877.01, 36.57],
  [20.67, 716.51, 435.08, 20.36],
  [15.49, 736.87, 1212.85, 32.95],
  [20.06, 769.82, 316.94, 15.49],
  [15.75, 785.31, 1214.29, 33.38],
  [21.06, 818.69, 152.19, 17.13],
  [19.73, 835.82, 679.62, 29.05],
  [20.46, 864.87, 93.22, 16.5],
  [17.25, 881.37, 896.64, 35.23],
  [19.43, 916.61, 282.69, 29.69],
  [21.13, 940.32, 87.5, 24.71],
  [19.67, 964.28, 346.08, 29.53],
  [21.46, 1011.98, 223.82, 25.2],
  [15.04, 1021.24, 1215.96, 44.61],
  [21.66, 1065.86, 440.01, 14.9],
  [18.21, 1080.75, 1026.9, 29.73],
  [22.11, 1110.48, 752.77, 27.1],
  [19.36, 1120.18, 1211.64, 45.6],
  [22.79, 1157.94, 404.05, 28],
  [21.19, 1179.49, 533.66, 32.03],
  [168.23, 1229.88, 279.05, 24.95],
  [1136.81, 1249.51, 43.38, 24.98],
]

/** Build the dump blocks from their boxes, without any recognized text. */
function dumpBlocks(
  bounds: ReadonlyArray<readonly [number, number, number, number]> = OCR_DUMP_BOUNDS,
): TextBlock[] {
  return bounds.map(([x, y, width, height], index) => ({
    id: `dump-${index + 1}`,
    text: '',
    confidence: 90,
    bounds: { x, y, width, height },
  }))
}

describe('analyzeTextLayout on the reference OCR dump', () => {
  it('groups the 51 blocks into 47 lines and merges only the aligned rows', () => {
    // The dump is a tilted scan whose header rows are separated by wide
    // whitespace, so the horizontal tolerance is relaxed to isolate the
    // center-based grouping that this analysis is about. The default
    // horizontal-gap path on this dump is intentionally out of scope here: it
    // is covered by the "separates blocks with a large horizontal gap" test.
    const result = analyzeTextLayout({ blocks: dumpBlocks() }, { maxHorizontalGapRatio: 20 })

    const groups = result.lines.map((line) =>
      line.blocks.map((item) => Number(item.id.slice('dump-'.length))).sort((a, b) => a - b),
    )
    const merged = groups.filter((group) => group.length > 1)

    expect(result.lines).toHaveLength(47)
    expect(merged).toEqual([
      [2, 3, 4],
      [12, 13],
      [15, 16],
    ])
  })

  it('keeps the same grouping when the dump is scaled to a higher resolution', () => {
    // The nominal-height estimate derives its width cutoff from the median
    // block height, so scaling every coordinate by two must not change the
    // grouping: an absolute pixel cutoff would have excluded the narrow blocks.
    const doubled = OCR_DUMP_BOUNDS.map(
      ([x, y, width, height]) => [x * 2, y * 2, width * 2, height * 2] as const,
    )
    const result = analyzeTextLayout({ blocks: dumpBlocks(doubled) }, { maxHorizontalGapRatio: 20 })

    const merged = result.lines
      .map((line) =>
        line.blocks.map((item) => Number(item.id.slice('dump-'.length))).sort((a, b) => a - b),
      )
      .filter((group) => group.length > 1)

    expect(result.lines).toHaveLength(47)
    expect(merged).toEqual([
      [2, 3, 4],
      [12, 13],
      [15, 16],
    ])
  })

  it('keeps the "Анамнез заболевания" and "Доставлен в стационар" blocks apart', () => {
    const result = analyzeTextLayout({ blocks: dumpBlocks() })

    const lineOf = (id: string): number =>
      result.lines.findIndex((line) => line.blocks.some((item) => item.id === id))

    expect(lineOf('dump-42')).toBeGreaterThanOrEqual(0)
    expect(lineOf('dump-43')).toBeGreaterThanOrEqual(0)
    expect(lineOf('dump-42')).not.toBe(lineOf('dump-43'))
  })
})

describe('layout geometry helpers', () => {
  it('computes horizontal gaps', () => {
    expect(
      horizontalGap({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 0, width: 10, height: 10 }),
    ).toBe(10)
    expect(
      horizontalGap({ x: 0, y: 0, width: 10, height: 10 }, { x: 5, y: 0, width: 10, height: 10 }),
    ).toBe(0)
  })

  it('computes vertical gaps', () => {
    expect(
      verticalGap({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 25, width: 10, height: 10 }),
    ).toBe(15)
    expect(
      verticalGap({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 5, width: 10, height: 10 }),
    ).toBe(0)
  })

  it('computes the vertical overlap ratio', () => {
    expect(
      verticalOverlapRatio(
        { x: 0, y: 0, width: 10, height: 10 },
        { x: 0, y: 5, width: 10, height: 10 },
      ),
    ).toBe(0.5)
    expect(
      verticalOverlapRatio(
        { x: 0, y: 0, width: 10, height: 10 },
        { x: 0, y: 20, width: 10, height: 10 },
      ),
    ).toBe(0)
  })

  it('builds the union of several rectangles', () => {
    expect(
      unionBounds([
        { x: 0, y: 0, width: 10, height: 10 },
        { x: 20, y: 30, width: 10, height: 10 },
      ]),
    ).toEqual({ x: 0, y: 0, width: 30, height: 40 })
  })

  it('returns a zero rectangle for an empty union', () => {
    expect(unionBounds([])).toEqual({ x: 0, y: 0, width: 0, height: 0 })
  })

  it('projects a level block center onto the reference unchanged', () => {
    expect(projectedCenterY({ bounds: { x: 10, y: 20, width: 100, height: 12 } }, 500)).toBeCloseTo(
      26,
    )
  })

  it('projects a tilted block center along its baseline', () => {
    const block = {
      bounds: { x: 0, y: 0, width: 100, height: 10 },
      rotation: { angle: Math.PI / 4, length: 100, thickness: 10 },
    }

    // Moving the reference 50 px to the right of the center shifts the key down
    // by 50 px because the tangent of 45° is one.
    expect(projectedCenterY(block, 100)).toBeCloseTo(5 + 50)
  })

  it('falls back to the own center for a non-finite angle', () => {
    const block = {
      bounds: { x: 0, y: 0, width: 100, height: 10 },
      rotation: { angle: Number.POSITIVE_INFINITY, length: 100, thickness: 10 },
    }

    expect(projectedCenterY(block, 100)).toBeCloseTo(5)
  })
})

describe('analyzeTextLayout local body replay for a tilted single column', () => {
  /** A rotated header fragment in the upper interface, far from the body column. */
  function headerFragment(id: string, text: string, y: number, angle: number, scale: number) {
    return tiltedBlock(id, text, 620 * scale, y * scale, 400 * scale, 14 * scale, angle)
  }

  /** A rotated line of the main clinical column starting at the left margin. */
  function bodyLine(
    id: string,
    text: string,
    y: number,
    length: number,
    angle: number,
    scale: number,
  ) {
    return tiltedBlock(id, text, 20 * scale, y * scale, length * scale, 14 * scale, angle)
  }

  /** A synthetic page whose header adds two far rotated fragments to a tilted body. */
  function pageWithHeader(angle: number, scale: number): TextBlock[] {
    return [
      headerFragment('h1', 'Служебная строка первая', 100, angle, scale),
      headerFragment('h2', 'Служебная строка вторая', 130, angle, scale),
      bodyLine('p1', 'Сведения о пациенте', 200, 250, angle, scale),
      bodyLine('p2', 'Пациент поступил в отделение в тяжёлом состоянии.', 230, 900, angle, scale),
      bodyLine('d1', 'Заключительный диагноз', 290, 260, angle, scale),
      bodyLine('d2', 'Основное заболевание требует уточнения по данным.', 320, 850, angle, scale),
      bodyLine('m1', 'Анамнез заболевания', 380, 250, angle, scale),
      bodyLine('m2', 'Заболел остро несколько дней назад, лечился дома.', 410, 880, angle, scale),
    ]
  }

  /** Run the analysis with the raster dimensions a real caller provides. */
  function analyze(blocks: readonly TextBlock[], scale = 1) {
    return analyzeTextLayout({ blocks, imageWidth: 1000 * scale, imageHeight: 600 * scale })
  }

  it('reorders the body while keeping the header prefix and every block id', () => {
    const blocks = pageWithHeader(-0.05, 1)
    const result = analyze(blocks)

    // The header fragments keep their row-major order ahead of the body.
    expect(result.lines.map((line) => line.text)).toEqual([
      'Служебная строка первая',
      'Служебная строка вторая',
      'Сведения о пациенте',
      'Пациент поступил в отделение в тяжёлом состоянии.',
      'Заключительный диагноз',
      'Основное заболевание требует уточнения по данным.',
      'Анамнез заболевания',
      'Заболел остро несколько дней назад, лечился дома.',
    ])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1, 2, 3, 4, 5, 6, 7])

    const ids = result.lines.flatMap((line) => line.blocks.map((item) => item.id))
    expect([...ids].sort()).toEqual(blocks.map((item) => item.id).sort())
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('records the global rejection and the accepted body replay in the trace', () => {
    const result = analyze(pageWithHeader(-0.05, 1))
    const flow = result.decisionTrace?.flow

    expect(flow?.source).toBe('tilted-flow')
    expect(flow?.scope).toBe('body')
    expect(flow?.globalRejection?.reason).toBe('competing column')
    expect(flow?.bodyReplay).toMatchObject({
      accepted: true,
      anchorCount: 3,
      prefixLineCount: 2,
      bodyLineCount: 6,
    })
    expect(flow?.bodyReplay?.anchorBlockIds).toEqual(expect.arrayContaining(['p1', 'd1', 'm1']))
    expect(flow?.bodyReplay?.xRef).toBeCloseTo(flow?.xRef ?? 0)
  })

  it('reorders the body for positive and negative slopes at several scales', () => {
    for (const angle of [-0.05, 0.05]) {
      for (const scale of [1, 2, 0.8]) {
        const result = analyze(pageWithHeader(angle, scale), scale)

        expect(result.lines.map((line) => line.blocks.map((item) => item.id).join(','))).toEqual([
          'h1',
          'h2',
          'p1',
          'p2',
          'd1',
          'd2',
          'm1',
          'm2',
        ])
      }
    }
  })

  it('keeps the row-major ordering when the body itself has a competing column', () => {
    const blocks = [
      ...pageWithHeader(-0.05, 1),
      // A short second clinical column overlapping the body in Y.
      tiltedBlock('c1', 'Вторая колонка первая', 500, 230, 300, 14, -0.05),
      tiltedBlock('c2', 'Вторая колонка вторая', 500, 300, 300, 14, -0.05),
      tiltedBlock('c3', 'Вторая колонка третья', 500, 370, 300, 14, -0.05),
    ]

    const withDimensions = analyze(blocks)
    const withoutWidth = analyzeTextLayout({ blocks })

    expect(withDimensions.lines.map((line) => line.text)).toEqual(
      withoutWidth.lines.map((line) => line.text),
    )
    expect(withDimensions.decisionTrace?.flow.source).toBe('row-major')
    expect(withDimensions.decisionTrace?.flow.bodyReplay?.accepted).toBe(false)
    expect(withDimensions.decisionTrace?.flow.bodyReplay?.reason).toContain('competing column')
  })

  it('keeps the row-major ordering when no patient-info anchor exists', () => {
    const blocks = pageWithHeader(-0.05, 1).filter((block) => block.id !== 'p1')

    const result = analyze(blocks)

    expect(result.decisionTrace?.flow.source).toBe('row-major')
    expect(result.decisionTrace?.flow.bodyReplay?.reason).toContain('patient-info')
  })

  it('keeps the row-major ordering when only one distinct section anchor exists', () => {
    const blocks = pageWithHeader(-0.05, 1).filter(
      (block) => block.id !== 'd1' && block.id !== 'm1',
    )

    const result = analyze(blocks)

    expect(result.decisionTrace?.flow.source).toBe('row-major')
    expect(result.decisionTrace?.flow.bodyReplay?.reason).toContain('distinct section anchors')
  })

  it('keeps the row-major ordering when the boundary would cut a line', () => {
    // A tall level block that spans the proposed body boundary.
    const blocks = [
      ...pageWithHeader(-0.05, 1),
      block('span', 'Сквозной блок через всю область тела', 20, 150, 900, 200),
    ]

    const result = analyze(blocks)

    expect(result.decisionTrace?.flow.source).toBe('row-major')
    expect(result.decisionTrace?.flow.bodyReplay?.accepted).toBe(false)
    expect(result.decisionTrace?.flow.bodyReplay?.reason).toContain('anchor-line split rejected')
  })

  /**
   * A page whose header row slightly overlaps the patient-info row below it.
   *
   * The level header row reaches into the nominal body boundary one line height
   * above the `patientInfo` caption, so the boundary falls inside its box even
   * though the two rows are already distinct.
   */
  function pageWithOverlappingHeaderRow(): TextBlock[] {
    return [
      tiltedBlock('h1', 'Служебная строка первая', 620, 100, 400, 14, -0.05),
      tiltedBlock('h2', 'Служебная строка вторая', 620, 130, 400, 14, -0.05),
      block('q1', 'Предшествующая клиническая строка', 20, 175, 400, 20),
      tiltedBlock('p1', 'Сведения о пациенте', 20, 205, 250, 14, -0.05),
      tiltedBlock(
        'p2',
        'Пациент поступил в отделение в тяжёлом состоянии.',
        20,
        245,
        900,
        14,
        -0.05,
      ),
      tiltedBlock('d1', 'Заключительный диагноз', 20, 300, 260, 14, -0.05),
      tiltedBlock(
        'd2',
        'Основное заболевание требует уточнения по данным.',
        20,
        330,
        850,
        14,
        -0.05,
      ),
      tiltedBlock('m1', 'Анамнез заболевания', 20, 385, 250, 14, -0.05),
      tiltedBlock(
        'm2',
        'Заболел остро несколько дней назад, лечился дома.',
        20,
        415,
        880,
        14,
        -0.05,
      ),
    ]
  }

  it('splits the body at the anchor line when the nominal boundary cuts a row', () => {
    const blocks = pageWithOverlappingHeaderRow()
    const result = analyze(blocks)
    const flow = result.decisionTrace?.flow

    expect(flow?.source).toBe('tilted-flow')
    expect(flow?.scope).toBe('body')
    expect(flow?.bodyReplay?.accepted).toBe(true)
    expect(flow?.bodyReplay?.reason).toContain('anchor-line split')
    expect(flow?.bodyReplay?.prefixLineCount).toBe(3)
    expect(flow?.bodyReplay?.bodyLineCount).toBe(6)

    // The header keeps its row-major order and the body is reordered by the
    // projected flow, so every row is present exactly once in reading order.
    expect(result.lines.map((line) => line.blocks.map((item) => item.id).join(','))).toEqual([
      'h1',
      'h2',
      'q1',
      'p1',
      'p2',
      'd1',
      'd2',
      'm1',
      'm2',
    ])
    expect(result.lines.map((line) => line.order)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    const ids = result.lines.flatMap((line) => line.blocks.map((item) => item.id))
    expect([...ids].sort()).toEqual(blocks.map((item) => item.id).sort())
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('rejects the anchor-line split when another section anchor lies in the header', () => {
    const blocks = pageWithOverlappingHeaderRow().map((item) =>
      item.id === 'q1' ? { ...item, text: 'Заключительный диагноз' } : item,
    )

    const result = analyze(blocks)

    expect(result.decisionTrace?.flow.source).toBe('row-major')
    expect(result.decisionTrace?.flow.bodyReplay?.accepted).toBe(false)
    expect(result.decisionTrace?.flow.bodyReplay?.reason).toContain('another section anchor')
  })

  it('rejects the anchor-line split when the anchor line carries a foreign block', () => {
    const blocks = [...pageWithOverlappingHeaderRow(), block('frag', 'Примеч', 280, 196, 60, 14)]

    const result = analyze(blocks)

    expect(result.decisionTrace?.flow.source).toBe('row-major')
    expect(result.decisionTrace?.flow.bodyReplay?.accepted).toBe(false)
    expect(result.decisionTrace?.flow.bodyReplay?.reason).toContain('foreign blocks')
  })

  it('keeps the global tilted-flow correction when no competing column is present', () => {
    const blocks = pageWithHeader(-0.05, 1).filter((block) => !block.id.startsWith('h'))

    const result = analyze(blocks)

    expect(result.decisionTrace?.flow.source).toBe('tilted-flow')
    expect(result.decisionTrace?.flow.scope).toBeUndefined()
    expect(result.decisionTrace?.flow.bodyReplay).toBeUndefined()
  })

  it('does not replay a page without any rotated line', () => {
    const blocks = [
      block('h1', 'Служебная строка первая', 620, 100, 400, 14),
      block('h2', 'Служебная строка вторая', 620, 130, 400, 14),
      block('p1', 'Сведения о пациенте', 20, 200, 250, 14),
      block('d1', 'Заключительный диагноз', 20, 290, 260, 14),
    ]

    const result = analyze(blocks)

    expect(result.decisionTrace?.flow.source).toBe('row-major')
    expect(result.decisionTrace?.flow.reason).toBe('insufficient rotated lines')
    expect(result.decisionTrace?.flow.bodyReplay).toBeUndefined()
  })

  it('keeps the native hierarchy without a local replay', () => {
    const blocks = pageWithHeader(-0.05, 1)
    const nativeLines = blocks.map((item, index) =>
      nativeLine(
        item.id,
        item.text,
        item.bounds!.x,
        item.bounds!.y,
        item.bounds!.width,
        item.bounds!.height,
        index,
      ),
    )
    const structure = nativeStructure([nativeBlock('nb', [nativeParagraph('np', nativeLines)])])

    const result = analyzeTextLayout({
      blocks,
      mode: 'tesseract',
      nativeStructure: structure,
      imageWidth: 1000,
      imageHeight: 600,
    })

    expect(result.decisionTrace?.flow.source).toBe('native')
    expect(result.decisionTrace?.flow.bodyReplay).toBeUndefined()
  })

  it('attributes the anchor to the caption block, not the leftmost fragment', () => {
    // A merged line whose leftmost block is a plain fragment and whose caption
    // sits to its right: the anchor must name the caption block, not block 0.
    const blocks = [
      tiltedBlock('h1', 'Служебная строка первая', 620, 100, 400, 14, -0.05),
      tiltedBlock('h2', 'Служебная строка вторая', 620, 130, 400, 14, -0.05),
      block('frag', 'Примечание', 20, 200, 10, 14),
      block('p1', 'Сведения о пациенте', 32, 200, 247, 14),
      tiltedBlock(
        'p2',
        'Пациент поступил в отделение в тяжёлом состоянии.',
        20,
        245,
        900,
        14,
        -0.05,
      ),
      tiltedBlock('d1', 'Заключительный диагноз', 20, 300, 260, 14, -0.05),
      tiltedBlock(
        'm2',
        'Заболел остро несколько дней назад, лечился дома.',
        20,
        360,
        880,
        14,
        -0.05,
      ),
    ]

    const result = analyze(blocks)
    const anchorIds = result.decisionTrace?.flow.bodyReplay?.anchorBlockIds ?? []

    expect(anchorIds).toContain('p1')
    expect(anchorIds).not.toContain('frag')
  })
})
