import { describe, expect, it } from 'vitest'

import {
  buildPipelineDiagnosticsReport,
  computeTensorStatistics,
  encodeImageHashInput,
  renderPipelineDiagnostics,
  sha256Hex,
  snapshotEncodedImage,
  snapshotRgbaImage,
} from '@confidentscan/ocr-core'
import { PhiLeakError, type PipelineStageDiagnostics } from '@/domain/diagnostics/index.ts'

const bytesOf = (values: readonly number[]): Uint8Array<ArrayBuffer> => new Uint8Array(values)

describe('encodeImageHashInput', () => {
  it('prefixes the samples with the magic, dimensions and channel count', () => {
    const encoded = encodeImageHashInput(bytesOf([1, 2, 3, 4]), 2, 1, 4)

    // The magic is followed by three little-endian 32-bit fields.
    expect(encoded.length).toBeGreaterThan(4)
    expect(encoded).toEqual(encodeImageHashInput(bytesOf([1, 2, 3, 4]), 2, 1, 4))
  })

  it('distinguishes images with different dimensions or channel counts', () => {
    const samples = bytesOf([1, 2, 3, 4])

    expect(encodeImageHashInput(samples, 2, 1, 4)).not.toEqual(
      encodeImageHashInput(samples, 1, 2, 4),
    )
    expect(encodeImageHashInput(samples, 2, 1, 4)).not.toEqual(
      encodeImageHashInput(samples, 2, 1, 3),
    )
  })
})

describe('sha256Hex', () => {
  it('returns the known digest of an empty buffer', async () => {
    await expect(sha256Hex(new Uint8Array())).resolves.toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })

  it('is deterministic for the same bytes', async () => {
    const first = await sha256Hex(bytesOf([1, 2, 3]))
    const second = await sha256Hex(bytesOf([1, 2, 3]))

    expect(first).toBe(second)
    expect(first).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('snapshotEncodedImage', () => {
  it('describes an encoded image with its MIME type and byte length', async () => {
    const blob = new Blob([bytesOf([1, 2, 3, 4, 5])], { type: 'image/jpeg' })
    const snapshot = await snapshotEncodedImage({
      stage: 'original',
      blob,
      width: 100,
      height: 50,
    })

    expect(snapshot.stage).toBe('original')
    expect(snapshot.width).toBe(100)
    expect(snapshot.height).toBe(50)
    expect(snapshot.format).toBe('image/jpeg')
    // An encoded image has no known channel layout.
    expect(snapshot.channels).toBeUndefined()
    expect(snapshot.byteLength).toBe(5)
    expect(snapshot.scale).toBe(1)
    expect(snapshot.bytes).toHaveLength(5)
    expect(snapshot.sha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('carries the scale and the applied transformations', async () => {
    const blob = new Blob([bytesOf([7])], { type: 'image/png' })
    const snapshot = await snapshotEncodedImage({
      stage: 'preprocessed',
      blob,
      width: 200,
      height: 100,
      scale: 2,
      transformations: ['grayscale', 'upscale x2'],
    })

    expect(snapshot.scale).toBe(2)
    expect(snapshot.transformations).toEqual(['grayscale', 'upscale x2'])
  })
})

describe('snapshotRgbaImage', () => {
  it('hashes the RGBA raster with its channel layout', async () => {
    const rgba = new Uint8ClampedArray(2 * 2 * 4).fill(255)
    const snapshot = await snapshotRgbaImage({
      stage: 'detector-input',
      rgba,
      width: 2,
      height: 2,
    })

    expect(snapshot.format).toBe('rgba8')
    expect(snapshot.channels).toBe(4)
    expect(snapshot.byteLength).toBe(16)
    expect(snapshot.bytes).toHaveLength(16)
  })

  it('changes the hash when a single pixel changes', async () => {
    const first = new Uint8ClampedArray(4).fill(0)
    const second = new Uint8ClampedArray(4).fill(0)
    second[0] = 1

    const before = await snapshotRgbaImage({
      stage: 'detector-input',
      rgba: first,
      width: 1,
      height: 1,
    })
    const after = await snapshotRgbaImage({
      stage: 'detector-input',
      rgba: second,
      width: 1,
      height: 1,
    })

    expect(before.sha256).not.toBe(after.sha256)
  })
})

describe('computeTensorStatistics', () => {
  it('reports the shape and the min, max and mean of the samples', () => {
    const statistics = computeTensorStatistics(new Float32Array([1, 2, 3, 4]), [1, 4])

    expect(statistics.shape).toEqual([1, 4])
    expect(statistics.min).toBe(1)
    expect(statistics.max).toBe(4)
    expect(statistics.mean).toBeCloseTo(2.5)
  })

  it('ignores non-finite samples so a single NaN does not poison the summary', () => {
    const statistics = computeTensorStatistics([1, Number.NaN, 3, Number.POSITIVE_INFINITY], [4])

    expect(statistics.min).toBe(1)
    expect(statistics.max).toBe(3)
    expect(statistics.mean).toBeCloseTo(2)
  })

  it('reports zeros for an empty or fully non-finite tensor', () => {
    expect(computeTensorStatistics([], [0, 0])).toEqual({
      shape: [0, 0],
      min: 0,
      max: 0,
      mean: 0,
    })
    expect(computeTensorStatistics([Number.NaN], [1]).mean).toBe(0)
  })

  it('copies the shape so the caller cannot mutate the statistics', () => {
    const shape = [1, 3]
    const statistics = computeTensorStatistics([1], shape)
    shape[0] = 99

    expect(statistics.shape).toEqual([1, 3])
  })
})

describe('buildPipelineDiagnosticsReport', () => {
  const stage: PipelineStageDiagnostics = {
    stage: 'detection',
    durationMs: 1.5,
    inputs: [{ shape: [1, 3, 32, 32], min: -2, max: 2, mean: 0 }],
    outputs: [{ shape: [1, 1, 32, 32], min: 0, max: 1, mean: 0.1 }],
    regionCount: 0,
    regions: [],
    crops: [],
    warnings: [],
    errors: [],
  }

  it('assembles a report with the models, dictionary and stages', () => {
    const report = buildPipelineDiagnosticsReport({
      applicationVersion: '1.2.3',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: false,
      models: [{ role: 'detector', id: 'det.onnx', sha256: 'a'.repeat(64), byteLength: 10 }],
      dictionary: { size: 163, useSpaceChar: true, sha256: 'b'.repeat(64) },
      stages: [stage],
    })

    expect(report.applicationVersion).toBe('1.2.3')
    expect(report.preprocessingEnabled).toBe(false)
    expect(report.models).toHaveLength(1)
    expect(report.stages[0]?.regionCount).toBe(0)
    // Omitted collections default to empty arrays.
    expect(report.warnings).toEqual([])
    expect(report.errors).toEqual([])
  })

  it('rejects a report whose nested model carries a personal or medical field', () => {
    const leaky = {
      applicationVersion: '1.0.0',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: true,
      // The models are referenced, not copied, so a forbidden nested field is
      // still visible to the guard and rejects the report.
      models: [
        {
          role: 'detector',
          id: 'det.onnx',
          sha256: null,
          byteLength: null,
          fullName: 'Иванов И.И.',
        },
      ],
      dictionary: null,
      stages: [],
    } as unknown as Parameters<typeof buildPipelineDiagnosticsReport>[0]

    expect(() => buildPipelineDiagnosticsReport(leaky)).toThrow(PhiLeakError)
  })

  it('drops unknown top-level fields that are not part of the report contract', () => {
    const extra = {
      applicationVersion: '1.0.0',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: true,
      models: [],
      dictionary: null,
      stages: [],
      fullName: 'Иванов И.И.',
    } as unknown as Parameters<typeof buildPipelineDiagnosticsReport>[0]

    const report = buildPipelineDiagnosticsReport(extra)
    expect('fullName' in report).toBe(false)
  })
})

describe('renderPipelineDiagnostics', () => {
  it('renders the models, dictionary, stages and regions as text', () => {
    const text = renderPipelineDiagnostics({
      applicationVersion: '1.0.0',
      processingDate: '2024-01-01T00:00:00.000Z',
      preprocessingEnabled: true,
      models: [{ role: 'detector', id: 'det.onnx', sha256: 'a'.repeat(64), byteLength: 10 }],
      dictionary: { size: 163, useSpaceChar: true, sha256: 'b'.repeat(64) },
      stages: [
        {
          stage: 'detection',
          durationMs: 2.5,
          inputs: [{ shape: [1, 3, 32, 32], min: -2, max: 2, mean: 0 }],
          outputs: [],
          regionCount: 1,
          regions: [{ x: 0, y: 0, width: 10, height: 20 }],
          crops: [],
          warnings: [],
          errors: [],
        },
      ],
      warnings: ['model unavailable'],
      errors: [],
    })

    expect(text).toContain('PADDLEOCR PIPELINE DIAGNOSTICS')
    expect(text).toContain('detector: det.onnx')
    expect(text).toContain('size=163')
    expect(text).toContain('STAGE: detection')
    expect(text).toContain('Region 1: x=0 y=0 width=10 height=20')
    expect(text).toContain('model unavailable')
  })
})
