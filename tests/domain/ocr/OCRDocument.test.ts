import { describe, expect, it } from 'vitest'

import * as ocr from '@confidentscan/ocr-core'
import type { OCRNativeStructure } from '@confidentscan/ocr-core'
import { describeOCRError } from '@/domain/ocr/index.ts'
import type { OCRDocument, TextBlock } from '@/domain/ocr/index.ts'

/**
 * A recognized block expressed in the coordinate system of the source image.
 *
 * Declaring the literal as {@link TextBlock} makes an accidental change of the
 * domain contract fail to compile, so the test documents the shape that the
 * mapping and the layout stages rely on.
 */
const BLOCK: TextBlock = {
  id: 'block-0',
  text: 'Иванов',
  confidence: 93,
  bounds: { x: 10, y: 20, width: 60, height: 20 },
}

/** The native Tesseract hierarchy that produced {@link BLOCK}. */
const NATIVE_STRUCTURE: OCRNativeStructure = {
  blocks: [
    {
      id: 'native-block-0',
      text: 'Иванов',
      order: 0,
      confidence: 93,
      bounds: { x: 10, y: 20, width: 60, height: 20 },
      paragraphs: [
        {
          id: 'native-paragraph-0',
          text: 'Иванов',
          order: 0,
          confidence: 93,
          bounds: { x: 10, y: 20, width: 60, height: 20 },
          lines: [
            {
              id: 'native-line-0',
              text: 'Иванов',
              order: 0,
              confidence: 93,
              bounds: { x: 10, y: 20, width: 60, height: 20 },
            },
          ],
        },
      ],
    },
  ],
}

/** A recognized document carrying the full text and its blocks. */
const DOCUMENT: OCRDocument = {
  imageWidth: 800,
  imageHeight: 1200,
  text: 'Иванов',
  blocks: [BLOCK],
  nativeStructure: NATIVE_STRUCTURE,
}

describe('OCRDocument', () => {
  it('keeps the source image size, the full text and the blocks', () => {
    expect(DOCUMENT.imageWidth).toBe(800)
    expect(DOCUMENT.imageHeight).toBe(1200)
    expect(DOCUMENT.text).toBe('Иванов')
    expect(DOCUMENT.blocks).toEqual([BLOCK])
    expect(DOCUMENT.nativeStructure).toEqual(NATIVE_STRUCTURE)
  })

  it('describes a block by an origin plus a size in image pixels', () => {
    expect(BLOCK.bounds).toEqual({ x: 10, y: 20, width: 60, height: 20 })
    expect(BLOCK.confidence).toBe(93)
    expect(ocr.hasTextBlockBounds(BLOCK)).toBe(true)
  })

  it('keeps confidence and coordinates optional for engines with a different detail level', () => {
    const minimal: TextBlock = { id: 'block-0', text: 'Текст' }

    expect(minimal.confidence).toBeUndefined()
    expect(minimal.bounds).toBeUndefined()
    expect(ocr.isTextBlock(minimal)).toBe(true)
    expect(ocr.hasTextBlockBounds(minimal)).toBe(false)
  })

  it('accepts a block with a confidence but without coordinates', () => {
    const withoutBounds: TextBlock = { id: 'block-0', text: 'Текст', confidence: 42 }

    expect(ocr.isTextBlock(withoutBounds)).toBe(true)
    expect(ocr.hasTextBlockBounds(withoutBounds)).toBe(false)
  })

  it('rejects malformed optional block metadata', () => {
    expect(ocr.isTextBlock({ id: 'b', text: 't' })).toBe(true)
    expect(ocr.isTextBlock({ id: 'b', text: 't', confidence: Number.NaN })).toBe(false)
    expect(ocr.isTextBlock({ id: 'b', text: 't', confidence: 'high' })).toBe(false)
    expect(ocr.isTextBlock({ id: 'b', text: 't', bounds: { x: 1, y: 2, width: 3 } })).toBe(false)
    expect(ocr.isTextBlock({ id: 5, text: 't' })).toBe(false)
    expect(ocr.isTextBlock(null)).toBe(false)
  })

  it('accepts a block that carries the oriented geometry of a tilted line', () => {
    const tilted: TextBlock = {
      id: 'block-0',
      text: 'наклонная',
      bounds: { x: 10, y: 20, width: 60, height: 30 },
      rotation: { angle: 0.2, length: 60, thickness: 20 },
    }

    expect(ocr.isTextBlock(tilted)).toBe(true)
    expect(tilted.rotation).toEqual({ angle: 0.2, length: 60, thickness: 20 })
  })

  it('rejects a malformed oriented geometry', () => {
    expect(
      ocr.isTextBlock({
        id: 'b',
        text: 't',
        rotation: { angle: Number.NaN, length: 1, thickness: 1 },
      }),
    ).toBe(false)
    expect(
      ocr.isTextBlock({ id: 'b', text: 't', rotation: { angle: 0, length: -1, thickness: 1 } }),
    ).toBe(false)
    expect(
      ocr.isTextBlock({ id: 'b', text: 't', rotation: { angle: 0, length: 1, thickness: 'x' } }),
    ).toBe(false)
    expect(ocr.isTextBlock({ id: 'b', text: 't', rotation: null })).toBe(false)
  })

  it('supports a document without recognized text', () => {
    const empty: OCRDocument = {
      imageWidth: 800,
      imageHeight: 1200,
      text: '',
      blocks: [],
      nativeStructure: { blocks: [] },
    }

    expect(empty.blocks).toEqual([])
    expect(empty.text).toBe('')
    expect(empty.nativeStructure).toEqual({ blocks: [] })
  })

  it('describes the native hierarchy with text, bounds, order and an identifier', () => {
    const block = NATIVE_STRUCTURE.blocks[0]
    const paragraph = block?.paragraphs[0]
    const line = paragraph?.lines[0]

    expect(block).toMatchObject({ id: 'native-block-0', order: 0, text: 'Иванов' })
    expect(block?.bounds).toEqual({ x: 10, y: 20, width: 60, height: 20 })
    expect(paragraph).toMatchObject({ id: 'native-paragraph-0', order: 0 })
    expect(line).toMatchObject({ id: 'native-line-0', order: 0, text: 'Иванов' })
  })

  it('treats the native structure as optional for documents built without it', () => {
    const withoutStructure: OCRDocument = {
      imageWidth: 800,
      imageHeight: 1200,
      text: 'Иванов',
      blocks: [BLOCK],
    }

    expect(withoutStructure.nativeStructure).toBeUndefined()
  })
})

describe('native structure guards', () => {
  it('accepts a well-formed native structure', () => {
    expect(ocr.isOCRNativeStructure(NATIVE_STRUCTURE)).toBe(true)
    expect(ocr.isOCRNativeBlock(NATIVE_STRUCTURE.blocks[0])).toBe(true)
    expect(ocr.isOCRNativeParagraph(NATIVE_STRUCTURE.blocks[0]?.paragraphs[0])).toBe(true)
    expect(ocr.isOCRNativeLine(NATIVE_STRUCTURE.blocks[0]?.paragraphs[0]?.lines[0])).toBe(true)
    expect(ocr.isOCRNativeBounds({ x: 1, y: 2, width: 3, height: 4 })).toBe(true)
  })

  it('rejects malformed native structures', () => {
    expect(ocr.isOCRNativeStructure(null)).toBe(false)
    expect(ocr.isOCRNativeStructure({ blocks: 'blocks' })).toBe(false)
    expect(ocr.isOCRNativeStructure({ blocks: [{}] })).toBe(false)
    expect(ocr.isOCRNativeBounds({ x: 1, y: 2, width: 3 })).toBe(false)
    expect(ocr.isOCRNativeBounds({ x: 1, y: 2, width: Number.NaN, height: 4 })).toBe(false)
    expect(
      ocr.isOCRNativeLine({ ...NATIVE_STRUCTURE.blocks[0]?.paragraphs[0]?.lines[0], text: 5 }),
    ).toBe(false)
  })
})

describe('OCR runtime helpers', () => {
  it('exposes the neutral OCR helpers and constants from the package', () => {
    expect(typeof ocr.isOCRError).toBe('function')
    expect(typeof ocr.isOCRErrorCode).toBe('function')
    expect(typeof ocr.isOCRProgress).toBe('function')
    expect(typeof ocr.isOCRProgressStatus).toBe('function')
    expect(typeof ocr.createOCRProgress).toBe('function')
    expect(ocr.OCR_ERROR_CODES).toHaveLength(5)
    expect(ocr.OCR_PROGRESS_STATUSES).toEqual(['initializing', 'recognizing'])
  })

  it('exposes the medical OCR error description from the medical barrel', () => {
    expect(typeof describeOCRError).toBe('function')
  })
})
