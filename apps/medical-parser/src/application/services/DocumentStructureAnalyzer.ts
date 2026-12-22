import type { TextLayoutResult } from '@/application/services/TextLayoutAnalyzer.ts'
import {
  splitNativeLineRuns,
  unionBounds,
  verticalGap,
  type NativeLineRun,
} from '@confidentscan/text-layout'
import type { Document } from '@/domain/document/Document.ts'
import {
  DOCUMENT_SECTION_TYPES,
  type DocumentSection,
  type DocumentSectionType,
} from '@/domain/document/DocumentSection.ts'
import {
  SECTION_CAPTIONS,
  SECTION_MATCH_THRESHOLD,
  captionSimilarity,
  matchCaption,
  matchFieldCaption,
  matchHeadingCaption,
  matchLeadingCaption,
  matchSectionCaption,
  matchSectionCaptionBlock,
  normalizeCaption,
} from '@/domain/document/sectionCaptions.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import type { TextLine } from '@/domain/document/TextLine.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'

/**
 * Order in which the target sections are expected to appear in a discharge.
 *
 * The known sequence is used to lay out the result deterministically and to
 * keep the analyzer robust when the source document deviates from the usual
 * ordering: every section is still located by its own heading, and only the
 * order of the returned array follows this constant.
 */
export const SECTION_SEQUENCE: readonly DocumentSectionType[] = DOCUMENT_SECTION_TYPES

/** Options that tune how headings are located and matched. */
export interface DocumentStructureOptions {
  /**
   * Minimum similarity required to accept a heading as a target section.
   *
   * Defaults to {@link SECTION_MATCH_THRESHOLD}. Lower values trade precision
   * for recall on heavily distorted OCR output. The value is clamped to the
   * closed range `[0, 1]`, so an out-of-range override cannot silently disable
   * matching.
   */
  readonly matchThreshold?: number

  /**
   * Maximum number of consecutive lines that may be joined when matching a
   * heading.
   *
   * Headings such as «Количество дней нахождения в медицинской организации»
   * are frequently wrapped by the layout over two or three lines. Defaults to
   * `3`.
   */
  readonly maxHeadingLines?: number

  /**
   * How much the similarity threshold may be lowered for lines that the layout
   * analysis already flagged as heading or caption candidates.
   *
   * The layout result carries spatial evidence (a taller line or a line ending
   * with a colon), so a caption that is only slightly below the strict
   * threshold is still accepted on such a line. Defaults to `0.05` and is
   * clamped to the closed range `[0, 1]`.
   */
  readonly headingMatchRelaxation?: number
}

/** Resolved options used by the algorithm. */
interface ResolvedOptions {
  readonly matchThreshold: number
  readonly maxHeadingLines: number
  readonly headingMatchRelaxation: number
}

/** Default values of {@link DocumentStructureOptions}. */
const DEFAULT_OPTIONS: ResolvedOptions = {
  matchThreshold: SECTION_MATCH_THRESHOLD,
  maxHeadingLines: 3,
  headingMatchRelaxation: 0.05,
}

/** A heading recognized in the layout together with the lines it spans. */
interface DetectedHeading {
  readonly headingBlockIds?: readonly string[]
  readonly leadingBlockIds?: readonly string[]
  readonly trailingBlockIds?: readonly string[]

  /** Kind of the section introduced by the heading. */
  readonly type: DocumentSectionType

  /** Index of the first line of the heading in reading order. */
  readonly startLine: number

  /** Index of the last line of the heading in reading order. */
  readonly endLine: number

  /** Recognized heading text, as it appeared in the document. */
  readonly title: string

  /** Bounding box that covers the heading lines. */
  readonly bounds: TextBounds

  /** Similarity score of the accepted caption match. */
  readonly score: number

  /**
   * Text of the heading line's blocks that precede the heading block, or
   * absent.
   *
   * A block-level heading may share its line with a body block recognized to
   * its left (for example a diagnosis above the heading). The body text cannot
   * open a section of its own, so it is carried here and appended to the body
   * of the section that precedes the heading, which keeps the recognized text
   * without letting the heading swallow it.
   */
  readonly leadingText?: string

  /**
   * Text of the heading line's blocks that follow the heading block, or absent.
   *
   * Mirror of {@link DetectedHeading.leadingText} for a body block recognized
   * to the right of a block-level heading: the text is prepended to the body of
   * the heading's own section.
   */
  readonly trailingText?: string

  /**
   * Bounding box that covers the sibling blocks carried in
   * {@link DetectedHeading.leadingText}, or absent.
   *
   * Kept so the section that receives the recovered text also covers its box:
   * downstream line matching (for example `isLineInsideSection`) then finds the
   * recovered line inside the section instead of falling back to text-shape
   * heuristics.
   */
  readonly leadingBounds?: TextBounds

  /**
   * Bounding box that covers the sibling blocks carried in
   * {@link DetectedHeading.trailingText}, or absent.
   */
  readonly trailingBounds?: TextBounds
}

/** A caption match accepted for a heading window. */
interface HeadingMatch {
  /** Kind of the matched section. */
  readonly type: DocumentSectionType

  /** Known caption that produced the match. */
  readonly caption: string

  /** Similarity score of the match in the range `[0, 1]`. */
  readonly score: number
}

/**
 * Minimum similarity of a wrapped window's first line to the beginning of the
 * matched caption for the window to be accepted.
 *
 * A heading wrapped over several lines always starts at the first line of the
 * window, so that line must look like the beginning of the caption. Without
 * this check a short value line that precedes a wrapped heading (for example
 * the `45` above a wrapped «Заключительный клинический диагноз») would raise
 * the window score above the threshold and be swallowed into the heading.
 */
const CAPTION_START_MATCH_FLOOR = 0.6

/**
 * Locate the target sections of a medical discharge document.
 *
 * The algorithm consumes the layout reconstructed by the text-layout analysis
 * and, for every line (or a short run of wrapped lines), matches its text
 * against the known captions and aliases of the four target sections. A match
 * is accepted when its similarity reaches {@link DocumentStructureOptions.matchThreshold};
 * a line that the layout already flagged as a heading or caption candidate may
 * be accepted slightly below that threshold, so a distorted caption is still
 * recognized when the spatial evidence agrees.
 *
 * Every accepted heading opens a section whose body runs from the line after
 * the heading up to the next heading or the end of the document, so a section
 * never captures the text of its neighbour. When the same section is
 * introduced by several headings (a repeated page header or a duplicated OCR
 * line), the occurrence with the longest body wins, which keeps a spurious
 * empty heading from shadowing the real section.
 *
 * The result is ordered by the known {@link SECTION_SEQUENCE}, so callers get
 * a deterministic array even when the source document lists the sections in a
 * different order. Sections that are absent from the document are omitted
 * rather than approximated from neighbouring text, and a heading that closes
 * the document yields a section with an empty body.
 *
 * The function is deterministic, side-effect free and never mutates its input.
 *
 * Args:
 *   layout: Layout reconstructed by the text-layout analysis (STR-02).
 *   options: Optional threshold and heading-window overrides.
 *
 * Returns:
 *   The recognized sections, one per target type that was found. An empty
 *   layout yields an empty array.
 */
export function analyzeDocumentStructure(
  layout: TextLayoutResult,
  options: DocumentStructureOptions = {},
): readonly DocumentSection[] {
  const resolved = resolveOptions(options)
  const headings = detectHeadings(layout, resolved)
  const sections = buildSections(layout.lines, headings)
  const bestByType = selectBestByType(sections)
  return orderBySequence(bestByType)
}

/**
 * Attach recognized sections to a document.
 *
 * The document is not mutated: a shallow copy that carries the given sections
 * is returned, so callers can store the result in application state without
 * losing the previous value.
 *
 * Args:
 *   document: Document to enrich.
 *   sections: Sections produced by {@link analyzeDocumentStructure}.
 *
 * Returns:
 *   A copy of the document with {@link Document.sections} set.
 */
export function attachDocumentSections(
  document: Document,
  sections: readonly DocumentSection[],
): Document {
  return { ...document, sections }
}

/** Merge the user-provided options with the defaults. */
function resolveOptions(options: DocumentStructureOptions): ResolvedOptions {
  return {
    matchThreshold: clampUnitInterval(options.matchThreshold ?? DEFAULT_OPTIONS.matchThreshold),
    maxHeadingLines: Math.max(1, options.maxHeadingLines ?? DEFAULT_OPTIONS.maxHeadingLines),
    headingMatchRelaxation: clampUnitInterval(
      options.headingMatchRelaxation ?? DEFAULT_OPTIONS.headingMatchRelaxation,
    ),
  }
}

/**
 * Clamp a value to the closed range `[0, 1]`.
 *
 * Non-finite values fall back to `0`, so a malformed option can never turn
 * into `NaN` inside the similarity comparisons.
 */
function clampUnitInterval(value: number): number {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.min(1, Math.max(0, value))
}

/**
 * Scan the lines in reading order and collect every accepted heading.
 *
 * The scan runs in two phases. First every single line is matched on its own,
 * so a caption that already sits on one line is always anchored to that exact
 * line; a native line whose heading was recognized together with far-right
 * fragments is retried on its leftmost spatial run (see
 * {@link matchLeadingNativeRunHeading}). Only then are the runs of lines that
 * were not matched on their own scanned for a caption wrapped over several
 * lines. Keeping the phases apart stops a short value line that precedes a
 * heading (for example the `45` above «Заключительный клинический диагноз»)
 * from being merged into that heading.
 */
function detectHeadings(layout: TextLayoutResult, options: ResolvedOptions): DetectedHeading[] {
  const lines = layout.lines
  const candidateOrders = new Set(
    [...layout.headings, ...layout.captions].map((candidate) => candidate.order),
  )
  const headingOrders = new Set(layout.headings.map((candidate) => candidate.order))
  const headings: DetectedHeading[] = []
  const matched = new Array<boolean>(lines.length).fill(false)

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line) {
      continue
    }
    const text = joinLineText([line])
    const match =
      text.length > 0 ? matchHeadingText(text, line, candidateOrders, headingOrders, options) : null

    if (match !== null) {
      headings.push(makeHeading(match, index, index, text, unionBounds([line.bounds])))
      matched[index] = true
      continue
    }

    const blockHeading = matchBlockHeading(line, index, options)
    if (blockHeading !== null) {
      headings.push(blockHeading)
      matched[index] = true
      continue
    }

    const nativeHeading = matchLeadingNativeRunHeading(line, index)
    if (nativeHeading !== null) {
      headings.push(nativeHeading)
      matched[index] = true
    }
  }

  let runStart = 0
  while (runStart < lines.length) {
    if (matched[runStart]) {
      runStart += 1
      continue
    }

    let runEnd = runStart
    while (runEnd + 1 < lines.length && !matched[runEnd + 1]) {
      runEnd += 1
    }

    let index = runStart
    while (index <= runEnd) {
      const found = matchWrappedHeading(
        lines,
        index,
        runEnd,
        candidateOrders,
        headingOrders,
        options,
      )
      if (found) {
        headings.push(found)
        index = found.endLine + 1
      } else {
        index += 1
      }
    }

    runStart = runEnd + 1
  }

  headings.sort((left, right) => left.startLine - right.startLine)

  return headings
}

/**
 * Try to match a heading on the raw OCR blocks of a line.
 *
 * The strict line comparison in {@link detectHeadings} runs on the joined line
 * text, so a heading recognized by the engine as a block of its own is lost
 * when the geometric layout merges that block with a neighbouring one and the
 * joined text no longer equals the caption. This pass compares every block on
 * its own, so a block that reproduces a caption in full still opens its section
 * at the line it belongs to. Only the whole block is compared, which keeps a
 * block that merely contains a caption word from matching.
 *
 * Args:
 *   line: Line whose blocks are inspected.
 *   index: Reading-order position of the line.
 *   options: Resolved thresholds.
 *
 * Returns:
 *   The detected heading, or `null` when no block reproduces a caption.
 */
function matchBlockHeading(
  line: TextLine,
  index: number,
  options: ResolvedOptions,
): DetectedHeading | null {
  if (line.blocks.length === 0) {
    return null
  }

  const match = matchSectionCaptionBlock(
    line.blocks.map((block) => block.text),
    options.matchThreshold,
  )
  if (match === null) {
    return null
  }

  const block = line.blocks[match.index]
  const title = block ? block.text.trim() : line.text.trim()
  const bounds = block?.bounds ?? line.bounds
  const { leading, trailing, leadingBounds, trailingBounds, leadingBlockIds, trailingBlockIds } =
    splitSiblingText(line.blocks, match.index)

  return {
    type: match.key,
    startLine: index,
    endLine: index,
    title,
    bounds,
    score: match.score,
    headingBlockIds: block ? [block.id] : [],
    leadingBlockIds,
    trailingBlockIds,
    leadingText: leading,
    trailingText: trailing,
    leadingBounds,
    trailingBounds,
  }
}

/**
 * Maximum number of letters of a trailing run that still counts as a
 * fragment which may be ignored by the leading native-run heading path.
 */
const TRAILING_RUN_MAX_LETTERS = 2

/**
 * Minimum number of letters in a sibling block for it to be treated as a
 * standalone body block rather than as ignorable noise.
 *
 * A short right-side fragment (a stamp, a page number, punctuation) carries
 * almost no letters and is deliberately ignored, so the block-heading path
 * keeps its previous behaviour on such lines. A sibling with real text is a
 * body block that a block-level heading must not swallow.
 */
const MIN_SIBLING_BODY_LETTERS = 3

/**
 * Confidence below which a short trailing fragment is treated as clearly
 * unreliable and therefore ignorable.
 */
const TRAILING_RUN_LOW_CONFIDENCE = 50

/**
 * Try to match a heading on the leftmost spatial run of a native line.
 *
 * A native Tesseract line may carry the real heading together with fragments
 * recognized far to the right of the page, so the whole-line and whole-block
 * comparisons both fail even though the heading itself is intact. This pass
 * looks at the leftmost spatial run reported by {@link splitNativeLineRuns}
 * and accepts it only when it is an exact normalized reproduction of a known
 * multi-word caption and every remaining run is ignorable noise. The
 * condition is deliberately narrow: a run that only opens the caption, a
 * single-word alias such as «Пациент», or a trailing run that may carry a
 * useful continuation all leave the current behaviour untouched.
 *
 * Args:
 *   line: Line whose native runs are inspected.
 *   index: Reading-order position of the line.
 *
 * Returns:
 *   The detected heading, or `null` when the line has no usable split or the
 *   leftmost run is not an exact caption with only ignorable noise after it.
 */
function matchLeadingNativeRunHeading(line: TextLine, index: number): DetectedHeading | null {
  const runs = splitNativeLineRuns(line)
  if (runs.length < 2) {
    return null
  }

  const first = runs[0]
  if (!first) {
    return null
  }

  const firstBlock = line.blocks[0]
  if (firstBlock === undefined || first.blockIds[0] !== firstBlock.id) {
    return null
  }

  if (countWords(first.text) < 2) {
    return null
  }

  const match = matchCaption(first.text, SECTION_CAPTIONS, 1)
  if (match === null || match.score < 1) {
    return null
  }

  for (let position = 1; position < runs.length; position += 1) {
    const run = runs[position]
    if (run === undefined || !isIgnorableTrailingRun(run)) {
      return null
    }
  }

  return {
    type: match.key,
    startLine: index,
    endLine: index,
    headingBlockIds: first.blockIds,
    title: first.text,
    bounds: first.bounds,
    score: match.score,
  }
}

/**
 * Check whether a trailing run may be ignored as noise.
 *
 * The path only tolerates fragments that cannot plausibly continue the heading
 * or carry a field value: a single non-numeric symbol, or a short fragment of
 * at most two letters with clearly low confidence. Digits, a colon, a known
 * heading or field signature and a compound (multi-word) value all disqualify
 * the run, so a meaningful second column or a real continuation keeps the
 * current behaviour.
 *
 * Args:
 *   run: Spatial run that follows the accepted heading.
 *
 * Returns:
 *   `true` when the run is ignorable noise.
 */
function isIgnorableTrailingRun(run: NativeLineRun): boolean {
  const text = run.text.trim()
  if (text.length === 0) {
    return false
  }

  if (/\p{N}/u.test(text)) {
    return false
  }

  if (text.includes(':')) {
    return false
  }

  if (matchSectionCaption(text) !== null || matchFieldCaption(text) !== null) {
    return false
  }

  if (text.split(/\s+/u).length > 1) {
    return false
  }

  if (text.length === 1) {
    return true
  }

  const letters = countLetters(text)
  return (
    letters >= 1 &&
    letters <= TRAILING_RUN_MAX_LETTERS &&
    run.confidence !== null &&
    run.confidence < TRAILING_RUN_LOW_CONFIDENCE
  )
}

/** Count the words of a caption after OCR-tolerant normalization. */
function countWords(text: string): number {
  const normalized = normalizeCaption(text)
  if (normalized.length === 0) {
    return 0
  }
  return normalized.split(' ').length
}

/** Count the letters of a piece of text. */
function countLetters(text: string): number {
  let count = 0
  for (const character of text) {
    if (/\p{L}/u.test(character)) {
      count += 1
    }
  }
  return count
}

/**
 * Split the blocks of a heading line into the text before and after the
 * heading.
 *
 * A block-level heading may share its line with body blocks recognized to its
 * left or right. Only blocks that carry real text (at least
 * {@link MIN_SIBLING_BODY_LETTERS} letters) are kept, so the short right-side
 * fragments that the block-heading path has always ignored stay ignored and a
 * heading line with noise keeps its previous behaviour. The kept texts are
 * joined in reading order and returned separately, which lets the caller place
 * them in the section that precedes or follows the heading instead of losing
 * them to the heading.
 *
 * Args:
 *   blocks: Blocks of the line that carries the heading.
 *   headingIndex: Position of the matched heading block in `blocks`.
 *
 * Returns:
 *   The text that precedes the heading in `leading` and the text that follows
 *   it in `trailing`, together with the boxes that cover those sibling blocks;
 *   the text and the box are `undefined` when no substantial sibling exists.
 */
function splitSiblingText(
  blocks: readonly TextBlock[],
  headingIndex: number,
): {
  readonly leading: string | undefined
  readonly trailing: string | undefined
  readonly leadingBlockIds: readonly string[]
  readonly trailingBlockIds: readonly string[]
  readonly leadingBounds: TextBounds | undefined
  readonly trailingBounds: TextBounds | undefined
} {
  const leading: string[] = []
  const trailing: string[] = []
  const leadingBlockIds: string[] = []
  const trailingBlockIds: string[] = []
  const leadingBounds: TextBounds[] = []
  const trailingBounds: TextBounds[] = []

  for (let index = 0; index < blocks.length; index += 1) {
    if (index === headingIndex) {
      continue
    }
    const sibling = blocks[index]
    const text = sibling?.text.trim() ?? ''
    if (countLetters(text) < MIN_SIBLING_BODY_LETTERS) {
      continue
    }
    if (index < headingIndex) {
      leading.push(text)
      if (sibling) leadingBlockIds.push(sibling.id)
      if (sibling?.bounds) {
        leadingBounds.push(sibling.bounds)
      }
    } else {
      trailing.push(text)
      if (sibling) trailingBlockIds.push(sibling.id)
      if (sibling?.bounds) {
        trailingBounds.push(sibling.bounds)
      }
    }
  }

  return {
    leadingBlockIds,
    trailingBlockIds,
    leading: leading.length > 0 ? leading.join(' ') : undefined,
    trailing: trailing.length > 0 ? trailing.join(' ') : undefined,
    leadingBounds: leadingBounds.length > 0 ? unionBounds(leadingBounds) : undefined,
    trailingBounds: trailingBounds.length > 0 ? unionBounds(trailingBounds) : undefined,
  }
}

/**
 * Try to match a heading wrapped over several lines and starting at `start`.
 *
 * Windows of two lines up to the configured maximum are scored, but a window
 * is only extended while its lines stay vertically adjacent, so a heading is
 * never assembled across a large gap. A window is accepted only when its first
 * line plausibly starts the matched caption, so a short value line that merely
 * precedes a wrapped heading is not absorbed into it. Among the accepted
 * windows the highest score wins; ties prefer the shortest window. The window
 * never reaches past `runEnd`, which keeps a wrapped caption from absorbing a
 * line that already matched a heading of its own.
 *
 * Args:
 *   lines: Lines of the document in reading order.
 *   start: Index of the first line of the candidate window.
 *   runEnd: Index of the last line that may be part of the window.
 *   candidateOrders: Reading-order positions flagged as heading or caption
 *     candidates.
 *   headingOrders: Reading-order positions flagged as heading candidates,
 *     used for the partial heading match.
 *   options: Resolved thresholds.
 *
 * Returns:
 *   The detected heading, or `null` when no wrapped window matches a caption.
 */
function matchWrappedHeading(
  lines: readonly TextLine[],
  start: number,
  runEnd: number,
  candidateOrders: ReadonlySet<number>,
  headingOrders: ReadonlySet<number>,
  options: ResolvedOptions,
): DetectedHeading | null {
  const maxLength = Math.min(options.maxHeadingLines, runEnd - start + 1)
  let best: DetectedHeading | null = null

  for (let length = 2; length <= maxLength; length += 1) {
    const window = lines.slice(start, start + length)
    if (window.length < length) {
      break
    }
    if (!isVerticallyAdjacent(window)) {
      break
    }

    const text = joinLineText(window)
    if (text.length === 0) {
      continue
    }

    const match = matchHeadingText(text, window[0], candidateOrders, headingOrders, options)
    const firstLine = window[0]
    if (!match || !firstLine || !startsCaption(firstLine.text, match.caption)) {
      continue
    }

    const candidate = makeHeading(
      match,
      start,
      start + length - 1,
      text,
      unionBounds(window.map((line) => line.bounds)),
    )

    if (best === null || candidate.score > best.score) {
      best = candidate
    }
  }

  return best
}

/** Build a detected heading from an accepted caption match. */
function makeHeading(
  match: HeadingMatch,
  startLine: number,
  endLine: number,
  title: string,
  bounds: TextBounds,
): DetectedHeading {
  return { type: match.type, startLine, endLine, title, bounds, score: match.score }
}

/**
 * Match a heading window against the section captions.
 *
 * Three passes are attempted in order. The strict match compares the whole text
 * against a caption. When it fails, the window is retried with a relaxed
 * threshold and the heading-aware comparison (which also ignores spaces OCR
 * inserted or dropped) if its first line was flagged as a heading or caption
 * candidate by the layout analysis, which lets the spatial evidence recover a
 * caption that OCR distorted past the strict threshold. Finally, when the first
 * line was flagged as a heading candidate, the caption is allowed to open the
 * text and any content recognized after it on the same line is ignored; this
 * recovers a heading merged with adjacent text without promoting ordinary body
 * lines, which the layout never flags as headings.
 */
function matchHeadingText(
  text: string,
  firstLine: TextLine | undefined,
  candidateOrders: ReadonlySet<number>,
  headingOrders: ReadonlySet<number>,
  options: ResolvedOptions,
): HeadingMatch | null {
  const strict = matchCaption(text, SECTION_CAPTIONS, options.matchThreshold)
  if (strict) {
    return { type: strict.key, caption: strict.caption, score: strict.score }
  }

  if (firstLine === undefined) {
    return null
  }

  if (candidateOrders.has(firstLine.order)) {
    const relaxedThreshold = Math.max(0, options.matchThreshold - options.headingMatchRelaxation)
    const relaxed = matchHeadingCaption(text, SECTION_CAPTIONS, relaxedThreshold)
    if (relaxed) {
      return { type: relaxed.key, caption: relaxed.caption, score: relaxed.score }
    }
  }

  if (headingOrders.has(firstLine.order)) {
    const leading = matchLeadingCaption(text, SECTION_CAPTIONS, options.matchThreshold)
    if (leading) {
      return { type: leading.key, caption: leading.caption, score: leading.score }
    }
  }

  return null
}

/**
 * Check whether a line plausibly starts the given caption.
 *
 * Both texts are normalized and the line is accepted when it is a prefix of
 * the caption or, tolerating OCR errors, when its similarity to the caption
 * prefix of the same length is high enough. A value line such as `45` shares
 * nothing with a caption prefix and is therefore rejected.
 *
 * Args:
 *   firstLineText: Recognized text of the window's first line.
 *   caption: Caption matched by the whole window.
 *
 * Returns:
 *   `true` when the line can be the beginning of the caption.
 */
function startsCaption(firstLineText: string, caption: string): boolean {
  const line = normalizeCaption(firstLineText)
  const normalizedCaption = normalizeCaption(caption)

  if (line.length === 0 || normalizedCaption.length === 0) {
    return false
  }

  if (normalizedCaption.startsWith(line)) {
    return true
  }

  const prefix = normalizedCaption.slice(0, line.length)
  if (prefix.length === 0) {
    return false
  }

  return captionSimilarity(line, prefix) >= CAPTION_START_MATCH_FLOOR
}

/** Check that every consecutive pair of lines in a window is vertically close. */
function isVerticallyAdjacent(window: readonly TextLine[]): boolean {
  for (let index = 1; index < window.length; index += 1) {
    const previous = window[index - 1]
    const current = window[index]
    if (!previous || !current) {
      return false
    }
    const maxHeight = Math.max(previous.bounds.height, current.bounds.height)
    if (verticalGap(previous.bounds, current.bounds) > maxHeight) {
      return false
    }
  }
  return true
}

/** Join the non-empty texts of a heading window into a single line. */
function joinLineText(lines: readonly TextLine[]): string {
  return lines
    .map((line) => line.text.trim())
    .filter((value) => value.length > 0)
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()
}

/**
 * Turn detected headings into sections with their bodies and bounds.
 *
 * The body of a section starts after the last line of its heading and stops
 * before the first line of the next heading, so sections never overlap and a
 * section never captures the text of its neighbour. The bounds cover both the
 * heading and the body; a heading without a body keeps its own bounds.
 *
 * A block-level heading may share its line with a body block; the text of such
 * a sibling is not lost. Text recognized before the heading is appended to the
 * body of the preceding section (or prepended to the heading's own body when
 * the heading is the first one), and text recognized after it is prepended to
 * the heading's body, so a heading never swallows a standalone body block. The
 * box of a recovered sibling is unioned into the section that receives it, so
 * downstream line matching finds the recovered line inside the section.
 */
function buildSections(
  lines: readonly TextLine[],
  headings: readonly DetectedHeading[],
): DocumentSection[] {
  const sections: Array<{
    readonly type: DocumentSectionType
    readonly title: string
    text: string
    bounds: TextBounds
    provenance: { headingBlockIds: readonly string[]; bodyBlockIds: string[] }
  }> = headings.map((heading, position) => {
    const next = headings[position + 1]
    const bodyStart = heading.endLine + 1
    const bodyEnd = next ? next.startLine - 1 : lines.length - 1
    const bodyLines = lines.slice(bodyStart, bodyEnd + 1)
    const bodyParts = bodyLines.map((line) => line.text.trim()).filter((value) => value.length > 0)
    const headingBlockIds =
      heading.headingBlockIds ??
      lines
        .slice(heading.startLine, heading.endLine + 1)
        .flatMap((line) => line.blocks.map((block) => block.id))
    const bodyBlockIds = [
      ...(heading.trailingBlockIds ?? []),
      ...bodyLines
        .filter((line) => line.text.trim().length > 0)
        .flatMap((line) =>
          line.blocks.filter((block) => block.text.trim().length > 0).map((block) => block.id),
        ),
    ]

    if (heading.trailingText) {
      bodyParts.unshift(heading.trailingText)
    }

    const boundsParts = [heading.bounds, ...bodyLines.map((line) => line.bounds)]
    if (heading.trailingBounds) {
      boundsParts.push(heading.trailingBounds)
    }

    return {
      type: heading.type,
      provenance: { headingBlockIds, bodyBlockIds },
      title: heading.title,
      text: bodyParts.join('\n'),
      bounds: boundsParts.length > 1 ? unionBounds(boundsParts) : heading.bounds,
    }
  })

  for (let position = 0; position < sections.length; position += 1) {
    const heading = headings[position]
    const leading = heading?.leadingText
    if (!heading || !leading) {
      continue
    }

    const previous = sections[position - 1]
    const current = sections[position]
    if (previous && current) {
      previous.provenance.bodyBlockIds.push(...(heading.leadingBlockIds ?? []))
      previous.text = previous.text.length > 0 ? `${previous.text}\n${leading}` : leading
      if (heading.leadingBounds) {
        previous.bounds = unionBounds([previous.bounds, heading.leadingBounds])
      }
    } else if (current) {
      current.provenance.bodyBlockIds.unshift(...(heading.leadingBlockIds ?? []))
      current.text = current.text.length > 0 ? `${leading}\n${current.text}` : leading
      if (heading.leadingBounds) {
        current.bounds = unionBounds([current.bounds, heading.leadingBounds])
      }
    }
  }

  return sections
}

/**
 * Reduce several sections of the same type to a single one.
 *
 * Duplicate headings are usually a repeated page header or a line that OCR
 * recognized twice. The section with the longest body is kept, because an
 * empty or truncated duplicate must not shadow the real section; ties keep the
 * earliest occurrence.
 */
function selectBestByType(
  sections: readonly DocumentSection[],
): Map<DocumentSectionType, DocumentSection> {
  const best = new Map<DocumentSectionType, DocumentSection>()

  for (const section of sections) {
    const current = best.get(section.type)
    if (!current || section.text.trim().length > current.text.trim().length) {
      best.set(section.type, section)
    }
  }

  return best
}

/** Order the recognized sections by the known {@link SECTION_SEQUENCE}. */
function orderBySequence(
  sectionsByType: ReadonlyMap<DocumentSectionType, DocumentSection>,
): DocumentSection[] {
  const ordered: DocumentSection[] = []

  for (const type of SECTION_SEQUENCE) {
    const section = sectionsByType.get(type)
    if (section) {
      ordered.push(section)
    }
  }

  return ordered
}
