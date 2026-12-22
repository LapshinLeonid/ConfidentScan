import type { TextBlock, TextBounds } from '@confidentscan/ocr-core'
import { horizontalOverlapRatio, referenceHeight, unionBounds, verticalGap } from './geometry.ts'
import type { ResolvedTextLayoutOptions } from './textLayoutOptions.ts'
import type { TextLine } from './TextLine.ts'
import type { TextParagraph } from './TextParagraph.ts'

/** A paragraph that is still being assembled from lines. */
export interface DraftParagraph<TBlock extends TextBlock> {
  /** Lines that currently belong to the paragraph. */
  readonly lines: TextLine<TBlock>[]

  /** Bounding box that covers the current lines. */
  bounds: TextBounds
}

/**
 * Group lines into paragraphs using the vertical spacing.
 *
 * A line continues an existing paragraph only when several independent signals
 * agree, so lines are never merged on vertical proximity alone: the vertical
 * gap, the horizontal overlap, the left indentation and the text height must
 * all stay within their thresholds. Heading candidates always begin a paragraph
 * of their own and the line that follows a heading never continues it.
 *
 * Args:
 *   lines: Lines assembled from the OCR blocks, in reading order.
 *   options: Resolved paragraph thresholds.
 *   headingOrders: Reading-order positions of the heading candidates.
 *
 * Returns:
 *   The paragraphs, in reading order, each with its lines in reading order.
 */
export function buildParagraphs<TBlock extends TextBlock>(
  lines: readonly TextLine<TBlock>[],
  options: ResolvedTextLayoutOptions,
  headingOrders: ReadonlySet<number>,
): TextParagraph<TextLine<TBlock>>[] {
  const sorted = [...lines].sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x)
  const drafts: DraftParagraph<TBlock>[] = []

  for (const line of sorted) {
    // A heading always begins a paragraph of its own.
    if (headingOrders.has(line.order)) {
      drafts.push({ lines: [line], bounds: line.bounds })
      continue
    }

    let best: DraftParagraph<TBlock> | null = null
    let bestGap = Number.POSITIVE_INFINITY

    for (const draft of drafts) {
      const last = draft.lines[draft.lines.length - 1]
      if (!last || line.bounds.y < last.bounds.y) {
        continue
      }

      // The line after a heading never continues the heading's paragraph.
      if (headingOrders.has(last.order)) {
        continue
      }

      if (!continuesParagraph(line, draft, options)) {
        continue
      }

      const gap = verticalGap(draft.bounds, line.bounds)
      if (gap < bestGap) {
        bestGap = gap
        best = draft
      }
    }

    if (best) {
      best.lines.push(line)
      best.bounds = unionBounds([best.bounds, line.bounds])
    } else {
      drafts.push({ lines: [line], bounds: line.bounds })
    }
  }

  const ordered = [...drafts].sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x)

  return ordered.map((draft, index) => ({
    text: draft.lines
      .map((line) => line.text.trim())
      .filter((value) => value.length > 0)
      .join('\n'),
    bounds: draft.bounds,
    order: index,
    lines: [...draft.lines].sort((a, b) => a.bounds.y - b.bounds.y || a.bounds.x - b.bounds.x),
  }))
}

/**
 * Decide whether a line continues the given paragraph.
 *
 * The line is accepted only when it is close enough vertically, overlaps the
 * paragraph horizontally, keeps its left indentation and carries text of a
 * comparable height. Every check is relative to the neighbouring line heights.
 *
 * Args:
 *   line: Line that may continue the paragraph.
 *   draft: Paragraph assembled so far.
 *   options: Resolved paragraph thresholds.
 *
 * Returns:
 *   `true` when the line belongs to the paragraph.
 */
export function continuesParagraph<TBlock extends TextBlock>(
  line: TextLine<TBlock>,
  draft: DraftParagraph<TBlock>,
  options: ResolvedTextLayoutOptions,
): boolean {
  const last = draft.lines[draft.lines.length - 1]
  if (!last) {
    return false
  }

  const reference = referenceHeight(line.bounds, last.bounds)

  if (horizontalOverlapRatio(line.bounds, last.bounds) < options.minParagraphOverlapRatio) {
    return false
  }

  if (verticalGap(draft.bounds, line.bounds) > options.maxParagraphGapRatio * reference) {
    return false
  }

  if (Math.abs(line.bounds.x - draft.bounds.x) > options.maxParagraphIndentRatio * reference) {
    return false
  }

  const taller = Math.max(line.bounds.height, last.bounds.height)
  const shorter = Math.min(line.bounds.height, last.bounds.height)
  if (shorter > 0 && taller > options.maxParagraphHeightRatio * shorter) {
    return false
  }

  return true
}

/**
 * Compute the vertical gap between each pair of consecutive lines.
 *
 * Args:
 *   lines: Lines in reading order.
 *
 * Returns:
 *   One gap per consecutive pair, in reading order.
 */
export function computeLineGaps<TBlock extends TextBlock>(
  lines: readonly TextLine<TBlock>[],
): number[] {
  const gaps: number[] = []
  for (let index = 1; index < lines.length; index += 1) {
    const previous = lines[index - 1]
    const current = lines[index]
    if (previous && current) {
      gaps.push(verticalGap(previous.bounds, current.bounds))
    }
  }
  return gaps
}
