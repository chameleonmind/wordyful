import { describe, expect, it } from 'vitest'

import { decodeFrame, encodeFrame } from '../src/adapters/tauri/frame'

const metadata = { path: 'é.md' }
const bytes = new Uint8Array([0xff, 0x00, 0x0a])
/** `src-tauri/src/frame.rs` pins the same frame. */
const frame = [16, 0, 0, 0, ...new TextEncoder().encode('{"path":"é.md"}'), 0xff, 0x00, 0x0a]

describe('IPC frames', () => {
  it('match the Rust commands', () => {
    expect(Array.from(encodeFrame(metadata, bytes))).toEqual(frame)
    expect(decodeFrame(new Uint8Array(frame).buffer)).toEqual({ metadata, bytes })
  })

  it('are read from the numbers Tauri returns when it falls back to postMessage', () => {
    expect(decodeFrame(frame)).toEqual({ metadata, bytes })
  })

  it('hold only the bytes a view covers, and give the document a buffer of its own', () => {
    const view = new Uint8Array([1, 2, 3, 4]).subarray(1, 3)

    const decoded = decodeFrame(encodeFrame(null, view).buffer as ArrayBuffer)

    expect(decoded).toEqual({ metadata: null, bytes: new Uint8Array([2, 3]) })
    expect(decoded.bytes.buffer.byteLength).toBe(2)
  })
})
