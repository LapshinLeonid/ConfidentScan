import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'node:util'

/**
 * Align the `TextEncoder`/`TextDecoder` globals with the `Uint8Array` realm.
 *
 * Under the Vitest `jsdom` environment the test code runs against jsdom's
 * `Uint8Array`, while the global `TextEncoder` still returns byte arrays from
 * Node's realm. Libraries that check `value instanceof Uint8Array` (fflate,
 * which the spreadsheet tooling uses to read and write the workbook archive)
 * then misread those bytes, so a workbook built in a test cannot be read back.
 *
 * This module is imported for its side effect before anything that pulls in
 * fflate: it installs a `TextEncoder` that returns `Uint8Array` instances from
 * the same realm as the tests, so the real Excel exporter round-trips under
 * `jsdom`. The fix is limited to the test environment; the production code runs
 * in a single browser realm and needs no change.
 */
const nodeEncoder = new NodeTextEncoder()

/** `TextEncoder` that returns byte arrays from the current test realm. */
class RealmTextEncoder {
  readonly encoding = 'utf-8'

  encode(input = ''): Uint8Array<ArrayBuffer> {
    return Uint8Array.from(nodeEncoder.encode(input))
  }

  encodeInto(source: string, destination: Uint8Array): TextEncoderEncodeIntoResult {
    return nodeEncoder.encodeInto(source, destination)
  }
}

globalThis.TextEncoder = RealmTextEncoder
globalThis.TextDecoder = NodeTextDecoder as unknown as typeof TextDecoder

export {}
