// Raw-OCR aggregate metrics of the comparative regression scenario.
//
// Beyond the four extracted fields, the task asks how complete the recognised
// text is, how well the coordinates are covered and whether the reading order
// is consistent. Those questions are answered from the diagnostic report the
// application already produces, but the report itself carries recognised
// medical text, so it must never reach a CI artifact or a report.
//
// This module therefore reduces the report to numbers only. It parses the
// diagnostic text, which has a stable structure rendered by the application
// diagnostics service, and returns per-engine aggregates: text length, line
// and block coverage, coordinate coverage and reading-order consistency. No
// recognised word, name, diagnosis or any other medical value ever leaves this
// module: only counts and ratios do.
//
// The parser is tolerant: a section that is absent or malformed yields zeros
// instead of throwing, so a diagnostics format change degrades the metrics
// rather than breaking the whole comparison.

/** Header that starts the description of one document. */
const FILE_MARKER = /^FILE: (.+)$/

/** Header that starts a diagnostic section, for example `[2] LAYOUT ANALYSIS`. */
const SECTION_MARKER = /^\[\d+\] /

/** Header of one recognised OCR block, for example `Block 1:`. */
const BLOCK_MARKER = /^Block \d+:$/

/** Header of one layout line, for example `Line 1 (order 0): text`. */
const LAYOUT_LINE_MARKER = /^Line \d+ \(order (\d+)\):/

/**
 * Headers that start a new layout item but are not the geometric lines whose
 * coordinates the metrics count: reconstructed paragraphs and the native
 * Tesseract lines and paragraphs.
 *
 * They must break the association between a layout line and the bounding-box
 * line that follows it, otherwise the coordinates of a paragraph or a native
 * line are attributed to the preceding geometric line and the coverage ratio
 * can exceed 100%.
 */
const OTHER_LAYOUT_ITEM_MARKER =
  /^(?:Paragraph \d+ \(order \d+\):|Native (?:line|paragraph) \d+ \(order \d+\):)/

/**
 * Sub-section headers that start a new block of content. They reset the pending
 * item so a bounding-box line is only ever attributed to the item that directly
 * precedes it.
 */
const SUBSECTION_MARKER =
  /^(?:Recognized blocks:|Resulting lines \(fed to the structure analyzer\):|Resulting paragraphs \(fed to the structure analyzer\):|Native Tesseract lines:|Native Tesseract paragraphs:|Reading order text:)/

/**
 * Line that introduces or describes the bounded small-text contrast probe.
 *
 * The probe is evidence only: its alternative confidences come from a different
 * preprocessing variant and are not calibrated against the baseline, so any
 * probe line ends the current block or line item. This keeps the baseline
 * confidence aggregates from ever mixing in an alternative confidence rendered
 * next to a block.
 */
const CONTRAST_PROBE_MARKER = /^\s*Contrast probe/

/** Line that introduces the full recognised text of a document. */
const FULL_TEXT_MARKER = /^Full text:/

/** Line that ends the full recognised text. */
const RECOGNIZED_BLOCKS_MARKER = /^Recognized blocks:/

/** Line that carries a bounding box. */
const BOUNDS_MARKER = /^\s*Bounding box: /

/** Line that carries a block confidence. */
const CONFIDENCE_MARKER = /^\s*Confidence: (\S+)/

/** Header that starts the source-text geometry sub-section of a document. */
const GEOMETRY_HEADER = /^\s*Source text geometry:\s*$/

/** Line that starts the raw or effective geometry set of the sub-section. */
const GEOMETRY_SCOPE_MARKER = /^\s*(Raw|Effective):\s*$/

/** Line that reports a raw or effective geometry set as unavailable. */
const GEOMETRY_SCOPE_UNAVAILABLE_MARKER = /^\s*(Raw|Effective):\s*unavailable\s*$/

/** Line that carries one labelled geometry figure. */
const GEOMETRY_FIELD_MARKER = /^\s+([A-Za-z0-9][A-Za-z0-9 ]*?):\s*(.*)$/

/**
 * Labels of the geometry figures and the keys they populate.
 *
 * Only these labels are read as numbers; the remaining geometry lines (basis,
 * kind, reason, source image) are metadata and are handled separately.
 */
const GEOMETRY_FIELD_KEYS = {
  'total blocks': 'totalBlocks',
  'eligible blocks': 'eligibleCount',
  'median thickness': 'medianThicknessPx',
  'p10 thickness': 'p10ThicknessPx',
  'median length per character': 'medianLengthPerCharacterPx',
  'small thickness blocks': 'smallThicknessCount',
  'valid confidence blocks': 'validConfidenceCount',
  'median confidence': 'medianConfidence',
}

/** Build an empty geometry set with every figure unmeasured. */
function emptyGeometrySet() {
  return {
    totalBlocks: null,
    eligibleCount: null,
    medianThicknessPx: null,
    p10ThicknessPx: null,
    medianLengthPerCharacterPx: null,
    smallThicknessCount: null,
    validConfidenceCount: null,
    medianConfidence: null,
  }
}

/** Parse a leading number from a geometry value, or `null` when it is absent. */
function parseGeometryNumber(value) {
  if (value === '' || value === '—') {
    return null
  }
  const match = /-?\d+(?:\.\d+)?/.exec(value)
  if (match === null) {
    return null
  }
  const number = Number(match[0])
  return Number.isFinite(number) ? number : null
}

/**
 * Parse the diagnostic report into per-document aggregate figures.
 *
 * The returned structure contains numbers only. The recognised text itself is
 * never retained: its length is measured while parsing and the text is dropped.
 *
 * Args:
 *   text: Content of a diagnostic report produced by the application.
 *
 * Returns:
 *   One entry per described document, in report order.
 */
export function parseDiagnosticsDocuments(text) {
  const lines = String(text).split(/\r\n?|\n/)
  const documents = []
  let current = null
  let inFullText = false
  let fullTextLength = 0
  let pendingBlock = null
  let pendingLayoutLine = null
  let inGeometry = false
  let geometryScope = null

  const startDocument = (fileName) => {
    current = {
      fileName,
      characters: 0,
      blocks: { total: 0, withBounds: 0, confidences: [] },
      layoutLines: { total: 0, withBounds: 0, orders: [] },
      geometry: null,
    }
    inFullText = false
    fullTextLength = 0
    pendingBlock = null
    pendingLayoutLine = null
    inGeometry = false
    geometryScope = null
    documents.push(current)
  }

  for (const line of lines) {
    const fileMatch = FILE_MARKER.exec(line)
    if (fileMatch !== null) {
      if (current !== null) {
        current.characters = fullTextLength
      }
      startDocument(fileMatch[1].trim())
      continue
    }

    if (current === null) {
      continue
    }

    if (GEOMETRY_HEADER.test(line)) {
      current.geometry = { kind: null, unavailableReason: null, raw: null, effective: null }
      geometryScope = null
      inGeometry = true
      continue
    }

    if (inGeometry) {
      if (SECTION_MARKER.test(line)) {
        inGeometry = false
        geometryScope = null
      } else {
        const unavailable = GEOMETRY_SCOPE_UNAVAILABLE_MARKER.exec(line)
        if (unavailable !== null) {
          geometryScope = null
          continue
        }

        const scope = GEOMETRY_SCOPE_MARKER.exec(line)
        if (scope !== null) {
          geometryScope = scope[1].toLowerCase()
          current.geometry[geometryScope] = emptyGeometrySet()
          continue
        }

        const field = GEOMETRY_FIELD_MARKER.exec(line)
        if (field !== null) {
          const label = field[1].trim().toLowerCase()
          const value = field[2].trim()
          if (label === 'kind') {
            current.geometry.kind = value
          } else if (label === 'reason') {
            current.geometry.unavailableReason = value === '—' ? null : value
          } else if (geometryScope !== null && GEOMETRY_FIELD_KEYS[label] !== undefined) {
            current.geometry[geometryScope][GEOMETRY_FIELD_KEYS[label]] = parseGeometryNumber(value)
          }
          continue
        }

        // A line that is not part of the geometry sub-section ends it and is
        // processed normally below.
        inGeometry = false
        geometryScope = null
      }
    }

    if (SECTION_MARKER.test(line)) {
      inFullText = false
      pendingBlock = null
      pendingLayoutLine = null
      continue
    }

    if (FULL_TEXT_MARKER.test(line)) {
      inFullText = true
      fullTextLength = 0
      continue
    }

    if (inFullText) {
      if (RECOGNIZED_BLOCKS_MARKER.test(line) || BLOCK_MARKER.test(line)) {
        inFullText = false
      } else {
        fullTextLength += line.length + 1
        continue
      }
    }

    if (BLOCK_MARKER.test(line)) {
      current.blocks.total += 1
      pendingBlock = current.blocks
      pendingLayoutLine = null
      continue
    }

    const layoutMatch = LAYOUT_LINE_MARKER.exec(line)
    if (layoutMatch !== null) {
      current.layoutLines.total += 1
      current.layoutLines.orders.push(Number(layoutMatch[1]))
      pendingLayoutLine = current.layoutLines
      pendingBlock = null
      continue
    }

    // A paragraph, a native line or a sub-section header ends the current item,
    // so the bounding-box line that follows cannot be attributed to the item
    // before it.
    if (
      OTHER_LAYOUT_ITEM_MARKER.test(line) ||
      SUBSECTION_MARKER.test(line) ||
      CONTRAST_PROBE_MARKER.test(line)
    ) {
      pendingBlock = null
      pendingLayoutLine = null
      continue
    }

    if (BOUNDS_MARKER.test(line)) {
      if (pendingBlock !== null) {
        pendingBlock.withBounds += 1
      }
      if (pendingLayoutLine !== null) {
        pendingLayoutLine.withBounds += 1
      }
      continue
    }

    const confidenceMatch = CONFIDENCE_MARKER.exec(line)
    if (confidenceMatch !== null && pendingBlock !== null) {
      const value = Number(confidenceMatch[1])
      if (Number.isFinite(value)) {
        pendingBlock.confidences.push(value)
      }
    }
  }

  if (current !== null) {
    current.characters = fullTextLength
  }

  return documents
}

/**
 * Reduce parsed documents to engine-level aggregate metrics.
 *
 * Every figure is a count, a ratio or a timing-free statistic, so the result is
 * safe to publish. The reading-order ratio is the fraction of documents whose
 * layout line order values strictly increase, which indicates a consistent
 * reading order.
 *
 * Args:
 *   documents: Documents returned by {@link parseDiagnosticsDocuments}.
 *
 * Returns:
 *   The aggregate metrics of the engine.
 */
export function summarizeRawMetrics(documents) {
  const total = documents.length
  const characters = documents.map((document) => document.characters)
  const blocksTotal = documents.reduce((sum, document) => sum + document.blocks.total, 0)
  const blocksWithBounds = documents.reduce((sum, document) => sum + document.blocks.withBounds, 0)
  const layoutLinesTotal = documents.reduce((sum, document) => sum + document.layoutLines.total, 0)
  const layoutLinesWithBounds = documents.reduce(
    (sum, document) => sum + document.layoutLines.withBounds,
    0,
  )
  const confidences = documents.flatMap((document) => document.blocks.confidences)
  const orderedDocuments = documents.filter((document) =>
    isStrictlyIncreasing(document.layoutLines.orders),
  )
  const geometryRaw = summarizeGeometry(documents, 'raw')
  const geometryEffective = summarizeGeometry(documents, 'effective')

  return {
    documents: total,
    characters: {
      total: characters.reduce((sum, value) => sum + value, 0),
      min: total === 0 ? null : Math.min(...characters),
      max: total === 0 ? null : Math.max(...characters),
      mean: total === 0 ? null : characters.reduce((sum, value) => sum + value, 0) / total,
    },
    blocks: {
      total: blocksTotal,
      withBounds: blocksWithBounds,
      boundsRatio: ratio(blocksWithBounds, blocksTotal),
      confidence: {
        count: confidences.length,
        mean:
          confidences.length === 0
            ? null
            : confidences.reduce((sum, value) => sum + value, 0) / confidences.length,
      },
    },
    layoutLines: {
      total: layoutLinesTotal,
      withBounds: layoutLinesWithBounds,
      boundsRatio: ratio(layoutLinesWithBounds, layoutLinesTotal),
      orderedRatio: ratio(orderedDocuments.length, total),
    },
    geometry: {
      raw: geometryRaw,
      effective: geometryEffective,
    },
  }
}

/**
 * Aggregate the source-text geometry of one view across documents.
 *
 * Only documents whose geometry set was actually measured are counted, so a
 * report that predates the measurement, or a document whose blocks are words
 * rather than lines, contributes to `documents` but never to the medians as a
 * zero. The counts are summed and the small-thickness fraction is derived from
 * the summed eligible and small counts, so the result is never presented as a
 * CER or WER figure.
 *
 * Args:
 *   documents: Documents returned by {@link parseDiagnosticsDocuments}.
 *   scope: View to aggregate, `raw` or `effective`.
 *
 * Returns:
 *   The aggregate geometry figures of the view.
 */
function summarizeGeometry(documents, scope) {
  const sets = documents
    .map((document) => document.geometry?.[scope] ?? null)
    .filter((set) => set !== null && set.totalBlocks !== null)

  const thicknesses = sets.map((set) => set.medianThicknessPx).filter((value) => value !== null)
  const lengthsPerCharacter = sets
    .map((set) => set.medianLengthPerCharacterPx)
    .filter((value) => value !== null)
  const confidences = sets.map((set) => set.medianConfidence).filter((value) => value !== null)

  const totalBlocks = sets.reduce((sum, set) => sum + (set.totalBlocks ?? 0), 0)
  const eligibleCount = sets.reduce((sum, set) => sum + (set.eligibleCount ?? 0), 0)
  const smallThicknessCount = sets.reduce((sum, set) => sum + (set.smallThicknessCount ?? 0), 0)
  const validConfidenceCount = sets.reduce((sum, set) => sum + (set.validConfidenceCount ?? 0), 0)

  return {
    availableDocuments: sets.length,
    medianThicknessPx: median(thicknesses),
    medianLengthPerCharacterPx: median(lengthsPerCharacter),
    totalBlocks,
    eligibleCount,
    smallThicknessCount,
    smallThicknessFraction: ratio(smallThicknessCount, eligibleCount),
    validConfidenceCount,
    medianConfidence: median(confidences),
  }
}

/** Median of a list, averaging the two central values for an even size. */
function median(values) {
  if (values.length === 0) {
    return null
  }

  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

/** Compute a ratio, or `null` when the denominator is zero. */
function ratio(numerator, denominator) {
  return denominator === 0 ? null : numerator / denominator
}

/** Check whether a list of numbers strictly increases. */
function isStrictlyIncreasing(values) {
  for (let index = 1; index < values.length; index += 1) {
    if (values[index] <= values[index - 1]) {
      return false
    }
  }
  return true
}
