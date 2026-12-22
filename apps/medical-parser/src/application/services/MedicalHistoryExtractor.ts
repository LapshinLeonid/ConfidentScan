import {
  isLineInsideSection,
  missingExtraction,
  sectionEvidence,
  type FieldExtractionDetail,
} from '@/application/services/FieldExtractionShared.ts'
import { splitNativeLineRuns, unionBounds, verticalGap } from '@confidentscan/text-layout'
import { coverageUnderBand, type BottomInterfaceBand } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { DocumentSection } from '@/domain/document/DocumentSection.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import { isTextLine, type TextLine } from '@/domain/document/TextLine.ts'
import type {
  RejectedMedicalHistoryFragment,
  RemovedMedicalHistoryFragment,
} from '@/domain/diagnostics/DiagnosticReport.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import { hasTextBlockBounds } from '@confidentscan/ocr-core'

/**
 * Extract the «История болезни» field from the sections of a discharge.
 *
 * The structural analysis locates the «Анамнез заболевания» heading and
 * delimits its body, so extraction only has to pick the matching section and
 * clean its text. Lines that belong to the same paragraph are joined into one
 * coherent string, so the ragged line breaks a Tesseract layout leaves inside a
 * paragraph do not leak into the value, while the boundary between two
 * paragraphs is preserved. The structure analysis joins the body lines with a
 * single `\n` and drops the empty lines, so the boundaries are recovered from
 * the vertical gap between the matched layout lines (see
 * {@link normalizeMedicalHistory}). A trailing run of OCR noise — blocks
 * recognized with a low confidence or made of fragments without a single real
 * word — is dropped, so a value never ends with symbols or fragments such as
 * `| TY`, `fi восстановления` or `EEE RT`. A trailing line that carries a
 * number, a date or an abbreviation is real content and is never trimmed.
 *
 * The cleaning never shortens, summarizes or rephrases the paragraph itself:
 * every line that carries a real word is kept in its original order. The
 * function is pure and never mutates its input. A document without an
 * «Анамнез заболевания» section, or with a section whose body is empty,
 * whitespace only or entirely noise, yields `null`, so the caller can leave the
 * Excel cell empty instead of inventing a value.
 *
 * Args:
 *   sections: Sections recognized in a document by the structural analysis.
 *   lines: Layout lines reconstructed from the OCR blocks. When provided, they
 *     are used to tell a real body line from a trailing noise block through the
 *     confidence of its source blocks; when omitted, only the textual shape of
 *     a line is used.
 *
 * Returns:
 *   The cleaned text of the «История болезни» section, or `null` when the
 *   section is missing or carries no text.
 */
export function extractMedicalHistory(
  sections: readonly DocumentSection[],
  lines: readonly TextLine[] = [],
  band: BottomInterfaceBand | null = null,
): string | null {
  const section = sections.find((candidate) => candidate.type === 'medicalHistory')

  if (section === undefined) {
    return null
  }

  return normalizeMedicalHistory(section, lines, band).value
}

/**
 * Describe how the «История болезни» field is extracted from the sections.
 *
 * The value is the normalized body of the «Анамнез заболевания» section, and
 * the section heading is reported as the matched caption so a diagnostic report
 * can tell a missing section apart from an empty one.
 *
 * Args:
 *   sections: Sections recognized in a document.
 *   lines: Layout lines reconstructed from the OCR blocks, forwarded to the
 *     cleaner so a trailing noise block can be recognized by its confidence.
 *
 * Returns:
 *   A {@link FieldExtractionDetail} describing the extraction.
 */
export function describeMedicalHistoryExtraction(
  sections: readonly DocumentSection[],
  lines: readonly TextLine[] = [],
  band: BottomInterfaceBand | null = null,
): FieldExtractionDetail {
  const section = sections.find((candidate) => candidate.type === 'medicalHistory')

  if (section === undefined) {
    return missingExtraction('Раздел «Анамнез заболевания» не найден', 'section-not-found')
  }

  const normalization = normalizeMedicalHistory(section, lines, band)
  const value = normalization.value
  const sourceText = section.text.trim().length > 0 ? section.text : null
  const removedFragments =
    normalization.removedFragments.length > 0
      ? { removedFragments: normalization.removedFragments }
      : {}
  const rejectedFragments =
    normalization.rejectedFragments.length > 0
      ? { rejectedFragments: normalization.rejectedFragments }
      : {}

  if (value === null) {
    return {
      value: null,
      matchedCaption: section.title,
      recognizedCaption: null,
      matchScore: null,
      sourceText,
      missingReason: 'Раздел «Анамнез заболевания» найден, но его текст пуст',
      reasonCode: 'section-empty',
      warnings: [],
      evidence: [sectionEvidence(section)],
      ...removedFragments,
      ...rejectedFragments,
    }
  }

  return {
    value,
    matchedCaption: section.title,
    recognizedCaption: null,
    matchScore: null,
    sourceText,
    missingReason: null,
    reasonCode: null,
    warnings: [],
    evidence: [sectionEvidence(section)],
    ...removedFragments,
    ...rejectedFragments,
  }
}

/**
 * Minimum OCR confidence, on the `0..100` scale, a block must reach to be
 * trusted as real text when the tail of the medical history is trimmed.
 */
const MEDICAL_HISTORY_MIN_CONFIDENCE = 50

/**
 * Letters that make a token look like a pronounceable word rather than a
 * scattering of consonants that OCR leaves behind. Both alphabets are covered
 * because a discharge mixes Cyrillic words with Latin fragments and units.
 */
const WORD_VOWELS: ReadonlySet<string> = new Set([
  'а',
  'е',
  'ё',
  'и',
  'о',
  'у',
  'ы',
  'э',
  'ю',
  'я',
  'a',
  'e',
  'i',
  'o',
  'u',
])

/** Match a token that may carry a real word: letters with inner hyphens. */
const WORD_TOKEN_PATTERN = /\p{L}[\p{L}\p{M}'-]*/gu

/**
 * Match a digit anywhere in a text.
 *
 * A line that carries a digit is never treated as noise: dates, numbers and
 * measurements (`01.01.2024`, `АД 180/100`) are real content that OCR usually
 * recognizes correctly, so trimming them would lose the paragraph's text.
 */
const DIGIT_PATTERN = /\p{N}/u

/** Match a token made of one letter repeated, such as `EEE`. */
const REPEATED_LETTER_PATTERN = /^(\p{L})\1+$/u

/**
 * Clean a medical-history section into a coherent value.
 *
 * The body text is split into paragraphs on blank lines and every line is
 * trimmed and has its internal whitespace collapsed. Lines of one paragraph are
 * then joined with a single space, so the artificial line breaks of the layout
 * disappear, while the boundary between two paragraphs is preserved. The
 * structure analysis joins the body lines with a single `\n` and drops the
 * empty lines, so a real multi-paragraph body arrives as a flat list of lines;
 * when every body line is matched to a layout line, the paragraph boundaries
 * are recovered from the vertical gap between two consecutive lines (see
 * {@link applyGeometryParagraphs}). When a line cannot be matched, the
 * boundaries computed from the blank lines are kept.
 *
 * Finally the trailing run of noise lines is dropped: a line is noise when it
 * carries no digit and every one of its blocks is either below
 * {@link MEDICAL_HISTORY_MIN_CONFIDENCE} or made of fragments without a real
 * word. The layout lines are matched to the body lines so a block's confidence
 * can be used; when they are unavailable the textual shape of a line is the
 * only evidence.
 *
 * Args:
 *   section: The «Анамнез заболевания» section.
 *   lines: Layout lines reconstructed from the OCR blocks, possibly empty.
 *
 * Returns:
 *   The cleaned text, or `null` when nothing but noise remains.
 */
function normalizeMedicalHistory(
  section: DocumentSection,
  lines: readonly TextLine[],
  band: BottomInterfaceBand | null,
): MedicalHistoryNormalization {
  const paragraphs = splitMedicalHistoryParagraphs(section.text)

  if (paragraphs.length === 0) {
    return { value: null, removedFragments: [], rejectedFragments: [] }
  }

  const sectionLines = collectSectionLines(section, lines)
  const used = new Array<boolean>(sectionLines.length).fill(false)
  const items: MedicalHistoryItem[] = []

  paragraphs.forEach((paragraphLines, paragraph) => {
    for (const text of paragraphLines) {
      const matchIndex = sectionLines.findIndex(
        (line, index) => !used[index] && normalizeLineText(line.text) === text,
      )
      const line = matchIndex >= 0 ? sectionLines[matchIndex] : undefined

      if (line) {
        used[matchIndex] = true
      }

      items.push({
        text,
        paragraph,
        noisy: line ? isNoisyLine(line) : isNoiseText(text),
        line,
      })
    }
  })

  const cleanup = cleanBottomInterfaceFragments(items, band)
  const resolved = applyGeometryParagraphs(cleanup.items)
  const kept = trimTrailingNoise(resolved)

  if (kept.length === 0) {
    return {
      value: null,
      removedFragments: cleanup.removedFragments,
      rejectedFragments: cleanup.rejectedFragments,
    }
  }

  const byParagraph = new Map<number, string[]>()
  for (const item of kept) {
    const bucket = byParagraph.get(item.paragraph) ?? []
    bucket.push(item.text)
    byParagraph.set(item.paragraph, bucket)
  }

  const value = [...byParagraph.values()].map((bucket) => bucket.join(' ')).join('\n')

  return {
    value: value.length > 0 ? value : null,
    removedFragments: cleanup.removedFragments,
    rejectedFragments: cleanup.rejectedFragments,
  }
}

/** Outcome of cleaning a medical-history body, with the fragments it dropped. */
interface MedicalHistoryNormalization {
  /** Cleaned value, or `null` when nothing but noise remains. */
  readonly value: string | null

  /** Fragments the bottom-interface cleanup removed from the tail. */
  readonly removedFragments: readonly RemovedMedicalHistoryFragment[]

  /** Candidates the bottom-interface cleanup inspected and rejected. */
  readonly rejectedFragments: readonly RejectedMedicalHistoryFragment[]
}

/**
 * Collect the layout lines that fall inside a section.
 *
 * The layout is treated as best-effort evidence for the noise decision, so an
 * entry that is not a well-formed {@link TextLine} is skipped instead of
 * aborting the extraction: the cleaner then falls back to the textual shape of
 * a line. The input is validated explicitly rather than guarded by a broad
 * `try`/`catch`, so a genuine programming error is not silently swallowed.
 */
function collectSectionLines(
  section: DocumentSection,
  lines: readonly TextLine[],
): readonly TextLine[] {
  return lines.filter((line) => isTextLine(line) && isLineInsideSection(line, section))
}

/** A body line together with the paragraph it belongs to and its noise flag. */
interface MedicalHistoryItem {
  /** Normalized text of the line. */
  readonly text: string

  /** Zero-based index of the paragraph the line belongs to. */
  readonly paragraph: number

  /** Whether the line looks like trailing OCR noise. */
  readonly noisy: boolean

  /** Layout line matched to the body line, or `undefined` when unmatched. */
  readonly line: TextLine | undefined
}

/** Result of the bottom-interface cleanup of the medical-history items. */
interface MedicalHistoryCleanup {
  /** Items that survived the cleanup, in their original order. */
  readonly items: readonly MedicalHistoryItem[]

  /** Fragments the cleanup removed. */
  readonly removedFragments: readonly RemovedMedicalHistoryFragment[]

  /** Candidates the cleanup inspected and rejected. */
  readonly rejectedFragments: readonly RejectedMedicalHistoryFragment[]
}

/**
 * Match a standalone system-clock line, such as `12:18`.
 *
 * The shape is a single `HH:MM` time, so a clinical measurement that merely
 * carries a time inside a longer text is never matched. The clock is removed
 * only when the fitted band confirms it sits on the interface panel.
 */
const CLOCK_LINE_PATTERN = /^(?:[01]?\d|2[0-3]):[0-5]\d$/u

/**
 * Match a short detached right-edge run without a digit or a colon.
 *
 * The run is one short lexeme of letters or punctuation, the shape a stray
 * fragment the OCR recognized far to the right of a clinical line leaves.
 * Digits and colons are excluded on purpose so a real time, date or dose is
 * never matched.
 */
const DETACHED_RUN_TEXT_PATTERN = /^[^\d:\s]{1,8}$/u

/** Smallest fraction of the raster width a cleaned fragment's center must reach. */
const RIGHT_CENTER_RATIO = 0.8

/** Smallest band coverage a standalone clock line must carry to be removed. */
const CLOCK_MIN_COVERAGE = 0.85

/** The original full-frame rule remains unchanged; a window uses its supported interval. */
function panelRightStart(band: BottomInterfaceBand): number {
  return band.window
    ? band.xFrom + RIGHT_CENTER_RATIO * (band.xTo - band.xFrom)
    : RIGHT_CENTER_RATIO * band.rasterWidth
}

/** Largest band coverage a preceding clinical line may carry. */
const CLINICAL_MAX_COVERAGE = 0.1

/** Smallest band coverage every block of a detached run must carry. */
const DETACHED_RUN_MIN_BLOCK_COVERAGE = 0.6

/** Largest recognition confidence, on the `0..100` scale, a detached run may carry. */
const DETACHED_RUN_MAX_CONFIDENCE = 50

/** Reason recorded when a standalone clock line is removed. */
const CLOCK_LINE_REASON = 'Одиночное время на подтверждённой нижней панели интерфейса'

/** Reason recorded when a detached right-edge run is removed. */
const DETACHED_RUN_REASON = 'Отделённый низкоуверенный фрагмент на нижней панели интерфейса'

/**
 * Remove a confirmed interface fragment from the tail of the medical history.
 *
 * Two narrow rules run against the fitted bottom-interface band, and at most
 * one of them fires: a standalone system-clock line that sits entirely on the
 * panel, or a short detached right-edge run of a native line that sits on the
 * panel while the rest of the line stays on the light page. Both rules need the
 * source geometry, so a section without layout lines or without a usable band
 * keeps its previous value. The section text, the source blocks and the raw
 * lines are never mutated.
 *
 * Args:
 *   items: Body items matched to their layout lines.
 *   band: Fitted bottom-interface band, or `null` when none was detected.
 *
 * Returns:
 *   The surviving items together with the removed fragments.
 */
function cleanBottomInterfaceFragments(
  items: readonly MedicalHistoryItem[],
  band: BottomInterfaceBand | null,
): MedicalHistoryCleanup {
  if (band === null || !isUsableBand(band) || items.length === 0) {
    return { items: [...items], removedFragments: [], rejectedFragments: [] }
  }

  const clock = removeStandaloneClockLine(items, band)
  if (clock.removed) {
    return { items: clock.items, removedFragments: [clock.fragment], rejectedFragments: [] }
  }

  const detached = removeDetachedUiRun(items, band)
  if (detached.removed) {
    return { items: detached.items, removedFragments: [detached.fragment], rejectedFragments: [] }
  }

  const lineOrder = lastCandidateLineOrder(items)
  return {
    items: [...items],
    removedFragments: [],
    rejectedFragments: [
      { type: 'clock-line', lineOrder, reason: clock.reason },
      { type: 'detached-ui-run', lineOrder, reason: detached.reason },
    ],
  }
}

/**
 * Reading-order position of the tail candidate the cleanup inspects.
 *
 * Args:
 *   items: Body items matched to their layout lines.
 *
 * Returns:
 *   The order of the last matched line, or `null` when it is unknown.
 */
function lastCandidateLineOrder(items: readonly MedicalHistoryItem[]): number | null {
  return items[items.length - 1]?.line?.order ?? null
}

/**
 * Outcome of one bottom-interface removal rule.
 *
 * A rule either removes one fragment (returning the surviving items and the
 * fragment) or rejects the inspected candidate with a reason, so the caller can
 * report a candidate that was considered but not accepted.
 */
type MedicalHistoryRemovalRule =
  | {
      readonly removed: true
      readonly items: readonly MedicalHistoryItem[]
      readonly fragment: RemovedMedicalHistoryFragment
    }
  | { readonly removed: false; readonly reason: string }

/**
 * Remove the last item when it is a standalone clock line on the panel.
 *
 * The rule is deliberately narrow: the line must be a single non-empty block
 * whose whole text is a `HH:MM` time, sit at the right of the page and lie
 * almost entirely under the band, while the preceding clinical line stays off
 * the band. A clock that the OCR placed inside the clinical text, on the light
 * page, next to a date or a dose therefore stays in the value.
 */
function removeStandaloneClockLine(
  items: readonly MedicalHistoryItem[],
  band: BottomInterfaceBand,
): MedicalHistoryRemovalRule {
  const lastIndex = items.length - 1
  const last = items[lastIndex]

  if (last === undefined || last.line === undefined) {
    return rejectRemoval('последняя строка не сопоставлена со строкой макета')
  }

  const line = last.line
  const nonEmptyBlocks = line.blocks.filter((block) => block.text.trim().length > 0)

  if (nonEmptyBlocks.length !== 1) {
    return rejectRemoval('последняя строка состоит не из одного непустого блока')
  }

  const text = normalizeLineText(line.text)
  if (!CLOCK_LINE_PATTERN.test(text)) {
    return rejectRemoval('текст последней строки не является одиночным временем')
  }

  const centerX = line.bounds.x + line.bounds.width / 2
  if (centerX < panelRightStart(band)) {
    return rejectRemoval('центр строки не достигает правого края панели')
  }

  if (coverageUnderBand(line.bounds, band) < CLOCK_MIN_COVERAGE) {
    return rejectRemoval('строка лежит под панелью не полностью')
  }

  // In geometric layout, a neighbouring date/icon can have a separate line.
  // Do not remove just the clock from an unresolved group under the panel.
  const nearbyPanelFragment = items
    .slice(0, lastIndex)
    .some((item) =>
      item.line?.blocks.some(
        (block) =>
          hasTextBlockBounds(block) &&
          block.text.trim().length > 0 &&
          Math.abs(
            block.bounds.y + block.bounds.height / 2 - (line.bounds.y + line.bounds.height / 2),
          ) <=
            3 * Math.max(1, line.bounds.height) &&
          Math.abs(block.bounds.x + block.bounds.width / 2 - centerX) <=
            12 * Math.max(1, line.bounds.height) &&
          coverageUnderBand(block.bounds, band) >= CLOCK_MIN_COVERAGE,
      ),
    )
  if (nearbyPanelFragment) {
    return rejectRemoval('рядом со временем есть другой фрагмент на панели')
  }

  const previous = lastIndex > 0 ? items[lastIndex - 1] : undefined
  if (previous === undefined || previous.line === undefined) {
    return rejectRemoval('предыдущая клиническая строка отсутствует или не сопоставлена')
  }

  if (coverageUnderBand(previous.line.bounds, band) > CLINICAL_MAX_COVERAGE) {
    return rejectRemoval('предыдущая клиническая строка заходит на панель')
  }

  const removed: RemovedMedicalHistoryFragment = {
    type: 'clock-line',
    lineOrder: line.order,
    blockIds: nonEmptyBlocks.map((block) => block.id),
    text,
    coverage: nonEmptyBlocks.map((block) =>
      hasTextBlockBounds(block) ? coverageUnderBand(block.bounds, band) : 0,
    ),
    confidence: lowestConfidence(nonEmptyBlocks),
    gap: null,
    threshold: null,
    reason: CLOCK_LINE_REASON,
  }

  return { removed: true, items: items.slice(0, lastIndex), fragment: removed }
}

/**
 * Remove a detached right-edge run from the last native line.
 *
 * The last line is split into spatial runs; only the trailing run is removed,
 * and only when it is a single short lexeme without a digit or a colon, the OCR
 * distrusts it, every block of the run lies on the panel, and the preceding run
 * carries meaningful text off the panel. When several fragments qualify or the
 * whole line lies on the dark background the rule does not fire, so a real
 * word is never cut off a line that merely touches the panel.
 */
function removeDetachedUiRun(
  items: readonly MedicalHistoryItem[],
  band: BottomInterfaceBand,
): MedicalHistoryRemovalRule {
  const lastIndex = items.length - 1
  const last = items[lastIndex]

  if (last === undefined || last.line === undefined) {
    return rejectRemoval('последняя строка не сопоставлена со строкой макета')
  }

  const line = last.line
  const runs = splitNativeLineRuns(line)

  if (runs.length < 2) {
    return rejectRemoval('в последней строке нет отделённых пространственных фрагментов')
  }

  const lastRun = runs[runs.length - 1]!
  const previousRun = runs[runs.length - 2]!

  if (lastRun.leadingGap <= lastRun.threshold) {
    return rejectRemoval('замыкающий фрагмент не отделён достаточным горизонтальным разрывом')
  }

  if (!DETACHED_RUN_TEXT_PATTERN.test(lastRun.text.trim())) {
    return rejectRemoval('замыкающий фрагмент не является коротким отделённым словом')
  }

  if (lastRun.confidence === null || lastRun.confidence >= DETACHED_RUN_MAX_CONFIDENCE) {
    return rejectRemoval('замыкающий фрагмент распознан достаточно уверенно')
  }

  if (DETACHED_RUN_TEXT_PATTERN.test(previousRun.text.trim()) || isNoiseText(previousRun.text)) {
    return rejectRemoval('предыдущий фрагмент не несёт осмысленного текста')
  }

  if (coverageUnderBand(previousRun.bounds, band) > CLINICAL_MAX_COVERAGE) {
    return rejectRemoval('предыдущий фрагмент заходит на панель')
  }

  const blocksById = new Map(line.blocks.map((block) => [block.id, block]))
  const runBlocks = lastRun.blockIds.map((id) => blocksById.get(id))

  if (runBlocks.some((block) => block === undefined)) {
    return rejectRemoval('блок замыкающего фрагмента не найден в строке')
  }

  const coverages: number[] = []
  for (const block of runBlocks) {
    if (block === undefined || !hasTextBlockBounds(block)) {
      return rejectRemoval('у блока замыкающего фрагмента нет ограничивающего прямоугольника')
    }

    const coverage = coverageUnderBand(block.bounds, band)
    const centerX = block.bounds.x + block.bounds.width / 2

    if (coverage < DETACHED_RUN_MIN_BLOCK_COVERAGE || centerX < panelRightStart(band)) {
      return rejectRemoval('блок замыкающего фрагмента лежит под панелью не полностью')
    }

    coverages.push(coverage)
  }

  const removedBlockIds = new Set(lastRun.blockIds)
  const keptBlocks: (TextBlock & { readonly bounds: TextBounds })[] = []

  for (const block of line.blocks) {
    if (removedBlockIds.has(block.id)) {
      continue
    }

    if (!hasTextBlockBounds(block)) {
      return rejectRemoval('у оставшегося блока нет ограничивающего прямоугольника')
    }

    keptBlocks.push(block)
  }

  const keptText = keptBlocks
    .map((block) => block.text.trim())
    .filter((value) => value.length > 0)
    .join(' ')

  if (keptText.length === 0) {
    return rejectRemoval('после отделения фрагмента не остаётся текста')
  }

  const keptLine: TextLine = {
    ...line,
    text: keptText,
    bounds: unionBounds(keptBlocks.map((block) => block.bounds)),
    blocks: keptBlocks,
  }

  const keptItem: MedicalHistoryItem = {
    ...last,
    text: keptText,
    noisy: isNoisyLine(keptLine),
    line: keptLine,
  }

  const removed: RemovedMedicalHistoryFragment = {
    type: 'detached-ui-run',
    lineOrder: line.order,
    blockIds: [...lastRun.blockIds],
    text: lastRun.text,
    coverage: coverages,
    confidence: lastRun.confidence,
    gap: lastRun.leadingGap,
    threshold: lastRun.threshold,
    reason: DETACHED_RUN_REASON,
  }

  return { removed: true, items: [...items.slice(0, lastIndex), keptItem], fragment: removed }
}

/** Build a rejection outcome for a bottom-interface removal rule. */
function rejectRemoval(reason: string): MedicalHistoryRemovalRule {
  return { removed: false, reason }
}

/** Check that a band carries finite, consistent geometry before it is used. */
function isUsableBand(band: BottomInterfaceBand): boolean {
  return (
    Number.isFinite(band.rasterWidth) &&
    band.rasterWidth > 0 &&
    Number.isFinite(band.rasterHeight) &&
    band.rasterHeight > 0 &&
    Number.isFinite(band.xFrom) &&
    Number.isFinite(band.xTo) &&
    band.xFrom < band.xTo &&
    Number.isFinite(band.intercept) &&
    Number.isFinite(band.slope)
  )
}

/** Lowest reported confidence of a list of blocks, or `null` when any is missing. */
function lowestConfidence(blocks: readonly TextBlock[]): number | null {
  let lowest: number | null = null

  for (const block of blocks) {
    if (typeof block.confidence !== 'number' || !Number.isFinite(block.confidence)) {
      return null
    }
    lowest = lowest === null ? block.confidence : Math.min(lowest, block.confidence)
  }

  return lowest
}

/**
 * Drop the trailing run of noise items, keeping the order of the rest.
 *
 * Only the tail is trimmed: a noise line in the middle of the body is kept, so
 * the paragraph's text is never cut in the middle.
 */
function trimTrailingNoise(items: readonly MedicalHistoryItem[]): MedicalHistoryItem[] {
  let end = items.length

  while (end > 0 && items[end - 1]?.noisy === true) {
    end -= 1
  }

  return items.slice(0, end)
}

/**
 * Recompute the paragraph of every item from the geometry of its layout line.
 *
 * When every body line is matched to a layout line, a paragraph boundary is
 * placed between two consecutive lines whose vertical gap is wider than the
 * height of the taller of the two. Otherwise — for example when the layout is
 * missing — the paragraphs computed from the blank lines are kept unchanged.
 */
function applyGeometryParagraphs(items: readonly MedicalHistoryItem[]): MedicalHistoryItem[] {
  const bounds = layoutLineBounds(items)

  if (bounds === null) {
    return [...items]
  }

  let paragraph = 0

  return items.map((item, index) => {
    if (index > 0) {
      const previous = bounds[index - 1]
      const current = bounds[index]

      if (previous && current && isParagraphBreak(previous, current)) {
        paragraph += 1
      }
    }

    return { ...item, paragraph }
  })
}

/** Collect the bounds of every item's layout line, or `null` when one is missing. */
function layoutLineBounds(items: readonly MedicalHistoryItem[]): TextBounds[] | null {
  const bounds: TextBounds[] = []

  for (const item of items) {
    if (item.line === undefined) {
      return null
    }

    bounds.push(item.line.bounds)
  }

  return bounds
}

/** Check whether two consecutive lines are separated by a paragraph gap. */
function isParagraphBreak(previous: TextBounds, current: TextBounds): boolean {
  const threshold = Math.max(1, previous.height, current.height)
  return verticalGap(previous, current) > threshold
}

/**
 * Split a section body into paragraphs of normalized lines.
 *
 * A blank line — a line that holds nothing but spaces and tabs — separates two
 * paragraphs. Every other line is trimmed and its internal runs of whitespace
 * are collapsed into a single space; empty paragraphs are dropped, so a body of
 * blank lines yields no paragraph at all.
 */
function splitMedicalHistoryParagraphs(text: string): string[][] {
  const normalized = text.replace(/\r\n|\r/gu, '\n')
  const paragraphs: string[][] = []

  for (const block of normalized.split(/\n[ \t]*\n/gu)) {
    const lines = block
      .split('\n')
      .map(normalizeLineText)
      .filter((line) => line.length > 0)

    if (lines.length > 0) {
      paragraphs.push(lines)
    }
  }

  return paragraphs
}

/** Trim a line and collapse its internal runs of whitespace into one space. */
function normalizeLineText(line: string): string {
  return line.replace(/\s+/gu, ' ').trim()
}

/**
 * Check whether a layout line is trailing OCR noise.
 *
 * A line that carries a digit is never noise. Otherwise a line is noise when
 * every block it carries is noise; a line without blocks falls back to the
 * textual shape of its own text. A block is noise when its confidence is below
 * {@link MEDICAL_HISTORY_MIN_CONFIDENCE} or when its text holds no real word.
 */
function isNoisyLine(line: TextLine): boolean {
  if (DIGIT_PATTERN.test(line.text)) {
    return false
  }

  const blocks = line.blocks.filter((block) => block.text.trim().length > 0)

  if (blocks.length === 0) {
    return isNoiseText(line.text)
  }

  return blocks.every(isNoisyBlock)
}

/** Check whether a single recognized block looks like OCR noise. */
function isNoisyBlock(block: TextBlock): boolean {
  if (block.confidence !== undefined && block.confidence < MEDICAL_HISTORY_MIN_CONFIDENCE) {
    return true
  }

  return isNoiseText(block.text)
}

/**
 * Check whether a text is OCR noise rather than real content.
 *
 * A text with a digit is never noise: dates, numbers and measurements such as
 * `01.01.2024` or `АД 180/100` are real content that OCR usually recognizes
 * correctly. Otherwise the text is noise when it holds no letter token at all
 * or when every token is a {@link isScrambleToken scramble}; a single ordinary
 * word is enough to keep it.
 */
function isNoiseText(text: string): boolean {
  if (DIGIT_PATTERN.test(text)) {
    return false
  }

  const tokens = text.match(WORD_TOKEN_PATTERN) ?? []

  if (tokens.length === 0) {
    return true
  }

  return tokens.every(isScrambleToken)
}

/**
 * Check whether a token is an OCR fragment rather than a real word.
 *
 * Three shapes are rejected: a letter repeated such as `EEE`, a case mix that
 * no real word uses such as `fI` or `tY`, and a two-letter consonant-only
 * fragment such as `RT` or `TY`. Everything else is kept: a two-letter word
 * with a vowel, an all-uppercase abbreviation of three or more letters such as
 * `МРТ`, `УЗИ` or `ЭКГ`, and a single-letter word such as `я`. A real word of
 * the paragraph is therefore never mistaken for a fragment.
 */
function isScrambleToken(token: string): boolean {
  if (REPEATED_LETTER_PATTERN.test(token)) {
    return true
  }

  if (hasScrambledCase(token)) {
    return true
  }

  return token.length === 2 && !hasVowel(token)
}

/**
 * Check whether a token mixes letter cases in the way OCR fragments do.
 *
 * An ordinary word is all lowercase, all uppercase or title-cased (a capital
 * followed by lowercase letters), so a token such as `fI` or `tY` is rejected
 * while `Пациент` and `МРТ` are not.
 */
function hasScrambledCase(token: string): boolean {
  const lower = token.toLowerCase()
  const upper = token.toUpperCase()

  if (token === lower || token === upper) {
    return false
  }

  const first = token.charAt(0)
  return !(first === first.toUpperCase() && token.slice(1) === token.slice(1).toLowerCase())
}

/** Check whether a token carries at least one vowel. */
function hasVowel(token: string): boolean {
  return [...token.toLowerCase()].some((character) => WORD_VOWELS.has(character))
}
