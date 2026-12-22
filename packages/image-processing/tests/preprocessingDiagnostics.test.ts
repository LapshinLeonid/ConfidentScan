import { describe, expect, it } from 'vitest'

import {
  DESKEW_METRIC_VERSION,
  buildOCRPreprocessingDiagnostics,
  toDeskewDiagnostics,
  type GeometryNormalizationResult,
  type PreprocessedImage,
} from '../src/index.ts'

/** An applied geometry normalization with the required numeric summary. */
const APPLIED_DESKEW: GeometryNormalizationResult = {
  applied: true,
  angleDeg: 1.25,
  model: null,
  sharpnessGain: 0.4,
  threshold: 0.1,
}

/** A preprocessed result carrying a recorded step list. */
const processed = (scale: number, deskew: GeometryNormalizationResult): PreprocessedImage => ({
  blob: new Blob(['processed'], { type: 'image/png' }),
  scale,
  preprocessed: true,
  steps: ['grayscale', 'deskew 1.25°'],
  sourceRaster: { width: 10, height: 8 },
  analysisRaster: { width: 10, height: 8 },
  outputRaster: { width: 10 * scale, height: 8 * scale },
  deskew,
})

describe('buildOCRPreprocessingDiagnostics', () => {
  it('reports an unavailable stage when the result is missing', () => {
    const diagnostics = buildOCRPreprocessingDiagnostics(null, { enabled: true })

    expect(diagnostics.applied).toBe(false)
    expect(diagnostics.steps).toEqual(['preprocessing unavailable; original image used'])
    expect(diagnostics.scale).toBe(1)
    expect(diagnostics.sourceRaster).toBeNull()
    expect(diagnostics.deskew).toBeNull()
  })

  it('reports disabled preprocessing distinctly', () => {
    const diagnostics = buildOCRPreprocessingDiagnostics(null, { enabled: false })

    expect(diagnostics.applied).toBe(false)
    expect(diagnostics.steps).toEqual(['preprocessing disabled'])
  })

  it('carries the recorded steps and the mapped deskew of a real run', () => {
    const diagnostics = buildOCRPreprocessingDiagnostics(processed(2, APPLIED_DESKEW), {
      enabled: true,
    })

    expect(diagnostics.applied).toBe(true)
    expect(diagnostics.steps).toEqual(['grayscale', 'deskew 1.25°'])
    expect(diagnostics.scale).toBe(2)
    expect(diagnostics.outputRaster).toEqual({ width: 20, height: 16 })
    expect(diagnostics.deskew?.applied).toBe(true)
    expect(diagnostics.deskew?.angleDeg).toBe(1.25)
    // The neutral contract never carries a subject-specific observation.
    expect(diagnostics).not.toHaveProperty('bottomInterfaceBand')
  })

  it('reconstructs the steps of a partial result with the geometry stage enabled', () => {
    const partial: PreprocessedImage = {
      blob: new Blob(['x'], { type: 'image/png' }),
      scale: 2,
      preprocessed: true,
      deskew: APPLIED_DESKEW,
    }

    const diagnostics = buildOCRPreprocessingDiagnostics(partial, {
      enabled: true,
      medianFilter: true,
      binarization: 'otsu',
    })

    expect(diagnostics.steps).toEqual([
      'grayscale',
      'median filter',
      'deskew 1.25°',
      'upscale x2',
      'binarization otsu',
    ])
  })

  it('reconstructs the steps of a partial result without the geometry stage', () => {
    const partial: PreprocessedImage = {
      blob: new Blob(['x'], { type: 'image/png' }),
      scale: 2,
      preprocessed: true,
    }

    const diagnostics = buildOCRPreprocessingDiagnostics(partial, {
      enabled: true,
      deskew: false,
    })

    expect(diagnostics.steps).toEqual(['upscale x2', 'grayscale'])
  })
})

describe('toDeskewDiagnostics', () => {
  it('fills optional detail with explicit unknowns instead of fabricated values', () => {
    const diagnostics = toDeskewDiagnostics(APPLIED_DESKEW)

    expect(diagnostics.applied).toBe(true)
    expect(diagnostics.angleDeg).toBe(1.25)
    expect(diagnostics.model).toBeNull()
    expect(diagnostics.modelKind).toBe('none')
    expect(diagnostics.metricVersion).toBe(DESKEW_METRIC_VERSION)
    expect(diagnostics.traceCount).toBeNull()
    expect(diagnostics.inlierCount).toBeNull()
    expect(diagnostics.reason).toBeNull()
    expect(diagnostics.rowRange).toBeNull()
    expect(diagnostics.scoreRange).toBeNull()
    expect(diagnostics.bandGains).toBeNull()
    expect(diagnostics.candidates).toEqual([])
  })

  it('defaults a missing candidate flag and band gains', () => {
    const diagnostics = toDeskewDiagnostics({
      ...APPLIED_DESKEW,
      modelKind: 'linear',
      candidates: [
        {
          kind: 'linear',
          maxAngleDeg: 2,
          sharpnessGain: 0.5,
          selected: true,
          reason: null,
        },
      ],
    })

    expect(diagnostics.modelKind).toBe('linear')
    expect(diagnostics.candidates[0]?.best).toBe(false)
    expect(diagnostics.candidates[0]?.bandGains).toBeNull()
  })
})
