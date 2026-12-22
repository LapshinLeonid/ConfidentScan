/**
 * Deterministic canvas fakes for the image-processing package tests.
 *
 * The package rasterizes through `OffscreenCanvas`/`createImageBitmap`; these
 * helpers install fakes so the tests can assert the allocated canvas sizes, the
 * recorded draw calls, the closed-bitmap count and the returned pixel buffers
 * without a real rasterizer.
 */

/** One recorded `drawImage` call. */
export interface RecordedDraw {
  readonly source: 'bitmap' | 'canvas'
  readonly args: readonly number[]
}

/** A fake canvas with its own RGBA buffer. */
export interface FakeCanvas {
  readonly width: number
  readonly height: number
  readonly pixels: Uint8ClampedArray
}

/** State of an installed fake canvas environment. */
export interface FakeCanvasEnvironment {
  readonly canvases: FakeCanvas[]
  readonly draws: RecordedDraw[]
  closedBitmaps(): number
  restore(): void
}

export interface InstallCanvasOptions {
  /** Intrinsic size reported by the fake `createImageBitmap`. */
  readonly sourceWidth?: number
  readonly sourceHeight?: number
  /** Pixels the fake `getImageData` returns; defaults to a zero buffer. */
  readonly pixels?: readonly number[]
  /**
   * When `false`, no `OffscreenCanvas` is installed so the rasterizer has to
   * fall back to the DOM; the decoder stays available.
   */
  readonly available?: boolean
}

/**
 * Install a fake `OffscreenCanvas` and `createImageBitmap`.
 *
 * Args:
 *   options: Size and pixel overrides for the fake environment.
 *
 * Returns:
 *   The recorded canvases and draw calls plus a `restore` hook.
 */
export function installCanvasEnvironment(
  options: InstallCanvasOptions = {},
): FakeCanvasEnvironment {
  const available = options.available ?? true
  const sourceWidth = options.sourceWidth ?? 8
  const sourceHeight = options.sourceHeight ?? 6
  const canvases: FakeCanvas[] = []
  const draws: RecordedDraw[] = []
  let closed = 0

  const originalOffscreen = globalThis.OffscreenCanvas
  const originalCreate = globalThis.createImageBitmap

  globalThis.createImageBitmap = ((blob: Blob) => {
    void blob
    return Promise.resolve({
      width: sourceWidth,
      height: sourceHeight,
      close: () => {
        closed += 1
      },
    })
  }) as unknown as typeof globalThis.createImageBitmap

  if (available) {
    class FakeOffscreenCanvas {
      readonly width: number
      readonly height: number
      readonly pixels: Uint8ClampedArray

      constructor(width: number, height: number) {
        this.width = width
        this.height = height
        this.pixels = new Uint8ClampedArray(width * height * 4)
        if (options.pixels) {
          this.pixels.set(options.pixels.slice(0, this.pixels.length))
        }
        canvases.push({ width, height, pixels: this.pixels })
      }

      getContext(type: string): unknown {
        if (type !== '2d') {
          return null
        }
        const pixels = this.pixels
        return {
          drawImage: (source: unknown, ...args: number[]) => {
            draws.push({
              source: source instanceof FakeOffscreenCanvas ? 'canvas' : 'bitmap',
              args,
            })
          },
          getImageData: (_x: number, _y: number, width: number, height: number) => ({
            data: new Uint8ClampedArray(pixels.subarray(0, width * height * 4)),
            width,
            height,
          }),
          putImageData: () => undefined,
          translate: () => undefined,
          scale: () => undefined,
          rotate: () => undefined,
        }
      }

      convertToBlob(): Promise<Blob> {
        return Promise.resolve(new Blob(['png'], { type: 'image/png' }))
      }
    }

    globalThis.OffscreenCanvas = FakeOffscreenCanvas as unknown as typeof globalThis.OffscreenCanvas
  } else {
    Reflect.deleteProperty(globalThis, 'OffscreenCanvas')
  }

  return {
    canvases,
    draws,
    closedBitmaps: () => closed,
    restore() {
      globalThis.OffscreenCanvas = originalOffscreen
      globalThis.createImageBitmap = originalCreate
    },
  }
}
