// RFC 1952 members. The Q4 extra subfield permits bounded, ordered decoding
// even on browsers whose DecompressionStream stops at the first gzip member.
export const LEGACY_LIMIT = 32 * 1024 * 1024
export const SEGMENT_BYTES = 8 * 1024 * 1024
export const MAX_SEGMENTS = 16
const EXTRA_BYTES = 16
const HEADER = 10 + EXTRA_BYTES
const signature = [0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 0, 255, 14, 0, 81, 52, 10, 0]

/** @param {Uint8Array} gzip @param {number} index @param {number} count */
export function frameV4Member(gzip, index, count) {
  if (gzip[0] !== 31 || gzip[1] !== 139 || gzip[2] !== 8 || gzip[3] !== 0) {
    throw Error('Expected plain gzip member')
  }
  const out = new Uint8Array(gzip.length + EXTRA_BYTES)
  out.set(signature)
  out[16] = index
  out[17] = count
  const view = new DataView(out.buffer)
  view.setUint32(18, out.length, true)
  view.setUint32(22, SEGMENT_BYTES, true)
  out.set(gzip.subarray(10), HEADER)
  return out
}

/** @param {Uint8Array} bytes */
export function v4Members(bytes) {
  if (bytes[3] !== 4 || bytes[12] !== 81 || bytes[13] !== 52) {
    return [{ bytes, limit: LEGACY_LIMIT }]
  }
  const count = bytes[17]
  if (!count || count > MAX_SEGMENTS) throw Error('Invalid V4 segment count')
  const result = []
  let start = 0
  for (let i = 0; i < count; i++) {
    const part = bytes.subarray(start)
    if (part.length < HEADER + 8 || signature.some((n, j) => part[j] !== n) ||
        part[16] !== i || part[17] !== count) throw Error('Invalid V4 segment order or header')
    const view = new DataView(part.buffer, part.byteOffset, part.byteLength)
    const length = view.getUint32(18, true)
    if (length <= HEADER + 8 || length > part.length || view.getUint32(22, true) !== SEGMENT_BYTES) {
      throw Error('Truncated or oversized V4 segment')
    }
    const limit = view.getUint32(length - 4, true)
    if (!limit || limit > SEGMENT_BYTES || (i + 1 < count && limit !== SEGMENT_BYTES)) {
      throw Error('Invalid V4 segment output length')
    }
    result.push({ bytes: part.subarray(0, length), limit })
    start += length
  }
  if (start !== bytes.length) throw Error('Unexpected trailing V4 segment')
  return result
}
