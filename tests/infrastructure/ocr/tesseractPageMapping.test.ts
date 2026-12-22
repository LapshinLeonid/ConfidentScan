import { describe, expect, it } from 'vitest'

import type { OCRNativeStructure } from '@confidentscan/ocr-core'
import { mapTesseractPageToOCRDocument } from '@confidentscan/ocr-core/tesseract-page-mapping'
import { bbox, block, line, page, paragraph, word } from '../../helpers/tesseractFixtures.ts'

const DIMENSIONS = { width: 1000, height: 2000 }

describe('mapTesseractPageToOCRDocument', () => {
  it('maps every word to a block in reading order', () => {
    const firstLine = line(
      [word('Фамилия:', 96.4, bbox(10, 20, 90, 40)), word('Иванов', 91.2, bbox(95, 20, 150, 40))],
      'Фамилия: Иванов',
      94,
      bbox(10, 20, 150, 40),
    )
    const secondLine = line(
      [word('Иван', 88, bbox(10, 50, 60, 70))],
      'Иван',
      88,
      bbox(10, 50, 60, 70),
    )
    const firstBlock = block(
      [paragraph([firstLine, secondLine], 'Фамилия: Иванов Иван', 92, bbox(10, 20, 150, 70))],
      'Фамилия: Иванов Иван',
      92,
      bbox(10, 20, 150, 70),
    )
    const secondBlock = block(
      [
        paragraph(
          [line([word('Дата', 85, bbox(300, 20, 360, 40))], 'Дата', 85, bbox(300, 20, 360, 40))],
          'Дата',
          85,
          bbox(300, 20, 360, 40),
        ),
      ],
      'Дата',
      85,
      bbox(300, 20, 360, 40),
    )

    const document = mapTesseractPageToOCRDocument(
      page([firstBlock, secondBlock], 'Фамилия: Иванов Иван\nДата'),
      DIMENSIONS,
    )

    expect(document.imageWidth).toBe(1000)
    expect(document.imageHeight).toBe(2000)
    expect(document.text).toBe('Фамилия: Иванов Иван\nДата')
    expect(document.blocks).toEqual([
      {
        id: 'block-0',
        text: 'Фамилия:',
        confidence: 96.4,
        bounds: { x: 10, y: 20, width: 80, height: 20 },
      },
      {
        id: 'block-1',
        text: 'Иванов',
        confidence: 91.2,
        bounds: { x: 95, y: 20, width: 55, height: 20 },
      },
      {
        id: 'block-2',
        text: 'Иван',
        confidence: 88,
        bounds: { x: 10, y: 50, width: 50, height: 20 },
      },
      {
        id: 'block-3',
        text: 'Дата',
        confidence: 85,
        bounds: { x: 300, y: 20, width: 60, height: 20 },
      },
    ])
  })

  it('generates stable, unique identifiers for repeated mapping', () => {
    const buildPage = () =>
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [word('раз', 90, bbox(0, 0, 10, 10)), word('два', 90, bbox(12, 0, 24, 10))],
                    'раз два',
                    90,
                    bbox(0, 0, 24, 10),
                  ),
                ],
                'раз два',
                90,
                bbox(0, 0, 24, 10),
              ),
            ],
            'раз два',
            90,
            bbox(0, 0, 24, 10),
          ),
        ],
        'раз два',
      )

    const first = mapTesseractPageToOCRDocument(buildPage(), DIMENSIONS)
    const second = mapTesseractPageToOCRDocument(buildPage(), DIMENSIONS)

    expect(first.blocks.map((block) => block.id)).toEqual(['block-0', 'block-1'])
    expect(second.blocks.map((block) => block.id)).toEqual(first.blocks.map((block) => block.id))
  })

  it('skips blank words so identifiers stay contiguous', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [
                      word('', 0, bbox(0, 0, 0, 0)),
                      word('текст', 90, bbox(5, 0, 50, 10)),
                      word('   ', 0, bbox(52, 0, 60, 10)),
                    ],
                    'текст',
                    90,
                    bbox(0, 0, 60, 10),
                  ),
                ],
                'текст',
                90,
                bbox(0, 0, 60, 10),
              ),
            ],
            'текст',
            90,
            bbox(0, 0, 60, 10),
          ),
        ],
        'текст',
      ),
      DIMENSIONS,
    )

    expect(document.blocks).toHaveLength(1)
    expect(document.blocks[0]).toMatchObject({ id: 'block-0', text: 'текст' })
  })

  it('clamps confidence into the 0..100 range and leaves a missing confidence absent', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [
                      word('высокий', 140, bbox(0, 0, 10, 10)),
                      word('низкий', -5, bbox(10, 0, 20, 10)),
                      word('неизвестный', Number.NaN, bbox(20, 0, 30, 10)),
                    ],
                    'высокий низкий неизвестный',
                    0,
                    bbox(0, 0, 30, 10),
                  ),
                ],
                'высокий низкий неизвестный',
                0,
                bbox(0, 0, 30, 10),
              ),
            ],
            'высокий низкий неизвестный',
            0,
            bbox(0, 0, 30, 10),
          ),
        ],
        'высокий низкий неизвестный',
      ),
      DIMENSIONS,
    )

    expect(document.blocks.map((block) => block.confidence)).toEqual([100, 0, undefined])
  })

  it('maps the word coordinates back to the original image when upscaled', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [word('Иванов', 93, bbox(30, 60, 210, 120))],
                    'Иванов',
                    93,
                    bbox(30, 60, 210, 120),
                  ),
                ],
                'Иванов',
                93,
                bbox(30, 60, 210, 120),
              ),
            ],
            'Иванов',
            93,
            bbox(30, 60, 210, 120),
          ),
        ],
        'Иванов',
      ),
      { width: 100, height: 50 },
      3,
    )

    expect(document.imageWidth).toBe(100)
    expect(document.imageHeight).toBe(50)
    expect(document.blocks[0]?.bounds).toEqual({ x: 10, y: 20, width: 60, height: 20 })
  })

  it('treats a non-positive scale as no scaling', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [word('Иванов', 93, bbox(10, 20, 70, 40))],
                    'Иванов',
                    93,
                    bbox(10, 20, 70, 40),
                  ),
                ],
                'Иванов',
                93,
                bbox(10, 20, 70, 40),
              ),
            ],
            'Иванов',
            93,
            bbox(10, 20, 70, 40),
          ),
        ],
        'Иванов',
      ),
      DIMENSIONS,
      0,
    )

    expect(document.blocks[0]?.bounds).toEqual({ x: 10, y: 20, width: 60, height: 20 })
  })

  it('returns an empty document when no text was recognized', () => {
    const document = mapTesseractPageToOCRDocument(page(null, ''), DIMENSIONS)

    expect(document).toEqual({
      imageWidth: 1000,
      imageHeight: 2000,
      text: '',
      blocks: [],
      nativeStructure: { blocks: [] },
    })
  })

  it('preserves the native Tesseract hierarchy and reading order', () => {
    const firstLine = line(
      [word('Фамилия:', 96.4, bbox(10, 20, 90, 40)), word('Иванов', 91.2, bbox(95, 20, 150, 40))],
      'Фамилия: Иванов',
      94,
      bbox(10, 20, 150, 40),
    )
    const secondLine = line(
      [word('Иван', 88, bbox(10, 50, 60, 70))],
      'Иван',
      88,
      bbox(10, 50, 60, 70),
    )
    const firstParagraph = paragraph(
      [firstLine, secondLine],
      'Фамилия: Иванов Иван',
      92,
      bbox(10, 20, 150, 70),
    )
    const secondParagraph = paragraph(
      [line([word('Дата', 85, bbox(300, 20, 360, 40))], 'Дата', 85, bbox(300, 20, 360, 40))],
      'Дата',
      85,
      bbox(300, 20, 360, 40),
    )
    const firstBlock = block([firstParagraph], 'Фамилия: Иванов Иван', 92, bbox(10, 20, 150, 70))
    const secondBlock = block([secondParagraph], 'Дата', 85, bbox(300, 20, 360, 40))

    const document = mapTesseractPageToOCRDocument(
      page([firstBlock, secondBlock], 'Фамилия: Иванов Иван\nДата'),
      DIMENSIONS,
    )

    expect(document.nativeStructure).toEqual({
      blocks: [
        {
          id: 'native-block-0',
          text: 'Фамилия: Иванов Иван',
          order: 0,
          confidence: 92,
          bounds: { x: 10, y: 20, width: 140, height: 50 },
          paragraphs: [
            {
              id: 'native-paragraph-0',
              text: 'Фамилия: Иванов Иван',
              order: 0,
              confidence: 92,
              bounds: { x: 10, y: 20, width: 140, height: 50 },
              lines: [
                {
                  id: 'native-line-0',
                  text: 'Фамилия: Иванов',
                  order: 0,
                  confidence: 94,
                  bounds: { x: 10, y: 20, width: 140, height: 20 },
                },
                {
                  id: 'native-line-1',
                  text: 'Иван',
                  order: 1,
                  confidence: 88,
                  bounds: { x: 10, y: 50, width: 50, height: 20 },
                },
              ],
            },
          ],
        },
        {
          id: 'native-block-1',
          text: 'Дата',
          order: 1,
          confidence: 85,
          bounds: { x: 300, y: 20, width: 60, height: 20 },
          paragraphs: [
            {
              id: 'native-paragraph-1',
              text: 'Дата',
              order: 1,
              confidence: 85,
              bounds: { x: 300, y: 20, width: 60, height: 20 },
              lines: [
                {
                  id: 'native-line-2',
                  text: 'Дата',
                  order: 2,
                  confidence: 85,
                  bounds: { x: 300, y: 20, width: 60, height: 20 },
                },
              ],
            },
          ],
        },
      ],
    })

    // The flat block list is unchanged by the native structure.
    expect(document.blocks.map((block) => block.text)).toEqual([
      'Фамилия:',
      'Иванов',
      'Иван',
      'Дата',
    ])
  })

  it('keeps a single word as one native line, paragraph and block', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [word('Иванов', 93, bbox(10, 20, 70, 40))],
                    'Иванов',
                    93,
                    bbox(10, 20, 70, 40),
                  ),
                ],
                'Иванов',
                93,
                bbox(10, 20, 70, 40),
              ),
            ],
            'Иванов',
            93,
            bbox(10, 20, 70, 40),
          ),
        ],
        'Иванов',
      ),
      DIMENSIONS,
    )

    expect(document.nativeStructure).toEqual({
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
    })
  })

  it('drops native lines without recognized text', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line([word('', 0, bbox(0, 0, 0, 0))], '', 0, bbox(0, 0, 0, 0)),
                  line([word('   ', 0, bbox(0, 0, 10, 10))], '   ', 0, bbox(0, 0, 10, 10)),
                ],
                '   ',
                0,
                bbox(0, 0, 10, 10),
              ),
            ],
            '   ',
            0,
            bbox(0, 0, 10, 10),
          ),
        ],
        '   ',
      ),
      DIMENSIONS,
    )

    expect(document.nativeStructure).toEqual({ blocks: [] })
    expect(document.blocks).toEqual([])
  })

  it('handles missing paragraphs, lines and words gracefully', () => {
    const emptyBlock = block([], '', 0, bbox(0, 0, 0, 0))
    const blockWithoutParagraphs = {
      ...emptyBlock,
      paragraphs: undefined as unknown as typeof emptyBlock.paragraphs,
    }
    const document = mapTesseractPageToOCRDocument(page([blockWithoutParagraphs], ''), DIMENSIONS)

    expect(document.blocks).toEqual([])
    expect(document.nativeStructure).toEqual({ blocks: [] })
  })

  it('divides native coordinates by the upscale factor', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [word('Иванов', 93, bbox(30, 60, 210, 120))],
                    'Иванов',
                    93,
                    bbox(30, 60, 210, 120),
                  ),
                ],
                'Иванов',
                93,
                bbox(30, 60, 210, 120),
              ),
            ],
            'Иванов',
            93,
            bbox(30, 60, 210, 120),
          ),
        ],
        'Иванов',
      ),
      { width: 100, height: 50 },
      3,
    )

    expect(document.nativeStructure?.blocks[0]?.bounds).toEqual({
      x: 10,
      y: 20,
      width: 60,
      height: 20,
    })
    expect(document.nativeStructure?.blocks[0]?.paragraphs[0]?.lines[0]?.bounds).toEqual({
      x: 10,
      y: 20,
      width: 60,
      height: 20,
    })
  })

  it('treats a zero or non-finite scale as no scaling for the native structure', () => {
    const buildDocument = (scale: number) =>
      mapTesseractPageToOCRDocument(
        page(
          [
            block(
              [
                paragraph(
                  [
                    line(
                      [word('Иванов', 93, bbox(10, 20, 70, 40))],
                      'Иванов',
                      93,
                      bbox(10, 20, 70, 40),
                    ),
                  ],
                  'Иванов',
                  93,
                  bbox(10, 20, 70, 40),
                ),
              ],
              'Иванов',
              93,
              bbox(10, 20, 70, 40),
            ),
          ],
          'Иванов',
        ),
        DIMENSIONS,
        scale,
      )

    const expected = { x: 10, y: 20, width: 60, height: 20 }
    expect(buildDocument(0).nativeStructure?.blocks[0]?.bounds).toEqual(expected)
    expect(buildDocument(Number.POSITIVE_INFINITY).nativeStructure?.blocks[0]?.bounds).toEqual(
      expected,
    )
  })

  it('produces a deterministic native structure for repeated mapping', () => {
    const buildPage = () =>
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [word('раз', 90, bbox(0, 0, 10, 10)), word('два', 90, bbox(12, 0, 24, 10))],
                    'раз два',
                    90,
                    bbox(0, 0, 24, 10),
                  ),
                ],
                'раз два',
                90,
                bbox(0, 0, 24, 10),
              ),
            ],
            'раз два',
            90,
            bbox(0, 0, 24, 10),
          ),
        ],
        'раз два',
      )

    const first = mapTesseractPageToOCRDocument(buildPage(), DIMENSIONS)
    const second = mapTesseractPageToOCRDocument(buildPage(), DIMENSIONS)

    expect(second.nativeStructure).toEqual(first.nativeStructure)
  })

  it('survives a structured clone round-trip', () => {
    const document = mapTesseractPageToOCRDocument(
      page(
        [
          block(
            [
              paragraph(
                [
                  line(
                    [word('Иванов', 93, bbox(10, 20, 70, 40))],
                    'Иванов',
                    93,
                    bbox(10, 20, 70, 40),
                  ),
                ],
                'Иванов',
                93,
                bbox(10, 20, 70, 40),
              ),
            ],
            'Иванов',
            93,
            bbox(10, 20, 70, 40),
          ),
        ],
        'Иванов',
      ),
      DIMENSIONS,
    )

    const cloned = structuredClone(document)

    expect(cloned).toEqual(document)
    const structure: OCRNativeStructure | undefined = cloned.nativeStructure
    expect(structure?.blocks[0]?.id).toBe('native-block-0')
  })
})
