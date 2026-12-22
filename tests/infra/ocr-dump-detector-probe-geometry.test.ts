import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import type { PipelineDiagnosticsReport } from '@/domain/diagnostics/index.ts'
import { detectorRegionGeometrySha256 } from '../helpers/appBrowserModules.ts'

const REGIONS = [
  { x: 1, y: 2, width: 3, height: 4 },
  { x: 5, y: 6, width: 7, height: 8 },
]

/** Lowercase hexadecimal SHA-256 of the UTF-8 JSON of a value. */
function expectedDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')
}

/** Minimal report with the given detector regions. */
function report(regions: readonly (typeof REGIONS)[number][]): PipelineDiagnosticsReport {
  return {
    applicationVersion: '0.0.0-test',
    processingDate: '2026-01-01T00:00:00.000Z',
    preprocessingEnabled: true,
    models: [],
    dictionary: null,
    stages: [
      {
        stage: 'detection',
        durationMs: 1,
        inputs: [],
        outputs: [],
        regionCount: regions.length,
        regions,
        crops: [],
        warnings: [],
        errors: [],
      },
    ],
    warnings: [],
    errors: [],
  }
}

describe('detectorRegionGeometrySha256', () => {
  it('hashes the ordered detector region geometry as UTF-8 JSON', async () => {
    const digest = await detectorRegionGeometrySha256(report(REGIONS))
    expect(digest).toBe(expectedDigest(REGIONS))
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
  })

  it('is order-sensitive', async () => {
    await expect(detectorRegionGeometrySha256(report([...REGIONS].reverse()))).resolves.not.toBe(
      await detectorRegionGeometrySha256(report(REGIONS)),
    )
  })

  it('digests an empty result and reports a missing detection stage as null', async () => {
    await expect(detectorRegionGeometrySha256(report([]))).resolves.toBe(expectedDigest([]))
    await expect(
      detectorRegionGeometrySha256({ ...report(REGIONS), stages: [] }),
    ).resolves.toBeNull()
  })
})
