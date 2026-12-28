/**
 * Carries document bytes over IPC as they are, next to the JSON that describes them. In plain
 * JSON each byte would become a number of up to three digits and a comma.
 *
 * | metadata length: u32, little-endian | metadata: JSON | document bytes |
 *
 * `src-tauri/src/frame.rs` is the other end. Tests on both sides pin the same example.
 */

const LENGTH_BYTES = 4

/** A frame as `invoke` returns it: numbers if Tauri had to fall back to `postMessage`. */
export type WireFrame = ArrayBuffer | number[]

export function encodeFrame(metadata: unknown, bytes: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(metadata))
  const frame = new Uint8Array(LENGTH_BYTES + json.length + bytes.length)
  new DataView(frame.buffer).setUint32(0, json.length, true)
  frame.set(json, LENGTH_BYTES)
  frame.set(bytes, LENGTH_BYTES + json.length)
  return frame
}

export function decodeFrame<T>(wire: WireFrame): { metadata: T; bytes: Uint8Array } {
  const frame = new Uint8Array(wire)
  const start = LENGTH_BYTES + new DataView(frame.buffer).getUint32(0, true)
  const json = new TextDecoder().decode(frame.subarray(LENGTH_BYTES, start))
  // Copied, so that the document does not share a buffer with its metadata.
  return { metadata: JSON.parse(json) as T, bytes: frame.slice(start) }
}
