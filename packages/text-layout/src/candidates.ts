import type { TextBlock, TextBounds } from '@confidentscan/ocr-core'
import type { ResolvedTextLayoutOptions } from './textLayoutOptions.ts'
import type { TextLine } from './TextLine.ts'

/** A line flagged as a potential heading or caption. */
export interface TextLayoutCandidate {
  /** Text of the flagged line. */
  readonly text: string

  /** Bounding box of the flagged line. */
  readonly bounds: TextBounds

  /** Reading-order position of the flagged line inside the document. */
  readonly order: number
}

/**
 * App-injected extra heading criterion applied after the neutral heuristics.
 *
 * A consumer that owns a domain vocabulary — for example the known clinical
 * section captions — can promote a line the purely spatial rules miss, without
 * teaching the neutral package that vocabulary.
 */
export type ExtraHeadingCriterion<TBlock extends TextBlock> = (
  line: TextLine<TBlock>,
  bodyHeight: number,
) => boolean

/**
 * Check whether a line looks like a heading.
 *
 * A line is a heading candidate when it is taller than the body, when it is a
 * short label terminated by a colon, or when the injected extra criterion
 * accepts it. The extra criterion recovers a heading that the OCR kept at the
 * body height and without a trailing colon, which the purely spatial rules
 * would otherwise miss.
 */
export function isHeading<TBlock extends TextBlock>(
  line: TextLine<TBlock>,
  bodyHeight: number,
  options: ResolvedTextLayoutOptions,
  extra: ExtraHeadingCriterion<TBlock> | undefined,
): boolean {
  const text = line.text.trim()
  if (text.length === 0) {
    return false
  }

  if (line.bounds.height >= bodyHeight * options.headingHeightRatio) {
    return true
  }

  if (text.endsWith(':') && wordCount(text) <= options.headingMaxWords) {
    return true
  }

  return extra ? extra(line, bodyHeight) : false
}

/** Check whether a line looks like a caption. */
export function isCaption<TBlock extends TextBlock>(
  line: TextLine<TBlock>,
  bodyHeight: number,
  options: ResolvedTextLayoutOptions,
): boolean {
  const text = line.text.trim()
  if (text.length === 0) {
    return false
  }

  if (line.bounds.height > bodyHeight * options.captionHeightRatio) {
    return false
  }

  return wordCount(text) <= options.captionMaxWords
}

/** Convert a line into a heading/caption candidate. */
export function toCandidate<TBlock extends TextBlock>(line: TextLine<TBlock>): TextLayoutCandidate {
  return { text: line.text, bounds: line.bounds, order: line.order }
}

/** Number of whitespace-separated words in a text. */
function wordCount(text: string): number {
  return text.split(/\s+/).filter((word) => word.length > 0).length
}
