import type { DocumentRegionSelection } from '@/domain/document/DocumentRegionSelection.ts'
import type { TextBounds } from '@/domain/document/TextBounds.ts'
import { matchSectionCaptionBlock } from '@/domain/document/sectionCaptions.ts'
import { coverageUnderBand, type BottomInterfaceBand } from '@/domain/ocr/BottomInterfaceBand.ts'
import type { TextBlock } from '@/domain/ocr/OCRDocument.ts'
import { estimateColumnLeft } from '@confidentscan/text-layout'

type LocatedBlock = TextBlock & { readonly bounds: TextBounds }
type RegionStatus = DocumentRegionSelection['sidebar']
interface Selection {
  readonly status: RegionStatus
  readonly reason: string
  readonly blocks: readonly LocatedBlock[]
}

/**
 * The same left-edge reference used by the tilted-flow ordering.
 *
 * The estimate is application-free, so it is defined once in
 * `@confidentscan/text-layout` and re-exported here to keep the previous import path.
 */
export { estimateColumnLeft } from '@confidentscan/text-layout'

/** Fraction of the image width above which a block is treated as a long line. */
const LONG_LINE_RATIO = 0.35

/**
 * Select only blocks for the geometric layout, retaining all raw OCR evidence.
 * A region without corroborating layout and raster evidence never loses text.
 */
export function selectDocumentRegions(
  blocks: readonly LocatedBlock[],
  imageWidth: number | undefined,
  imageHeight: number | undefined,
  nominalHeight: number,
  band: BottomInterfaceBand | null | undefined,
): { blocks: readonly LocatedBlock[]; diagnostics: DocumentRegionSelection } {
  const excluded: DocumentRegionSelection['excluded'][number][] = []
  if (
    imageWidth === undefined ||
    imageHeight === undefined ||
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight) ||
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    !Number.isFinite(nominalHeight) ||
    nominalHeight <= 0
  ) {
    return {
      blocks,
      diagnostics: {
        sidebar: 'unavailable',
        bottomPanel: 'unavailable',
        excluded,
        sidebarReason: 'invalid image dimensions or nominal height',
        bottomPanelReason: 'invalid image dimensions or nominal height',
        column: {
          source: 'unavailable',
          xRef: null,
          nominalHeight: null,
          longBlocks: 0,
          supportingLongBlocks: 0,
          supportRatio: null,
        },
      },
    }
  }

  const xRef = estimateColumnLeft(
    blocks.map((block) => block.bounds),
    imageWidth,
  )
  const long = blocks.filter((block) => block.bounds.width >= LONG_LINE_RATIO * imageWidth)
  const supporting =
    xRef === null
      ? []
      : long.filter((block) => Math.abs(block.bounds.x - xRef) <= 2 * nominalHeight)
  const sidebar = selectSidebar(blocks, nominalHeight, xRef, long, supporting)
  const sidebarIds = new Set(sidebar.blocks.map((block) => block.id))
  const main = blocks.filter((block) => !sidebarIds.has(block.id))
  const panel = selectPanel(main, imageWidth, imageHeight, nominalHeight, band)
  const panelIds = new Set(panel.blocks.map((block) => block.id))

  for (const block of sidebar.blocks) {
    excluded.push({ blockId: block.id, reason: 'sidebar' })
  }
  for (const block of panel.blocks) {
    excluded.push({ blockId: block.id, reason: 'bottom-panel' })
  }

  return {
    blocks: main.filter((block) => !panelIds.has(block.id)),
    diagnostics: {
      sidebar: sidebar.status,
      bottomPanel: panel.status,
      excluded,
      sidebarReason: sidebar.reason,
      bottomPanelReason: panel.reason,
      column: {
        source: xRef === null ? 'unavailable' : 'long-block-left-median',
        xRef,
        nominalHeight,
        longBlocks: long.length,
        supportingLongBlocks: supporting.length,
        supportRatio: long.length === 0 ? null : supporting.length / long.length,
      },
    },
  }
}

function none(status: RegionStatus, reason: string): Selection {
  return { status, reason, blocks: [] }
}

function centerY(block: LocatedBlock): number {
  return block.bounds.y + block.bounds.height / 2
}

function right(block: LocatedBlock): number {
  return block.bounds.x + block.bounds.width
}

function caption(block: LocatedBlock) {
  return matchSectionCaptionBlock([block.text])?.key
}

function selectSidebar(
  blocks: readonly LocatedBlock[],
  h: number,
  xRef: number | null,
  long: readonly LocatedBlock[],
  supporting: readonly LocatedBlock[],
): Selection {
  if (xRef === null) {
    return none('ambiguous', 'no long blocks for the column reference')
  }

  // Never resolve competing long columns on the basis of short text or name content.
  if (supporting.length < 3 || supporting.length < 0.75 * long.length) {
    return none('ambiguous', 'insufficient agreement of long blocks')
  }

  const left = blocks.filter((block) => right(block) < xRef - 2 * h)
  const mainRight = Math.max(...supporting.map(right))
  const rightSide = blocks.filter((block) => block.bounds.x > mainRight + 2 * h)
  if (left.length < 3) {
    return none(
      left.length > 0 || rightSide.length >= 3 ? 'ambiguous' : 'not-detected',
      'no sufficiently supported left-side cluster',
    )
  }

  const main = blocks.filter((block) => Math.abs(block.bounds.x - xRef) <= 2 * h)
  const headings = new Set(main.map(caption).filter((key) => key !== undefined))
  if (headings.size < 2) {
    return none('ambiguous', 'fewer than two distinct main-column headings')
  }

  // Use a broad vertical overlap with the document, not the exact Y of a heading.
  const top = Math.min(...main.map(centerY))
  const bottom = Math.max(...main.map(centerY))
  const side = left.filter((block) => centerY(block) >= top && centerY(block) <= bottom)
  if (side.length < 4) {
    return none('ambiguous', 'too few vertically overlapping side blocks')
  }

  // Protect short numeric values, field labels, list markers and text spanning
  // the proposed boundary. Only repeated compact, aligned fragments qualify.
  const eligible = side.filter((block) => {
    const value = block.text.trim()
    return (
      block.bounds.width <= 9 * h &&
      block.bounds.height <= 2.5 * h &&
      value.length >= 3 &&
      value.length <= 32 &&
      /\p{L}{2}/u.test(value) &&
      !/:/u.test(value) &&
      (value.match(/\d/gu)?.length ?? 0) <= 0.25 * value.length &&
      !/^\d/u.test(value) &&
      (value.match(/\p{L}/gu)?.length ?? 0) >= 3 &&
      caption(block) === undefined
    )
  })
  if (eligible.length < 4) {
    return none('ambiguous', 'too few eligible compact fragments')
  }

  const minLeft = Math.min(...eligible.map((block) => block.bounds.x))
  const aligned = eligible.filter((block) => block.bounds.x - minLeft <= 1.5 * h)
  if (aligned.length < 4 || aligned.length < 0.75 * eligible.length) {
    return none('ambiguous', 'side fragments do not share a left edge')
  }
  // Labels or numeric table values in the same aligned cluster are contrary
  // evidence; an isolated icon elsewhere in the gutter is not.
  if (
    side.some(
      (block) =>
        block.bounds.x >= minLeft - h &&
        block.bounds.x <= minLeft + 1.5 * h &&
        !aligned.includes(block),
    )
  ) {
    return none('ambiguous', 'aligned side cluster contains protected values or labels')
  }

  const sideTop = Math.min(...aligned.map(centerY))
  const sideBottom = Math.max(...aligned.map(centerY))
  const rows = aligned.map(centerY).sort((a, b) => a - b)
  let separatedRows = 1
  let lastRow = rows[0]!
  for (const row of rows) {
    if (row - lastRow >= h) {
      separatedRows += 1
      lastRow = row
    }
  }
  const longInRange = supporting.filter(
    (block) => centerY(block) >= sideTop - h && centerY(block) <= sideBottom + h,
  )
  if (separatedRows < 4 || sideBottom - sideTop < 5 * h || longInRange.length < 3) {
    return none('ambiguous', 'insufficient vertical distribution or main body support')
  }

  // A block crossing the empty gutter in the same vertical range is evidence
  // against a separate region (e.g. a table with left labels).
  const sideRight = Math.max(...aligned.map(right))
  const crossing = blocks.some(
    (block) =>
      centerY(block) >= sideTop - h &&
      centerY(block) <= sideBottom + h &&
      block.bounds.x <= sideRight &&
      right(block) > xRef - 2 * h,
  )
  if (crossing) {
    return none('ambiguous', 'a block crosses the proposed gutter')
  }

  // Only after the established sidebar is fully confirmed may the exclusion be
  // widened to the compact, vertically repeated icon fragments that sit beside
  // the confirmed rows. This never weakens the base rule.
  const companions = collectSidebarCompanions(blocks, side, aligned, h, xRef, sideTop, sideBottom)
  if (companions === null) {
    return {
      status: 'excluded',
      reason: 'main column and vertically repeated left cluster agree',
      blocks: aligned,
    }
  }

  return {
    status: 'excluded',
    reason: `main column and vertically repeated left cluster agree, plus ${companions.length} confirmed companion icons`,
    blocks: [...aligned, ...companions],
  }
}

/**
 * A companion candidate is a very short fragment (one or two letters, or one
 * or two non-alphanumeric glyphs). Digits, colons and known captions never
 * qualify, so single letters or numbers that may belong to the document are not
 * swept up by the compact-icon rule.
 */
function isCompanionIconText(text: string): boolean {
  const value = text.trim()
  if (value.length === 0 || /:/u.test(value)) {
    return false
  }
  if (/\p{L}/u.test(value)) {
    return /^\p{L}{1,2}$/u.test(value)
  }
  return /^[^\p{L}\d\s]{1,2}$/u.test(value)
}

/**
 * Find the compact icon fragments that sit immediately to the right of the
 * already confirmed sidebar rows, but only when they form an unambiguous,
 * vertically repeated group. Returns `null` (keep the base exclusion only) when
 * repeatability cannot be proven.
 */
function collectSidebarCompanions(
  blocks: readonly LocatedBlock[],
  side: readonly LocatedBlock[],
  aligned: readonly LocatedBlock[],
  h: number,
  xRef: number,
  sideTop: number,
  sideBottom: number,
): LocatedBlock[] | null {
  const candidates = side.filter(
    (block) =>
      !aligned.includes(block) &&
      right(block) < xRef - 2 * h &&
      centerY(block) >= sideTop - h &&
      centerY(block) <= sideBottom + h &&
      block.bounds.width <= 2 * h &&
      block.bounds.height <= 2.5 * h &&
      caption(block) === undefined &&
      isCompanionIconText(block.text),
  )
  if (candidates.length < 3) {
    return null
  }

  const matched: { readonly candidate: LocatedBlock; readonly companion: LocatedBlock }[] = []
  for (const candidate of candidates) {
    // Exactly one confirmed row may vouch for the candidate; proximity to two
    // rows, or to none, is not evidence.
    const matches = aligned.filter(
      (companion) =>
        candidate.bounds.x - right(companion) >= 0 &&
        candidate.bounds.x - right(companion) <= 3 * h &&
        Math.abs(centerY(candidate) - centerY(companion)) <= 0.5 * h,
    )
    if (matches.length > 1) {
      return null
    }
    if (matches.length === 1) {
      matched.push({ candidate, companion: matches[0]! })
    }
  }
  if (matched.length < 3) {
    return null
  }

  // Two candidates sharing a companion row is an ambiguous correspondence.
  const perCompanion = new Map<string, number>()
  for (const item of matched) {
    perCompanion.set(item.companion.id, (perCompanion.get(item.companion.id) ?? 0) + 1)
  }
  if ([...perCompanion.values()].some((count) => count > 1)) {
    return null
  }

  // The matched rows must be distinct lines, and the candidates must share a
  // single gutter. Comparing the full left-edge range (not a chained drift)
  // rejects competing clusters.
  const companionCenters = matched.map((item) => centerY(item.companion)).sort((a, b) => a - b)
  for (let index = 1; index < companionCenters.length; index += 1) {
    if (companionCenters[index]! - companionCenters[index - 1]! < h) {
      return null
    }
  }
  const candidateLefts = matched.map((item) => item.candidate.bounds.x)
  if (Math.max(...candidateLefts) - Math.min(...candidateLefts) > 1.5 * h) {
    return null
  }

  // No unrelated block in the group's vertical range may cross the main-column
  // boundary over the new gutter, mirroring the base `crossing` guard.
  const groupTop = Math.min(...matched.map((item) => centerY(item.candidate)))
  const groupBottom = Math.max(...matched.map((item) => centerY(item.candidate)))
  const clusterRight = Math.max(...matched.map((item) => right(item.candidate)))
  const groupIds = new Set(matched.map((item) => item.candidate.id))
  const contradiction = blocks.some(
    (block) =>
      !groupIds.has(block.id) &&
      centerY(block) >= groupTop - h &&
      centerY(block) <= groupBottom + h &&
      block.bounds.x <= clusterRight &&
      right(block) > xRef - 2 * h,
  )
  if (contradiction) {
    return null
  }

  return matched.map((item) => item.candidate)
}

const CLOCK = /^(?:[01]?\d|2[0-3]):[0-5]\d$/u
/** A compact interface glyph: no letters, digits or whitespace. */
const SYMBOL = /^[^\p{L}\p{N}\s]+$/u
/**
 * A full calendar date `d{1,2}.m{1,2}.yyyy`. The separator may be `.`, `/` or
 * `-`, but must be identical within the fragment; a fragment mixed with letters
 * or carrying a partial year never matches.
 */
const DATE = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4})$/u
/** Confidence below which a fragment is not treated as anchor evidence. */
const PANEL_CONFIDENCE = 80

interface PanelSupport {
  readonly nearby: readonly LocatedBlock[]
  readonly previousBody: boolean
}

/**
 * Shared anchor support: compact interface fragments near the anchor and a
 * preceding long clinical body off the band. Both the clock and the date anchor
 * use this exact geometry.
 */
function panelSupport(
  blocks: readonly LocatedBlock[],
  onPanel: readonly LocatedBlock[],
  anchor: LocatedBlock,
  width: number,
  h: number,
  band: BottomInterfaceBand,
): PanelSupport {
  const centerX = anchor.bounds.x + anchor.bounds.width / 2
  const nearby = onPanel.filter(
    (block) =>
      Math.abs(block.bounds.x + block.bounds.width / 2 - centerX) <= 12 * h &&
      Math.abs(centerY(block) - centerY(anchor)) <= 3 * h,
  )
  const previousBody = blocks.some(
    (block) =>
      block.bounds.width >= LONG_LINE_RATIO * width &&
      centerY(block) < centerY(anchor) &&
      centerY(anchor) - centerY(block) <= 8 * h &&
      coverageUnderBand(block.bounds, band) < 0.15,
  )
  return { nearby, previousBody }
}

/** A group must be a compact set of interface-shaped fragments. */
function isCompactPanelGroup(nearby: readonly LocatedBlock[], h: number): boolean {
  return !(
    nearby.length < 2 ||
    nearby.some(
      (block) =>
        block.text.trim().length > 24 ||
        block.bounds.width > 12 * h ||
        block.bounds.height > 3 * h ||
        !isPanelFragment(block.text),
    )
  )
}

/**
 * Check a full date fragment, including calendar correctness and leap years.
 * No concrete year or date from a photograph is assumed; only the calendar
 * rules of the recognized numbers.
 */
function isValidPanelDate(text: string): boolean {
  const match = DATE.exec(text)
  if (!match) {
    return false
  }
  const day = Number(match[1])
  const month = Number(match[3])
  const year = Number(match[4])
  if (month < 1 || month > 12 || day < 1) {
    return false
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day <= daysInMonth[month - 1]!
}

function selectPanel(
  blocks: readonly LocatedBlock[],
  width: number,
  height: number,
  h: number,
  band: BottomInterfaceBand | null | undefined,
): Selection {
  if (!band) {
    return none('not-detected', 'no fitted bottom band')
  }
  if (
    band.rasterWidth !== width ||
    band.rasterHeight !== height ||
    !Number.isFinite(band.xFrom) ||
    !Number.isFinite(band.xTo) ||
    band.xTo <= band.xFrom ||
    !Number.isFinite(band.intercept) ||
    !Number.isFinite(band.slope)
  ) {
    return none('unavailable', 'band does not match the source raster')
  }

  const rightStart = band.xFrom + 0.75 * (band.xTo - band.xFrom)
  const onPanel = blocks.filter(
    (block) =>
      block.bounds.x + block.bounds.width / 2 >= rightStart &&
      coverageUnderBand(block.bounds, band) >= 0.85,
  )
  const clocks = onPanel.filter(
    (block) => CLOCK.test(block.text.trim()) && (block.confidence ?? 0) >= PANEL_CONFIDENCE,
  )
  if (clocks.length > 1) {
    return none('ambiguous', 'no unique confident clock in the supported band')
  }
  if (clocks.length === 1) {
    const clock = clocks[0]!
    const { nearby, previousBody } = panelSupport(blocks, onPanel, clock, width, h, band)
    // A lone clock still belongs to the existing field-level rule. Do not drop
    // clinical prose, including any group containing such prose.
    if (!isCompactPanelGroup(nearby, h)) {
      return none('ambiguous', 'no compact group of interface-shaped fragments')
    }
    if (!previousBody) {
      return none('ambiguous', 'no preceding clinical body off the band')
    }
    return {
      status: 'excluded',
      reason: 'confirmed band, clock group and preceding body',
      blocks: nearby,
    }
  }
  return selectPanelByDate(blocks, onPanel, width, h, band)
}

/**
 * Alternative anchor when no confident clock was recognized: a single
 * confident calendar date corroborated by a nearby interface symbol. The date
 * alone, several dates, a numeric fragment or a clinical group never exclude.
 */
function selectPanelByDate(
  blocks: readonly LocatedBlock[],
  onPanel: readonly LocatedBlock[],
  width: number,
  h: number,
  band: BottomInterfaceBand,
): Selection {
  if (onPanel.length === 0) {
    return none('not-detected', 'no unique confident clock in the supported band')
  }

  // A single uncertain clock-shaped fragment is independent evidence and does
  // not block a date anchor; several of them compete and disqualify it.
  const clockLike = onPanel.filter((block) => CLOCK.test(block.text.trim()))
  if (clockLike.length > 1) {
    return none('ambiguous', 'competing clock-like fragments in the supported band')
  }

  // A single valid date is required: any second complete date, whatever its
  // confidence, is competing evidence.
  const dates = onPanel.filter((block) => isValidPanelDate(block.text.trim()))
  if (dates.length === 0) {
    return none('ambiguous', 'no confident date anchor in the supported band')
  }
  if (dates.length > 1) {
    return none('ambiguous', 'competing dates in the supported band')
  }
  const date = dates[0]!
  if ((date.confidence ?? 0) < PANEL_CONFIDENCE) {
    return none('ambiguous', 'no confident date anchor in the supported band')
  }

  const { nearby, previousBody } = panelSupport(blocks, onPanel, date, width, h, band)
  if (!isCompactPanelGroup(nearby, h)) {
    return none('ambiguous', 'no compact group of interface-shaped fragments')
  }

  const symbols = nearby.filter(
    (block) =>
      block.id !== date.id &&
      (block.confidence ?? 0) >= PANEL_CONFIDENCE &&
      SYMBOL.test(block.text.trim()),
  )
  if (symbols.length === 0) {
    return none('ambiguous', 'no symbolic fragment confirming the date anchor')
  }
  // Only the date and its confirmed symbols may be dropped; any other fragment
  // in the group is unconfirmed evidence against the date anchor.
  const confirmed = new Set<string>([date.id, ...symbols.map((block) => block.id)])
  if (nearby.some((block) => !confirmed.has(block.id))) {
    return none('ambiguous', 'date group contains unconfirmed fragments')
  }
  if (!previousBody) {
    return none('ambiguous', 'no preceding clinical body off the band')
  }

  return {
    status: 'excluded',
    reason: 'confirmed band, date and symbol group and preceding body',
    blocks: nearby,
  }
}

/** A group must consist of interface-shaped fragments, not arbitrary values. */
function isPanelFragment(text: string): boolean {
  const value = text.trim()
  if (CLOCK.test(value) || SYMBOL.test(value)) {
    return true
  }
  // OCR can collapse separators or confuse a date glyph with a letter. A
  // numeric fragment without a date separator is not adequate evidence.
  return (
    (value.match(/\d/gu)?.length ?? 0) >= 4 &&
    /[./-]/u.test(value) &&
    (value.match(/\p{L}/gu)?.length ?? 0) <= 2
  )
}
