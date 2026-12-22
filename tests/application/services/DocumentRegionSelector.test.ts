import { describe, expect, it } from 'vitest'
import { analyzeTextLayout } from '@/application/services/TextLayoutAnalyzer.ts'
import { selectDocumentRegions } from '@/application/services/DocumentRegionSelector.ts'
import type { BottomInterfaceBand } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

type Block = TextBlock & { readonly bounds: TextBounds }

function block(id: string, text: string, x: number, y: number, width: number): Block {
  return { id, text, bounds: { x, y, width, height: 16 }, confidence: 95 }
}

function documentBlocks(): Block[] {
  return [
    block('header', 'Сведения о пациенте:', 220, 130, 200),
    block('a', 'Длинная строка основного документа', 220, 160, 600),
    block('b', 'Другая длинная строка документа', 220, 190, 600),
    block('history', 'Анамнез заболевания', 220, 220, 200),
    block('c', 'Продолжение основного текста документа', 220, 250, 600),
    block('d', 'Время осмотра 18:45. Продолжение записи', 220, 280, 600),
    block('e', 'Последняя строка основного документа', 220, 310, 600),
  ]
}

function sidebarBlocks(): Block[] {
  return [
    block('side-a', 'Строка А', 30, 145, 90),
    block('side-b', 'Строка Б', 31, 185, 95),
    block('side-c', 'Строка В', 29, 225, 90),
    block('side-d', 'Строка Г', 30, 265, 95),
    block('side-e', 'Строка Д', 30, 305, 91),
  ]
}

/** Compact icon fragments sitting in the gutter right of the sidebar rows. */
function iconBlocks(): Block[] {
  return [
    block('icon-a', 'Ф', 130, 146, 14),
    block('icon-c', '☐', 132, 226, 14),
    block('icon-e', '•', 131, 306, 14),
  ]
}

const band: BottomInterfaceBand = {
  rasterWidth: 1000,
  rasterHeight: 900,
  xFrom: 150,
  xTo: 900,
  intercept: 325,
  slope: 0,
  sampleCount: 30,
  medianResidual: 0,
  maxResidual: 0,
  upperMedian: 200,
  lowerMedian: 30,
  window: { x: 100, y: 100, width: 800, height: 280 },
}

function select(blocks: readonly Block[], evidence?: BottomInterfaceBand) {
  return selectDocumentRegions(blocks, 1000, 900, 16, evidence)
}

describe('geometric document region selection', () => {
  it('excludes a repeated separate sidebar without mutating the raw blocks', () => {
    const main = documentBlocks()
    const side = sidebarBlocks()
    const raw = [...side, ...main]
    const before = structuredClone(raw)
    const result = select(raw)
    expect(result.blocks).toEqual(main)
    expect(result.diagnostics.sidebar).toBe('excluded')
    expect(result.diagnostics.excluded.map((item) => item.blockId)).toEqual(side.map((b) => b.id))
    expect(raw).toEqual(before)
    const layout = analyzeTextLayout({
      blocks: raw,
      mode: 'geometric',
      imageWidth: 1000,
      imageHeight: 900,
    })
    expect(layout.lines.flatMap((line) => line.blocks.map((b) => b.id))).not.toContain('side-a')
    expect(layout.regionSelection?.sidebar).toBe('excluded')
  })

  it('uses relative geometry under translation and scaling', () => {
    const raw = [...documentBlocks(), ...sidebarBlocks()]
    for (const factor of [0.5, 2]) {
      const blocks = raw.map((b) => ({
        ...b,
        bounds: {
          x: 70 + factor * b.bounds.x,
          y: 30 + factor * b.bounds.y,
          width: factor * b.bounds.width,
          height: factor * b.bounds.height,
        },
      }))
      const result = selectDocumentRegions(
        blocks,
        factor * 1000 + 100,
        factor * 900 + 60,
        16 * factor,
        undefined,
      )
      expect(result.diagnostics.sidebar).toBe('excluded')
      expect(result.blocks.map((b) => b.id)).toEqual(documentBlocks().map((b) => b.id))
    }
  })

  it('bypasses region selection for an available native hierarchy', () => {
    const blocks = [...documentBlocks(), ...sidebarBlocks()]
    const nativeLines = blocks.map((b, order) => ({ ...b, order, confidence: 95 }))
    const native = {
      id: 'native',
      text: nativeLines.map((b) => b.text).join('\n'),
      order: 0,
      confidence: 95,
      bounds: { x: 0, y: 100, width: 900, height: 300 },
    }
    const layout = analyzeTextLayout({
      blocks,
      mode: 'tesseract',
      imageWidth: 1000,
      imageHeight: 900,
      nativeStructure: {
        blocks: [{ ...native, paragraphs: [{ ...native, id: 'paragraph', lines: nativeLines }] }],
      },
      bottomInterfaceBand: band,
    })
    expect(layout.regionSelection).toBeUndefined()
    expect(layout.lines.map((line) => line.text)).toContain('Строка А')
  })

  it('preserves competing document columns', () => {
    const blocks = [
      ...documentBlocks().map((b) => ({ ...b, bounds: { ...b.bounds, x: 520, width: 390 } })),
      ...documentBlocks().map((b) => ({
        ...b,
        id: `left-${b.id}`,
        bounds: { ...b.bounds, x: 30, width: 390 },
      })),
    ]
    const result = select(blocks)
    expect(result.diagnostics.sidebar).toBe('ambiguous')
    expect(result.blocks).toEqual(blocks)
  })

  it('preserves aligned field labels, numeric values and markers', () => {
    for (const text of ['Давление:', '120', '•']) {
      const blocks = [
        ...documentBlocks(),
        ...sidebarBlocks().slice(0, 4),
        block('protected', text, 30, 305, 90),
      ]
      const result = select(blocks)
      expect(result.diagnostics.sidebar).toBe('ambiguous')
      expect(result.blocks).toEqual(blocks)
    }
  })

  it('preserves text crossing the proposed gutter and leaves an unsupported region ambiguous', () => {
    const raw = [
      ...documentBlocks(),
      ...sidebarBlocks(),
      block('crossing', 'Связная строка', 60, 205, 190),
    ]
    expect(select(raw).blocks).toEqual(raw)
    expect(select(raw).diagnostics.sidebar).toBe('ambiguous')
    const noHeadings = raw.filter((b) => b.id !== 'header' && b.id !== 'history')
    expect(select(noHeadings).blocks).toEqual(noHeadings)
  })

  it('excludes a clock group only with corroborating band evidence; keeps clinical time and date', () => {
    const clinicalTime = block('time', '07:35', 800, 265, 50)
    const clinicalDate = block('date', '12.06.2024', 750, 290, 100)
    const group = [
      block('panel-date', '03.01.2024', 730, 348, 95),
      block('clock', '18:05', 824, 329, 45),
      block('icon', '□', 875, 334, 15),
    ]
    const main = [...documentBlocks(), clinicalTime, clinicalDate]
    const blocks = [group[1]!, ...main, group[0]!, group[2]!]
    const result = select(blocks, band)
    expect(result.blocks).toEqual(main)
    expect(result.diagnostics.bottomPanel).toBe('excluded')
    expect(result.diagnostics.excluded.map((item) => item.blockId)).toEqual([
      'clock',
      'panel-date',
      'icon',
    ])
    expect(select(blocks).blocks).toEqual(blocks)
  })

  it('does not remove dates alone, low-confidence clocks, prose or blocks below the measurement window', () => {
    const date = block('date', '25.12.2024', 730, 345, 95)
    const clock = block('clock', '22:15', 824, 330, 45)
    for (const extras of [
      [date],
      [date, { ...clock, confidence: 60 }],
      [clock, block('number', '120', 750, 345, 60)],
      [date, clock, block('prose', 'Клиническая запись', 740, 350, 130)],
      [
        block('below-date', '25.12.2024', 730, 450, 95),
        block('below-clock', '22:15', 824, 450, 45),
      ],
    ]) {
      const blocks = [...documentBlocks(), ...extras]
      expect(select(blocks, band).blocks).toEqual(blocks)
    }
  })

  it('excludes a date and symbol group inside the band without a recognized clock', () => {
    const main = documentBlocks()
    const group = [
      block('panel-date', '03.01.2024', 730, 345, 95),
      block('icon', '□', 840, 340, 15),
    ]
    const raw = [...main, ...group]
    const before = structuredClone(raw)
    const result = select(raw, band)
    expect(result.blocks).toEqual(main)
    expect(result.diagnostics.bottomPanel).toBe('excluded')
    expect(result.diagnostics.bottomPanelReason).toBe(
      'confirmed band, date and symbol group and preceding body',
    )
    expect(result.diagnostics.excluded.map((item) => item.blockId)).toEqual(['panel-date', 'icon'])
    expect(raw).toEqual(before)
  })

  it('does not exclude a date anchor without independent symbol, calendar or body evidence', () => {
    const date = block('date', '25.12.2024', 730, 345, 95)
    const icon = block('icon', '□', 840, 340, 15)
    const cases: Block[][] = [
      // A date in clinical text above the band never becomes an anchor.
      [block('above-date', '25.12.2024', 730, 290, 95)],
      // A date without an interface symbol is not enough on its own.
      [date],
      // An arbitrary numeric fragment is not a symbolic corroboration.
      [date, block('number', '120', 800, 345, 60)],
      // A syntactically complete but calendar-invalid date is not a date.
      [block('bad-date', '32.13.2024', 730, 345, 95), icon],
      // An uncertain date anchor stays unresolved.
      [{ ...date, confidence: 60 }, icon],
      // A second complete date competes with the first one.
      [date, block('other-date', '01.02.2023', 820, 348, 90), icon],
      // A group carrying clinical prose is not a symbolic group.
      [date, icon, block('prose', 'Клиническая запись', 760, 350, 130)],
    ]
    for (const extras of cases) {
      const blocks = [...documentBlocks(), ...extras]
      expect(select(blocks, band).blocks).toEqual(blocks)
    }
    // Without a preceding long clinical body off the band the group is kept.
    const lonely = [date, icon]
    expect(select(lonely, band).blocks).toEqual(lonely)
    // Without a fitted raster band the date path cannot run at all.
    const withoutBand = [...documentBlocks(), date, icon]
    expect(select(withoutBand).blocks).toEqual(withoutBand)
  })

  it('leaves geometry unchanged without dimensions', () => {
    const blocks = [...documentBlocks(), ...sidebarBlocks()]
    expect(selectDocumentRegions(blocks, 1000, undefined, 16, band).blocks).toEqual(blocks)
    const layout = analyzeTextLayout({ blocks, mode: 'geometric' })
    expect(layout.lines.flatMap((line) => line.blocks.map((b) => b.id))).toContain('side-a')
  })

  it('removes repeated companion icons next to a confirmed sidebar without touching raw blocks', () => {
    const main = documentBlocks()
    const side = sidebarBlocks()
    const icons = iconBlocks()
    const raw = [...icons, ...side, ...main]
    const before = structuredClone(raw)
    const result = select(raw)
    expect(result.blocks).toEqual(main)
    expect(result.diagnostics.sidebar).toBe('excluded')
    expect(result.diagnostics.excluded.map((item) => item.blockId)).toEqual([
      ...side.map((b) => b.id),
      ...icons.map((b) => b.id),
    ])
    expect(result.diagnostics.sidebarReason).toContain('companion icons')
    expect(raw).toEqual(before)
    const layout = analyzeTextLayout({
      blocks: raw,
      mode: 'geometric',
      imageWidth: 1000,
      imageHeight: 900,
    })
    const visible = layout.lines.flatMap((line) => line.blocks.map((b) => b.id))
    expect(visible).not.toContain('icon-a')
    expect(visible).not.toContain('side-a')
  })

  it('keeps companion icons under translation and proportional scaling', () => {
    const raw = [...documentBlocks(), ...sidebarBlocks(), ...iconBlocks()]
    for (const factor of [0.5, 2]) {
      const blocks = raw.map((b) => ({
        ...b,
        bounds: {
          x: 70 + factor * b.bounds.x,
          y: 30 + factor * b.bounds.y,
          width: factor * b.bounds.width,
          height: factor * b.bounds.height,
        },
      }))
      const result = selectDocumentRegions(
        blocks,
        factor * 1000 + 100,
        factor * 900 + 60,
        16 * factor,
        undefined,
      )
      expect(result.diagnostics.sidebar).toBe('excluded')
      expect(result.blocks.map((b) => b.id)).toEqual(documentBlocks().map((b) => b.id))
      expect(result.diagnostics.sidebarReason).toContain('companion icons')
    }
  })

  it('does not remove a single isolated icon or a lone letter', () => {
    for (const extras of [
      [block('only-icon', 'Ф', 130, 146, 14)],
      [block('lone-letter', 'Я', 130, 146, 14), block('lone-letter-2', 'Б', 131, 306, 14)],
    ]) {
      const blocks = [...documentBlocks(), ...sidebarBlocks(), ...extras]
      const result = select(blocks)
      expect(result.diagnostics.sidebar).toBe('excluded')
      expect(result.diagnostics.sidebarReason).not.toContain('companion icons')
      expect(result.blocks).toEqual([...documentBlocks(), ...extras])
    }
  })

  it('never treats digits, colons or table values as companion icons', () => {
    for (const texts of [
      ['1', '2', '3'],
      [':', '::', ':'],
      ['12', '3', '45'],
      ['АБ', 'В1', 'Давление:'],
    ]) {
      const icons = texts.map((text, index) =>
        block(`value-${index}`, text, 130, 146 + index * 80, 14),
      )
      const blocks = [...documentBlocks(), ...sidebarBlocks(), ...icons]
      const result = select(blocks)
      expect(result.diagnostics.sidebar).toBe('excluded')
      expect(result.diagnostics.sidebarReason).not.toContain('companion icons')
      expect(result.blocks).toEqual([...documentBlocks(), ...icons])
    }
  })

  it('keeps the base exclusion when two candidates match the same companion row', () => {
    const icons = [
      block('dup-1', 'Ф', 130, 146, 14),
      block('dup-2', 'Б', 131, 147, 14),
      block('dup-3', '☐', 132, 226, 14),
    ]
    const blocks = [...documentBlocks(), ...sidebarBlocks(), ...icons]
    const result = select(blocks)
    expect(result.diagnostics.sidebar).toBe('excluded')
    expect(result.diagnostics.sidebarReason).not.toContain('companion icons')
    expect(result.blocks).toEqual([...documentBlocks(), ...icons])
  })

  it('rejects competing gutter clusters that drift in x', () => {
    const icons = [
      block('drift-1', 'Ф', 130, 146, 14),
      block('drift-2', 'Б', 150, 186, 14),
      block('drift-3', '☐', 167, 226, 14),
    ]
    const blocks = [...documentBlocks(), ...sidebarBlocks(), ...icons]
    const result = select(blocks)
    expect(result.diagnostics.sidebar).toBe('excluded')
    expect(result.diagnostics.sidebarReason).not.toContain('companion icons')
    expect(result.blocks).toEqual([...documentBlocks(), ...icons])
  })
})
