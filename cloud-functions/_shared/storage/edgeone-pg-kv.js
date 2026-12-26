/* eslint-env node */
/**
 * EdgeOne Blob-compatible store interface backed by public.qwerty_kv in
 * PostgreSQL. Keeps all existing auth, session, rate-limit, administrator,
 * idle-account, deletion-receipt, and circle contracts unchanged while
 * eliminating EdgeOne Blob calls on PostgreSQL-backed deployments.
 */

function escapeLikePrefix(prefix) {
  // Escape LIKE wildcards (%, _, \) then append PostgREST wildcard '*'
  return String(prefix)
    .replaceAll('\\', '\\\\')
    .replaceAll('%', '\\%')
    .replaceAll('_', '\\_')
    .replaceAll('*', '\\*') + '*'
}

export function createPostgresKvStore(pgClient, tableName = 'qwerty_kv') {
  if (!pgClient || typeof pgClient.select !== 'function') {
    throw new Error('PostgreSQL client is required for KV store adapter')
  }

  return Object.freeze({
    async get(key, options = {}) {
      const type = options?.type || 'text'
      const rows = await pgClient.select(tableName, {
        select: 'kind,json_val,bin_val',
        key: `eq.${key}`,
        limit: '1',
      })
      const row = Array.isArray(rows) ? rows[0] : null
      if (!row) return null

      if (type === 'json') {
        if (row.kind === 'json') return row.json_val ?? null
        if (typeof row.bin_val === 'string') {
          try { return JSON.parse(Buffer.from(row.bin_val, 'base64').toString('utf8')) }
          catch { return null }
        }
        return null
      }

      if (type === 'arrayBuffer') {
        let buf
        if (row.kind === 'bin' && typeof row.bin_val === 'string') {
          buf = Buffer.from(row.bin_val, 'base64')
        } else {
          buf = Buffer.from(JSON.stringify(row.json_val ?? null), 'utf8')
        }
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      }

      if (row.kind === 'bin' && typeof row.bin_val === 'string') {
        return Buffer.from(row.bin_val, 'base64').toString('utf8')
      }
      return JSON.stringify(row.json_val ?? null)
    },

    async setJSON(key, value, options = {}) {
      const row = {
        key: String(key),
        kind: 'json',
        json_val: value ?? null,
        bin_val: null,
        updated_at: new Date().toISOString(),
      }
      if (options?.onlyIfNew && typeof pgClient.insert === 'function') {
        await pgClient.insert(tableName, [row], { returning: 'minimal' })
        return
      }
      await pgClient.upsert(tableName, [row], { onConflict: 'key', returning: 'minimal' })
    },

    async set(key, value, options = {}) {
      let bytes
      if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
        bytes = Buffer.from(value)
      } else if (value instanceof ArrayBuffer) {
        bytes = Buffer.from(new Uint8Array(value))
      } else {
        bytes = Buffer.from(String(value ?? ''), 'utf8')
      }
      const row = {
        key: String(key),
        kind: 'bin',
        json_val: null,
        bin_val: bytes.toString('base64'),
        updated_at: new Date().toISOString(),
      }
      if (options?.onlyIfNew && typeof pgClient.insert === 'function') {
        await pgClient.insert(tableName, [row], { returning: 'minimal' })
        return
      }
      await pgClient.upsert(tableName, [row], { onConflict: 'key', returning: 'minimal' })
    },

    async delete(key) {
      await pgClient.del(tableName, { key: `eq.${key}` })
    },

    async list(options = {}) {
      const prefix = typeof options?.prefix === 'string' ? options.prefix : ''
      if (options?.paginate === false) {
        const limit = Number.isInteger(options.limit) && options.limit > 0
          ? Math.min(options.limit, 1000)
          : 500
        let offset = 0
        if (options.cursor !== undefined && options.cursor !== null && options.cursor !== '') {
          const match = /^pg-offset:(\d+)$/.exec(String(options.cursor))
          if (!match) throw new Error('Invalid PostgreSQL list cursor')
          offset = Number(match[1])
        }
        const params = {
          select: 'key',
          order: 'key.asc',
          limit: String(limit + 1),
          offset: String(offset),
        }
        if (prefix) params.key = `like.${escapeLikePrefix(prefix)}`
        const rows = await pgClient.select(tableName, params)
        const listRows = Array.isArray(rows) ? rows : []
        const hasMore = listRows.length > limit
        const pageRows = hasMore ? listRows.slice(0, limit) : listRows
        const blobs = []
        for (const row of pageRows) {
          if (typeof row?.key === 'string' && (!prefix || row.key.startsWith(prefix))) {
            blobs.push({ key: row.key })
          }
        }
        return hasMore
          ? { blobs, cursor: `pg-offset:${offset + pageRows.length}` }
          : { blobs }
      }

      const blobs = []
      const pageSize = 500
      let offset = 0

      for (;;) {
        const params = {
          select: 'key',
          order: 'key.asc',
          limit: String(pageSize),
          offset: String(offset),
        }
        if (prefix) params.key = `like.${escapeLikePrefix(prefix)}`
        const rows = await pgClient.select(tableName, params)
        if (!Array.isArray(rows) || rows.length === 0) break
        for (const row of rows) {
          if (typeof row?.key === 'string' && (!prefix || row.key.startsWith(prefix))) {
            blobs.push({ key: row.key })
          }
        }
        if (rows.length < pageSize) break
        offset += pageSize
      }

      return { blobs }
    },
  })
}
