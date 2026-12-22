import { describe, expect, it } from 'vitest'

import { buildPreprocessingDiagnostics } from '@/infrastructure/ocr/ocrPreprocessingDiagnostics.ts'
import { MEDICAL_PREPROCESSING_PROFILE } from '@/infrastructure/ocr/medicalPreprocessingProfile.ts'
import {
  DESKEW_METRIC_VERSION,
  type GeometryNormalizationResult,
  type PreprocessedImage,
} from '@confidentscan/image-processing'

/** An applied geometry normalization with just enough detail to describe it. */
const APPLIED_DESKEW: GeometryNormalizationResult = {
  applied: true,
  angleDeg: 1.5,
  model: {
    intercept: 0.01,
    slope: 0.0002,
    kind: 'linear',
    knots: [
      { y: 0, skew: 0.01 },
      { y: 99, skew: 0.0298 },
    ],
  },
  sharpnessGain: 0.9,
  threshold: 0.5,
  modelKind: 'linear',
  traceCount: 4,
  inlierCount: 4,
  candidates: [
    {
      kind: 'linear',
      maxAngleDeg: 1.5,
      sharpnessGain: 0.9,
      best: true,
      selected: true,
      bandGains: [1.1, 0.9, 0.7],
      reason: null,
    },
  ],
  reason: null,
  metricVersion: DESKEW_METRIC_VERSION,
  rowRange: { from: 10, to: 90 },
  scoreRange: { fromInclusive: 10, toExclusive: 90 },
  margin: 10,
  windowWidth: 50,
  outsideRasterFraction: 0.02,
  bandGains: [1.1, 0.9, 0.7],
}

/** A preprocessing result that ran but did not deskew. */
const STRAIGHT_DESKEW: GeometryNormalizationResult = {
  applied: false,
  angleDeg: 0,
  model: null,
  sharpnessGain: 0,
  threshold: 0.5,
  modelKind: 'none',
  reason: 'estimated skew below the minimum angle',
  metricVersion: DESKEW_METRIC_VERSION,
}

/** Build a successful preprocessing result with the given geometry outcome. */
function processed(scale: number, deskew: GeometryNormalizationResult): PreprocessedImage {
  return { blob: new Blob(['processed']), scale, preprocessed: true, deskew }
}

describe('buildPreprocessingDiagnostics step order', () => {
  it('lists the geometry stage before the upscale when deskew is enabled', () => {
    const diagnostics = buildPreprocessingDiagnostics(processed(2, APPLIED_DESKEW), {
      enabled: true,
      deskew: true,
      scale: 2,
      medianFilter: true,
      binarization: 'otsu',
    })

    // The geometry runs in the decoded source space, so it comes before the
    // engine-specific upscale; binarization stays last.
    expect(diagnostics.steps).toEqual([
      'grayscale',
      'median filter',
      'deskew 1.50°',
      'upscale x2',
      'binarization otsu',
    ])
  })

  it('omits the deskew step but keeps the upscale after grayscale when the page is straight', () => {
    const diagnostics = buildPreprocessingDiagnostics(processed(2, STRAIGHT_DESKEW), {
      enabled: true,
      deskew: true,
      scale: 2,
      binarization: 'none',
    })

    expect(diagnostics.steps).toEqual(['grayscale', 'upscale x2'])
  })

  it('lists the upscale before grayscale when the geometry step is disabled', () => {
    // Without geometry the raster is drawn once at the final size, so the
    // upscale genuinely happens before the grayscale conversion.
    const diagnostics = buildPreprocessingDiagnostics(processed(2, STRAIGHT_DESKEW), {
      enabled: true,
      deskew: false,
      scale: 2,
      binarization: 'otsu',
    })

    expect(diagnostics.steps).toEqual(['upscale x2', 'grayscale', 'binarization otsu'])
  })

  it('reports disabled preprocessing without any transformation step', () => {
    const diagnostics = buildPreprocessingDiagnostics(
      { blob: new Blob(['original']), scale: 1, preprocessed: false },
      { enabled: false },
    )

    expect(diagnostics).toEqual({
      applied: false,
      steps: ['preprocessing disabled'],
      scale: 1,
      sourceRaster: null,
      analysisRaster: null,
      outputRaster: null,
      deskew: null,
      bottomInterfaceBand: {
        status: 'unavailable',
        band: null,
        reason: 'preprocessing disabled',
      },
    })
  })

  it('reports a silent fallback when preprocessing could not run', () => {
    const diagnostics = buildPreprocessingDiagnostics(null, { enabled: true })

    expect(diagnostics).toEqual({
      applied: false,
      steps: ['preprocessing unavailable; original image used'],
      scale: 1,
      sourceRaster: null,
      analysisRaster: null,
      outputRaster: null,
      deskew: null,
      bottomInterfaceBand: {
        status: 'unavailable',
        band: null,
        reason: 'preprocessing unavailable; original image used',
      },
    })
  })

  it('uses the step list recorded at execution time instead of reconstructing it', () => {
    const diagnostics = buildPreprocessingDiagnostics(
      {
        ...processed(2, APPLIED_DESKEW),
        steps: ['grayscale', 'deskew 1.50°', 'upscale x2'],
      },
      { enabled: true, deskew: true, scale: 2, binarization: 'otsu' },
    )

    // The recorded list wins, so a step that the options alone would not imply
    // (or would imply differently) is reported exactly as it ran.
    expect(diagnostics.steps).toEqual(['grayscale', 'deskew 1.50°', 'upscale x2'])
  })

  it('copies the raster sizes and the deskew score range of a run', () => {
    const diagnostics = buildPreprocessingDiagnostics(
      {
        ...processed(2, APPLIED_DESKEW),
        sourceRaster: { width: 2000, height: 1000 },
        analysisRaster: { width: 2000, height: 1000 },
        outputRaster: { width: 4000, height: 2000 },
      },
      { enabled: true, deskew: true, scale: 2 },
    )

    expect(diagnostics.sourceRaster).toEqual({ width: 2000, height: 1000 })
    expect(diagnostics.analysisRaster).toEqual({ width: 2000, height: 1000 })
    expect(diagnostics.outputRaster).toEqual({ width: 4000, height: 2000 })
    expect(diagnostics.deskew?.scoreRange).toEqual({ fromInclusive: 10, toExclusive: 90 })
    expect(diagnostics.deskew?.margin).toBe(10)
    expect(diagnostics.deskew?.windowWidth).toBe(50)
    expect(diagnostics.deskew?.candidates[0]?.best).toBe(true)
    expect(diagnostics.deskew?.candidates[0]?.selected).toBe(true)
    expect(diagnostics.deskew?.candidates[0]?.bandGains).toEqual([1.1, 0.9, 0.7])
  })

  it('normalizes a partial candidate that omits the newer fields', () => {
    const partial: GeometryNormalizationResult = {
      ...STRAIGHT_DESKEW,
      modelKind: 'linear',
      traceCount: 3,
      inlierCount: 3,
      candidates: [
        // A partial candidate from an older result without `best` or
        // `bandGains`; the mapper must fill the defaults instead of leaving
        // them undefined.
        { kind: 'linear', maxAngleDeg: 0.1, sharpnessGain: 0.1, selected: false, reason: null },
      ],
    }

    const diagnostics = buildPreprocessingDiagnostics(processed(1, partial), { enabled: true })

    expect(diagnostics.deskew?.candidates[0]).toEqual({
      kind: 'linear',
      maxAngleDeg: 0.1,
      sharpnessGain: 0.1,
      best: false,
      selected: false,
      reason: null,
      bandGains: null,
    })
  })

  it('transfers a detected bottom-interface band of a run', () => {
    const bottomInterfaceBand = {
      status: 'detected' as const,
      band: {
        rasterWidth: 400,
        rasterHeight: 400,
        xFrom: 120,
        xTo: 400,
        intercept: 360,
        slope: 0,
        sampleCount: 35,
        medianResidual: 0,
        maxResidual: 1,
        upperMedian: 200,
        lowerMedian: 30,
      },
      reason: null,
    }

    const diagnostics = buildPreprocessingDiagnostics(
      { ...processed(1, STRAIGHT_DESKEW), observation: bottomInterfaceBand },
      { enabled: true },
      MEDICAL_PREPROCESSING_PROFILE,
    )

    expect(diagnostics.bottomInterfaceBand).toEqual(bottomInterfaceBand)
  })

  it('reports a not-detected band of a run', () => {
    const diagnostics = buildPreprocessingDiagnostics(
      {
        ...processed(1, STRAIGHT_DESKEW),
        observation: {
          status: 'not-detected',
          band: null,
          reason: 'no supported right-edge dark run',
        },
      },
      { enabled: true },
      MEDICAL_PREPROCESSING_PROFILE,
    )

    expect(diagnostics.bottomInterfaceBand).toEqual({
      status: 'not-detected',
      band: null,
      reason: 'no supported right-edge dark run',
    })
  })

  it('reports the medical observation as unavailable in the neutral mode', () => {
    const diagnostics = buildPreprocessingDiagnostics(processed(1, STRAIGHT_DESKEW), {
      enabled: true,
    })

    expect(diagnostics.bottomInterfaceBand).toEqual({
      status: 'unavailable',
      band: null,
      reason: 'no raster profile configured for this engine',
    })
  })

  it('reports an unavailable band when the profile produced no observation', () => {
    const diagnostics = buildPreprocessingDiagnostics(
      processed(1, STRAIGHT_DESKEW),
      { enabled: true, deskew: false },
      MEDICAL_PREPROCESSING_PROFILE,
    )

    expect(diagnostics.bottomInterfaceBand).toEqual({
      status: 'unavailable',
      band: null,
      reason: 'deskew branch not executed',
    })
  })
})
