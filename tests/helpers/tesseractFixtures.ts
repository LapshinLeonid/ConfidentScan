import type { Block, Bbox, Line, Page, Paragraph, Word } from 'tesseract.js'

/**
 * Builders for synthetic Tesseract.js pages.
 *
 * Tesseract.js exposes a deeply nested result type; these helpers keep the
 * tests focused on the fields the mapping actually reads while still producing
 * fully typed values.
 */

/** Create a bounding box from two opposite corners. */
export function bbox(x0: number, y0: number, x1: number, y1: number): Bbox {
  return { x0, y0, x1, y1 }
}

/** Create a recognized word. */
export function word(text: string, confidence: number, box: Bbox): Word {
  return {
    text,
    confidence,
    bbox: box,
    symbols: [],
    choices: [],
    font_name: '',
  }
}

/** Create a recognized line from its words. */
export function line(words: Word[], text: string, confidence: number, box: Bbox): Line {
  return {
    words,
    text,
    confidence,
    bbox: box,
    baseline: { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 },
    rowAttributes: { ascenders: 0, descenders: 0, rowHeight: box.y1 - box.y0 },
  }
}

/** Create a recognized paragraph from its lines. */
export function paragraph(lines: Line[], text: string, confidence: number, box: Bbox): Paragraph {
  return { lines, text, confidence, bbox: box, is_ltr: true }
}

/** Create a recognized block from its paragraphs. */
export function block(paragraphs: Paragraph[], text: string, confidence: number, box: Bbox): Block {
  return {
    paragraphs,
    text,
    confidence,
    bbox: box,
    blocktype: 'text',
    // The `page` back-reference is not read by the mapping.
    page: undefined as unknown as Page,
  }
}

/** Create a recognized page from its blocks. */
export function page(blocks: Block[] | null, text: string): Page {
  return {
    blocks,
    confidence: 0,
    oem: '',
    osd: '',
    psm: '',
    text,
    version: '',
    hocr: null,
    tsv: null,
    box: null,
    unlv: null,
    sd: null,
    imageColor: null,
    imageGrey: null,
    imageBinary: null,
    rotateRadians: null,
    pdf: null,
    debug: null,
  }
}
