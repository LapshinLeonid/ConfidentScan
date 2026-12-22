// Comparative analysis stage of the OCR regression scenario.
//
// After every configured OCR engine has been driven through the interface and
// its produced workbook has been compared with the reference set, this module
// turns the per-engine outcomes into one comparative report. It answers the
// question the task asks: which engine extracted the four target fields better,
// how the engines differ in performance, and what the operator should use.
//
// The comparison is deliberately accuracy-first: an engine is only ever called
// better when it matches strictly more reference fields, never because of an
// average confidence or a single number. Performance is used to break a tie in
// accuracy, and an engine that is unavailable is reported as an explicit error
// rather than a silent pass.
//
// Confidentiality is preserved: the comparative report carries field names,
// per-field match counts and timing/memory figures only. It never carries
// recognised values, expected values or raw OCR text, so it is safe for CI and
// SSH logs.

import { writeFileSync } from 'node:fs'

import { COMPARISON_FIELDS } from './compare.mjs'
import { formatHistoryMetrics } from './report.mjs'

/** File name of the comparative report inside a run directory. */
export const COMPARATIVE_REPORT_FILE_NAME = 'comparative-report.json'

/**
 * Error raised when the comparative report cannot be built or written.
 *
 * The {@link code} is stable and machine-readable; the message is intended for
 * a human and never contains medical values.
 */
export class ComparisonReportError extends Error {
  /**
   * Args:
   *   code: Stable machine-readable reason.
   *   message: Human-readable explanation.
   */
  constructor(code, message) {
    super(message)
    this.name = 'ComparisonReportError'
    this.code = code
  }
}

/**
 * Summarize the raw performance figures collected by the browser stage.
 *
 * Args:
 *   performance: Raw figures, or `null` when performance was not measured.
 *
 * Returns:
 *   The summarized figures, or `null`.
 */
export function summarizePerformance(performance) {
  if (performance === undefined || performance === null) {
    return null
  }

  const durations = Array.isArray(performance.perImageDurations)
    ? performance.perImageDurations.filter((value) => Number.isFinite(value) && value >= 0)
    : []

  return {
    initializationMs: toFiniteOrNull(performance.initializationMs),
    totalProcessingMs: toFiniteOrNull(performance.totalProcessingMs),
    peakMemoryBytes: toFiniteOrNull(performance.peakMemoryBytes),
    perImageMs:
      durations.length === 0
        ? null
        : {
            count: durations.length,
            min: Math.min(...durations),
            max: Math.max(...durations),
            mean: durations.reduce((sum, value) => sum + value, 0) / durations.length,
            median: median(durations),
          },
  }
}

/**
 * Build the metrics of a single engine from its comparison and performance.
 *
 * Args:
 *   options: Engine inputs.
 *   options.engineId: Identifier of the engine.
 *   options.comparison: Comparison result of the engine run.
 *   options.performance: Summarized or raw performance figures, or `null`.
 *   options.rawMetrics: Summarized raw-OCR aggregates, or `null` when they were
 *     not collected.
 *
 * Returns:
 *   The per-engine metrics, with an accuracy per target field.
 */
export function buildEngineMetrics({
  engineId,
  comparison,
  performance = null,
  rawMetrics = null,
}) {
  const total = comparison.summary.documents
  const mismatchesByField = new Map()
  for (const mismatch of comparison.summary.mismatches) {
    mismatchesByField.set(mismatch.field, (mismatchesByField.get(mismatch.field) ?? 0) + 1)
  }

  const fields = COMPARISON_FIELDS.map((field) => {
    const mismatched = mismatchesByField.get(field) ?? 0
    const matched = total - mismatched
    return {
      field,
      compared: total,
      matched,
      mismatched,
      accuracy: total === 0 ? null : matched / total,
    }
  })

  return {
    engineId,
    available: true,
    error: null,
    documents: {
      total,
      passed: comparison.summary.passed,
      failed: comparison.summary.failed,
    },
    fields,
    historyMetrics: comparison.summary.historyMetrics,
    performance: summarizePerformance(performance),
    rawMetrics: rawMetrics ?? null,
  }
}

/**
 * Build the metrics of an engine that could not be exercised.
 *
 * Args:
 *   options: Engine inputs.
 *   options.engineId: Identifier of the engine.
 *   options.error: Failure that prevented the run.
 *
 * Returns:
 *   The per-engine metrics marked as unavailable.
 */
export function buildUnavailableEngineMetrics({ engineId, error }) {
  return {
    engineId,
    available: false,
    error: { code: error.code ?? 'engine_error', message: error.message },
    documents: null,
    fields: null,
    performance: null,
    rawMetrics: null,
    historyMetrics: null,
  }
}

/**
 * Build the comparative report from the per-engine metrics.
 *
 * Args:
 *   options: Report inputs.
 *   options.startedAt: Moment the scenario started.
 *   options.finishedAt: Moment the report was assembled.
 *   options.appVersion: Build version of the application, or `null`.
 *   options.engines: Per-engine metrics, in configured order.
 *   options.artifacts: Paths of the artifacts saved by the run.
 *
 * Returns:
 *   The JSON-serializable comparative report, including conclusions and
 *   recommendations.
 */
export function buildComparativeReport({ startedAt, finishedAt, appVersion, engines, artifacts }) {
  const fieldComparison = COMPARISON_FIELDS.map((field) => {
    const byEngine = {}
    for (const engine of engines) {
      byEngine[engine.engineId] = engineAccuracy(engine, field)
    }
    return { field, byEngine, leaders: fieldLeaders(engines, field) }
  })

  const performanceComparison = buildPerformanceComparison(engines)

  return {
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    appVersion: appVersion ?? null,
    engines: engines.map(toSerializableEngine),
    fieldComparison,
    performanceComparison,
    conclusions: buildConclusions(engines, fieldComparison, performanceComparison),
    recommendations: buildRecommendations(engines, fieldComparison, performanceComparison),
    artifacts: {
      runDirectory: artifacts.runDirectory,
      comparativeReport: artifacts.comparativeReport,
      engines: artifacts.engines,
      detailedReport: artifacts.detailedReport ?? null,
    },
  }
}

/**
 * Serialize a comparative report as valid, human-readable JSON.
 *
 * Args:
 *   report: Report produced by {@link buildComparativeReport}.
 *
 * Returns:
 *   The pretty-printed JSON text, terminated by a newline.
 */
export function serializeComparativeReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`
}

/**
 * Write the comparative report into the run directory.
 *
 * Args:
 *   path: Absolute path of the comparative report file.
 *   report: Report produced by {@link buildComparativeReport}.
 *
 * Returns:
 *   The path that was written.
 *
 * Raises:
 *   ComparisonReportError: When the file cannot be written.
 */
export function writeComparativeReport(path, report) {
  try {
    writeFileSync(path, serializeComparativeReport(report), 'utf8')
  } catch {
    throw new ComparisonReportError(
      'comparative_report_write_failed',
      `Не удалось записать сравнительный отчёт '${path}'.`,
    )
  }
  return path
}

/**
 * Format the comparative report as a short human-readable text.
 *
 * The text lists every engine with its per-field accuracy and its performance,
 * followed by the conclusions and recommendations. It never prints recognised
 * or expected values, so it is safe for CI and SSH logs.
 *
 * Args:
 *   report: Report produced by {@link buildComparativeReport}.
 *
 * Returns:
 *   The text report, terminated by a newline.
 */
export function formatComparativeTextReport(report) {
  const lines = ['OCR REGRESSION TESTS (COMPARATIVE)', '']

  for (const engine of report.engines) {
    if (!engine.available) {
      lines.push(`${engine.engineId}: НЕДОСТУПЕН — ${engine.error.message}`)
      lines.push('')
      continue
    }

    lines.push(`${engine.engineId}:`)
    lines.push(`  Документы: ${engine.documents.passed}/${engine.documents.total} без ошибок`)
    for (const field of engine.fields) {
      lines.push(`  ${field.field}: ${formatAccuracy(field)}`)
    }
    lines.push(...formatHistoryMetrics(engine.historyMetrics).map((line) => `  ${line}`))
    lines.push(`  ${formatPerformance(engine.performance)}`)
    lines.push('')
  }

  lines.push('Выводы:')
  for (const conclusion of report.conclusions) {
    lines.push(`  - ${conclusion}`)
  }
  lines.push('')

  lines.push('Рекомендации:')
  for (const recommendation of report.recommendations) {
    lines.push(`  - ${recommendation}`)
  }

  return `${lines.join('\n')}\n`
}

/** Round a finite number to two decimals, or return `null`. */
function toFiniteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Compute the median of a non-empty list of numbers. */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) {
    return sorted[middle]
  }
  return (sorted[middle - 1] + sorted[middle]) / 2
}

/** Read the accuracy of one field from an engine metrics object. */
function engineAccuracy(engine, field) {
  if (!engine.available || engine.fields === null) {
    return null
  }
  const entry = engine.fields.find((candidate) => candidate.field === field)
  return entry === undefined ? null : entry.accuracy
}

/**
 * Determine which engines lead on a field.
 *
 * An engine leads when its accuracy is defined and strictly greater than every
 * other defined accuracy. A tie (or a field no engine could evaluate) yields an
 * empty list, so the report never claims a winner on the strength of a tie.
 *
 * Args:
 *   engines: Per-engine metrics.
 *   field: Target field name.
 *
 * Returns:
 *   The leading engine identifiers, or an empty list on a tie.
 */
function fieldLeaders(engines, field) {
  const scored = engines
    .filter((engine) => engine.available)
    .map((engine) => ({ engineId: engine.engineId, accuracy: engineAccuracy(engine, field) }))
    .filter((entry) => entry.accuracy !== null)

  if (scored.length < 2) {
    return []
  }

  const best = Math.max(...scored.map((entry) => entry.accuracy))
  const leaders = scored.filter((entry) => entry.accuracy === best)
  return leaders.length === 1 ? [leaders[0].engineId] : []
}

/** Total number of matched fields across an available engine. */
function totalMatched(engine) {
  if (!engine.available || engine.fields === null) {
    return 0
  }
  return engine.fields.reduce((sum, field) => sum + field.matched, 0)
}

/** Total number of compared fields across an available engine. */
function totalCompared(engine) {
  if (!engine.available || engine.fields === null) {
    return 0
  }
  return engine.fields.reduce((sum, field) => sum + field.compared, 0)
}

/** Overall accuracy of an engine across every target field, or `null`. */
function overallAccuracy(engine) {
  const compared = totalCompared(engine)
  return compared === 0 ? null : totalMatched(engine) / compared
}

/** Serialize an engine metrics object without internal helper fields. */
function toSerializableEngine(engine) {
  if (!engine.available) {
    return {
      engineId: engine.engineId,
      available: false,
      error: engine.error,
      documents: null,
      fields: null,
      performance: null,
      rawMetrics: null,
      historyMetrics: null,
    }
  }
  return {
    engineId: engine.engineId,
    available: true,
    error: null,
    documents: engine.documents,
    fields: engine.fields,
    performance: engine.performance,
    rawMetrics: engine.rawMetrics,
    historyMetrics: engine.historyMetrics,
  }
}

/** Build the performance comparison block. */
function buildPerformanceComparison(engines) {
  const byEngine = {}
  for (const engine of engines) {
    byEngine[engine.engineId] = engine.performance ?? null
  }

  return {
    byEngine,
    fastestInitialization: fastest(engines, (performance) => performance.initializationMs),
    fastestImage: fastest(engines, (performance) => performance.perImageMs?.mean ?? null),
    lowestMemory: fastest(engines, (performance) => performance.peakMemoryBytes),
  }
}

/**
 * Find the engine with the smallest defined value of a performance metric.
 *
 * Args:
 *   engines: Per-engine metrics.
 *   select: Selector of the numeric metric.
 *
 * Returns:
 *   The engine identifier, or `null` when no engine reports the metric or the
 *   smallest value is shared.
 */
function fastest(engines, select) {
  const scored = engines
    .filter((engine) => engine.available && engine.performance !== null)
    .map((engine) => ({ engineId: engine.engineId, value: select(engine.performance) }))
    .filter((entry) => entry.value !== null && entry.value !== undefined)

  if (scored.length < 2) {
    return null
  }

  const best = Math.min(...scored.map((entry) => entry.value))
  const leaders = scored.filter((entry) => entry.value === best)
  return leaders.length === 1 ? leaders[0].engineId : null
}

/** Format a field accuracy line. */
function formatAccuracy(field) {
  if (field.compared === 0 || field.accuracy === null) {
    return `${field.compared} сравнено, точность не определена`
  }
  return `${field.matched}/${field.compared} (${(field.accuracy * 100).toFixed(1)}%)`
}

/** Format the performance line of an engine. */
function formatPerformance(performance) {
  if (performance === null) {
    return 'Производительность: не измерялась'
  }

  const parts = []
  parts.push(
    performance.initializationMs === null
      ? 'инициализация: —'
      : `инициализация: ${performance.initializationMs.toFixed(0)} мс`,
  )
  if (performance.perImageMs !== null) {
    parts.push(
      `среднее на изображение: ${performance.perImageMs.mean.toFixed(0)} мс (медиана ${performance.perImageMs.median.toFixed(0)} мс, ${performance.perImageMs.count} изобр.)`,
    )
  } else {
    parts.push('время на изображение: —')
  }
  parts.push(
    performance.peakMemoryBytes === null
      ? 'память: —'
      : `пиковая память: ${(performance.peakMemoryBytes / (1024 * 1024)).toFixed(1)} МиБ`,
  )
  return parts.join('; ')
}

/** Build the human-readable conclusions of the comparison. */
function buildConclusions(engines, fieldComparison, performanceComparison) {
  const conclusions = []

  for (const engine of engines) {
    if (!engine.available) {
      conclusions.push(
        `Движок «${engine.engineId}» недоступен: ${engine.error.message}. Его показатели не учитываются.`,
      )
    }
  }

  for (const field of fieldComparison) {
    if (field.leaders.length === 1) {
      conclusions.push(
        `По полю «${field.field}» точнее «${field.leaders[0]}» (${formatPercent(field.byEngine[field.leaders[0]])} против ${formatPercent(bestOther(field))}).`,
      )
    } else {
      conclusions.push(
        `По полю «${field.field}» движки не различаются по точности (${formatPercent(highestAccuracy(field))}).`,
      )
    }
  }

  const overall = engines
    .filter((engine) => engine.available)
    .map((engine) => ({ engineId: engine.engineId, accuracy: overallAccuracy(engine) }))
    .filter((entry) => entry.accuracy !== null)
  for (const entry of overall) {
    conclusions.push(
      `Общая точность по четырём полям у «${entry.engineId}»: ${(entry.accuracy * 100).toFixed(1)}%.`,
    )
  }

  for (const engine of engines) {
    if (engine.available && engine.rawMetrics !== null) {
      conclusions.push(describeRawMetrics(engine.engineId, engine.rawMetrics))
    }
  }

  const perfParts = []
  if (performanceComparison.fastestInitialization !== null) {
    perfParts.push(`быстрее инициализируется «${performanceComparison.fastestInitialization}»`)
  }
  if (performanceComparison.fastestImage !== null) {
    perfParts.push(`меньше среднее время на изображение у «${performanceComparison.fastestImage}»`)
  }
  if (performanceComparison.lowestMemory !== null) {
    perfParts.push(`меньше пиковая память у «${performanceComparison.lowestMemory}»`)
  }
  if (perfParts.length > 0) {
    conclusions.push(`По производительности: ${perfParts.join(', ')}.`)
  } else {
    conclusions.push('По производительности движки не удалось однозначно сравнить.')
  }

  return conclusions
}

/**
 * Describe the raw-OCR aggregates of an engine in one sentence.
 *
 * Args:
 *   engineId: Identifier of the engine.
 *   rawMetrics: Summarized raw-OCR aggregates.
 *
 * Returns:
 *   A Russian sentence with the aggregate figures only.
 */
function describeRawMetrics(engineId, rawMetrics) {
  const parts = []
  if (rawMetrics.characters.mean !== null) {
    parts.push(
      `в среднем ${rawMetrics.characters.mean.toFixed(0)} распознанных символов на документ`,
    )
  }
  if (rawMetrics.layoutLines.boundsRatio !== null) {
    parts.push(`координаты у ${(rawMetrics.layoutLines.boundsRatio * 100).toFixed(1)}% строк`)
  }
  if (rawMetrics.layoutLines.orderedRatio !== null) {
    parts.push(
      `согласованный порядок чтения у ${(rawMetrics.layoutLines.orderedRatio * 100).toFixed(1)}% документов`,
    )
  }
  const geometry = rawMetrics.geometry?.raw
  if (geometry && geometry.availableDocuments > 0) {
    const thickness =
      geometry.medianThicknessPx === null ? '—' : `${geometry.medianThicknessPx.toFixed(2)} px`
    parts.push(
      `геометрия строк доступна у ${geometry.availableDocuments} документов (медианная толщина ${thickness})`,
    )
  }
  if (parts.length === 0) {
    return `Сырой OCR движка «${engineId}»: агрегированные показатели недоступны.`
  }
  return `Сырой OCR движка «${engineId}»: ${parts.join(', ')}.`
}

/** Build the recommendations for engine usage. */
function buildRecommendations(engines, fieldComparison, performanceComparison) {
  const recommendations = []
  const available = engines.filter((engine) => engine.available)

  if (available.length === 0) {
    recommendations.push(
      'Ни один движок не удалось проверить: отчёт носит диагностический характер, запускать сравнение нельзя.',
    )
    return recommendations
  }

  const dominant = findDominantEngine(available)
  if (dominant !== null) {
    recommendations.push(
      `Использовать «${dominant}» как основной движок: он точнее по четырём полям и не уступает остальным ни по одному из них.`,
    )
  } else {
    recommendations.push(
      'Единого лидера по точности нет: движки точнее на разных полях, поэтому выбор зависит от приоритетных полей.',
    )
    const byPerformance = overallBestByPerformance(available, performanceComparison)
    if (byPerformance !== null) {
      recommendations.push(
        `При равной точности предпочесть «${byPerformance}»: он выигрывает по производительности.`,
      )
    }
  }

  for (const engine of engines) {
    if (!engine.available) {
      recommendations.push(
        `Проверить доступность движка «${engine.engineId}» в развёрнутой сборке и повторить сравнение.`,
      )
    }
  }

  recommendations.push(
    'Оставить оба движка доступными в интерфейсе: второй служит запасным при деградации первого.',
  )
  recommendations.push(
    'Сравнение на эталонном наборе — регрессионный барьер, а не доказательство общей точности: расширять набор по мере появления новых типов ошибок.',
  )

  return recommendations
}

/**
 * Find an engine that is at least as accurate as every other on all fields and
 * strictly more accurate on at least one.
 *
 * Returns:
 *   The dominant engine identifier, or `null` when no engine dominates.
 */
function findDominantEngine(available) {
  for (const candidate of available) {
    let strictlyBetter = false
    let atLeastAsGood = true

    for (const field of COMPARISON_FIELDS) {
      const candidateAccuracy = engineAccuracy(candidate, field)
      if (candidateAccuracy === null) {
        atLeastAsGood = false
        break
      }
      for (const other of available) {
        if (other.engineId === candidate.engineId) {
          continue
        }
        const otherAccuracy = engineAccuracy(other, field)
        if (otherAccuracy === null) {
          continue
        }
        if (candidateAccuracy < otherAccuracy) {
          atLeastAsGood = false
          break
        }
        if (candidateAccuracy > otherAccuracy) {
          strictlyBetter = true
        }
      }
      if (!atLeastAsGood) {
        break
      }
    }

    if (atLeastAsGood && strictlyBetter) {
      return candidate.engineId
    }
  }

  return null
}

/** Pick the engine that leads on the most performance metrics. */
function overallBestByPerformance(available, performanceComparison) {
  const wins = new Map()
  const leaders = [
    performanceComparison.fastestInitialization,
    performanceComparison.fastestImage,
    performanceComparison.lowestMemory,
  ].filter((engineId) => engineId !== null)

  for (const engineId of leaders) {
    wins.set(engineId, (wins.get(engineId) ?? 0) + 1)
  }

  if (wins.size === 0) {
    return null
  }

  const [top] = [...wins.entries()].sort((a, b) => b[1] - a[1])
  return top[0]
}

/** Format a value in the 0..1 range as a percentage. */
function formatPercent(value) {
  if (value === null || value === undefined) {
    return '—'
  }
  return `${(value * 100).toFixed(1)}%`
}

/** Return the highest defined accuracy of a field. */
function highestAccuracy(field) {
  const values = Object.values(field.byEngine).filter((value) => value !== null)
  return values.length === 0 ? null : Math.max(...values)
}

/** Return the best accuracy among the engines that did not lead. */
function bestOther(field) {
  if (field.leaders.length !== 1) {
    return highestAccuracy(field)
  }
  const leader = field.leaders[0]
  const others = Object.entries(field.byEngine)
    .filter(([engineId, value]) => engineId !== leader && value !== null)
    .map(([, value]) => value)
  return others.length === 0 ? null : Math.max(...others)
}
