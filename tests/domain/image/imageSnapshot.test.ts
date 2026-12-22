// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'

import { snapshotFile } from '@confidentscan/image-processing'

import { pngBytes } from '../../helpers/imageFixtures.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('snapshotFile', () => {
  it('copies the bytes into a distinct in-memory file with the same metadata', async () => {
    const bytes = pngBytes(3, 4)
    const file = new File([bytes], 'scan.png', {
      type: 'image/png',
      lastModified: 1_700_000_000_000,
    })

    const snapshot = await snapshotFile(file)

    expect(snapshot).not.toBe(file)
    expect(snapshot.name).toBe('scan.png')
    expect(snapshot.type).toBe('image/png')
    expect(snapshot.lastModified).toBe(1_700_000_000_000)
    expect(snapshot.size).toBe(bytes.byteLength)
    expect(new Uint8Array(await snapshot.arrayBuffer())).toEqual(bytes)
  })

  it('stays readable after the source file can no longer be read', async () => {
    const bytes = pngBytes(1, 1)
    const file = new File([bytes], 'scan.png', { type: 'image/png' })

    const snapshot = await snapshotFile(file)

    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(
      new DOMException('The requested file could not be read', 'NotReadableError'),
    )

    await expect(file.arrayBuffer()).rejects.toBeInstanceOf(DOMException)
    expect(new Uint8Array(await snapshot.arrayBuffer())).toEqual(bytes)
  })

  it('propagates the read error when the source file is unreadable', async () => {
    const file = new File([pngBytes(1, 1)], 'scan.png', { type: 'image/png' })
    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(
      new DOMException('The requested file could not be read', 'NotReadableError'),
    )

    await expect(snapshotFile(file)).rejects.toBeInstanceOf(DOMException)
  })
})
