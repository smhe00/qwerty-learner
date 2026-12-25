import { LEGACY_LIMIT, MAX_SEGMENTS, SEGMENT_BYTES, frameV4Member, v4Members } from '../../cloud-functions/_shared/v4-gzip-members.js'

export async function compressCloudV4(raw: Uint8Array): Promise<Uint8Array> {
  const { gzip } = await import('pako')
  if (raw.length <= LEGACY_LIMIT) return gzip(raw)
  const count = Math.ceil(raw.length / SEGMENT_BYTES)
  if (count > MAX_SEGMENTS) throw Error('云端备份超过 128 MiB 分段上限，请先下载本地备份。')
  const parts: Uint8Array[] = []
  let size = 0
  for (let i = 0; i < count; i++) {
    const member = frameV4Member(gzip(raw.subarray(i * SEGMENT_BYTES, (i + 1) * SEGMENT_BYTES)), i, count)
    size += member.length
    if (size > 16 * 1024 * 1024) throw Error('云端备份压缩后超过 16 MiB，请先下载本地备份。')
    parts.push(member)
  }
  const compressed = new Uint8Array(size)
  let offset = 0
  for (const part of parts) {
    compressed.set(part, offset)
    offset += part.length
  }
  return compressed
}

// The JSON stream may split a UTF-8 character across gzip members.
export async function inflateV4(payload: Uint8Array, localFile = false): Promise<string> {
  const parts = v4Members(payload)
  // TypeScript 4.9 lacks the DOM declaration exposed by current browsers.
  const { DecompressionStream: Decoder } = globalThis as typeof globalThis & {
    DecompressionStream: new (format: 'gzip') => TransformStream<Uint8Array, Uint8Array>
  }
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const text: string[] = []
  for (const part of parts) {
    const limit = localFile && parts.length === 1 ? 256 * 1024 * 1024 : part.limit
    const reader = new Blob([part.bytes]).stream().pipeThrough(new Decoder('gzip')).getReader()
    let length = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        length += value.byteLength
        if (length > limit) {
          await reader.cancel()
          throw Error('V4 inflated snapshot exceeds maximum size')
        }
        text.push(decoder.decode(value, { stream: true }))
      }
      if (parts.length > 1 && length !== part.limit) throw Error('V4 segment length mismatch')
    } finally {
      reader.releaseLock()
    }
  }
  text.push(decoder.decode())
  return text.join('')
}
