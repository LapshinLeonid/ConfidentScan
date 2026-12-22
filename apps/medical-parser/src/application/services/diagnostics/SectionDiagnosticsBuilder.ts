import {
  DOCUMENT_SECTION_TYPES,
  type DocumentSection,
  type DocumentSectionType,
} from '@/domain/document/DocumentSection.ts'
import {
  headingCaptionSimilarity,
  matchCaption,
  matchHeadingCaption,
  SECTION_CAPTIONS,
  SECTION_MATCH_THRESHOLD,
} from '@/domain/document/sectionCaptions.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { SectionDiagnostics } from '@/domain/diagnostics/index.ts'

/**
 * Relaxation applied when matching a recognized section heading.
 *
 * The structural analysis accepts a heading slightly below the strict section
 * threshold when the layout flagged its line as a heading or caption candidate,
 * so the diagnostic report mirrors that relaxed comparison to describe a
 * section that was found through the spatial-evidence path.
 */
const SECTION_HEADING_MATCH_RELAXATION = 0.05

/**
 * Describe every known section, including the ones that were not found.
 *
 * Args:
 *   sections: Sections recognized in the document.
 *   lines: Layout lines of the document, in reading order, used to report how
 *     close a missing section came to a match.
 *
 * Returns:
 *   One {@link SectionDiagnostics} per known section type, in the known order.
 */
export function buildSectionDiagnostics(
  sections: readonly DocumentSection[],
  lines: readonly TextLine[],
): SectionDiagnostics[] {
  return DOCUMENT_SECTION_TYPES.map((type) => {
    const section = sections.find((candidate) => candidate.type === type)

    if (section === undefined) {
      return {
        type,
        found: false,
        title: null,
        text: '',
        bounds: null,
        matchedCaption: null,
        matchScore: null,
        bestScore: bestSectionScore(type, lines),
      }
    }

    const info = sectionMatchInfo(section)
    return {
      type,
      found: true,
      ...(section.provenance ? { provenance: section.provenance } : {}),
      title: section.title,
      text: section.text,
      bounds: section.bounds,
      matchedCaption: info.matchedCaption,
      matchScore: info.matchScore,
      bestScore: null,
    }
  })
}

/**
 * Highest similarity of any analyzed line to a section's captions.
 *
 * Used to describe a section that was not found: the best heading-aware score
 * over the layout lines shows how close a near miss came to the match
 * threshold. Only single lines are scored, matching the strict comparison that
 * every line undergoes.
 *
 * Args:
 *   type: Section type whose captions are compared.
 *   lines: Layout lines of the document, in reading order.
 *
 * Returns:
 *   The highest similarity in the range `[0, 1]`, or `null` when there are no
 *   lines to compare.
 */
function bestSectionScore(type: DocumentSectionType, lines: readonly TextLine[]): number | null {
  const captions = SECTION_CAPTIONS[type]
  let best: number | null = null

  for (const line of lines) {
    const text = line.text.trim()
    if (text.length === 0) {
      continue
    }

    for (const caption of captions) {
      const score = headingCaptionSimilarity(text, caption)
      if (best === null || score > best) {
        best = score
      }
    }
  }

  return best
}

/** Match the recognized heading of a section against the expected captions. */
export function sectionMatchInfo(section: DocumentSection): {
  readonly matchedCaption: string | null
  readonly matchScore: number | null
} {
  if (section.title === null) {
    return { matchedCaption: null, matchScore: null }
  }

  // The structural analysis accepts a heading below the strict threshold when
  // the layout flagged it as a candidate and compares it with the heading-aware
  // metric, so both are mirrored here to describe such a section as well.
  const relaxedThreshold = Math.max(0, SECTION_MATCH_THRESHOLD - SECTION_HEADING_MATCH_RELAXATION)
  const match =
    matchCaption(section.title, SECTION_CAPTIONS, SECTION_MATCH_THRESHOLD) ??
    matchHeadingCaption(section.title, SECTION_CAPTIONS, relaxedThreshold)
  if (match === null) {
    return { matchedCaption: null, matchScore: null }
  }

  return { matchedCaption: match.caption, matchScore: match.score }
}
