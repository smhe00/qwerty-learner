/**
 * Pure codec for PostgreSQL incremental sync (sql-sync-v1).
 * Packs Dexie table rows into compact gzipped ~100-row chunks for initial
 * imports and computes minimal KB-level deltas for incremental daily syncs,
 * while keeping per-word FSRS scheduling states keyed by (dict, word).
 */
import { sha256Hex } from './sha256-compat'
import { assembleIncrementalFingerprint } from './sql-word-cache'
import type { SqlWordRecordsCache } from './sql-word-cache'
import { createWorkspaceV4, workspaceFingerprintV4 } from './workspace-v4'
import type { WorkspaceSnapshotV4 } from './workspace-v4'

export type SqlChunkTableName =
  | 'wordRecords'
  | 'chapterRecords'
  | 'reviewRecords'
  | 'achievementEvents'
  | 'achievementStates'

export const SQL_CHUNK_TABLES: readonly SqlChunkTableName[] = [
  'wordRecords',
  'chapterRecords',
  'reviewRecords',
  'achievementEvents',
  'achievementStates',
]

export type SqlSyncChunkPayload = {
  tableName: SqlChunkTableName
  chunkId: string
  recordCount: number
  payloadGz: string
  payloadSha256: string
  seq?: number
}

export type SqlSyncReviewStatePayload = {
  dict: string
  word: string
  nextReviewAt: number
  lastReviewedAt: number
  reviewCount: number
  payload: Record<string, unknown>
  seq?: number
}

export type SqlSyncDatabaseMeta = {
  formatName: string
  formatVersion: number
  databaseName: string
  databaseVersion: number
  tables: Array<{ name: string; schema: string; rowCount?: number }>
  tableMeta: Record<string, { inbound?: boolean; $types?: unknown }>
}

export type SqlSyncLocalIndex = {
  wordKeys: Record<string, string>
  auxHashes: Record<Exclude<SqlChunkTableName, 'wordRecords'>, Record<string, string>>
  reviewHashes: Record<string, string>
}

type DexieExportTable = {
  tableName: string
  inbound?: boolean
  rows: Array<Record<string, unknown>>
  $types?: unknown
}

type DexieExportShape = {
  formatName: string
  formatVersion: number
  data: {
    databaseName: string
    databaseVersion: number
    tables: Array<{ name: string; schema: string; rowCount?: number }>
    data: DexieExportTable[]
  }
}

const CHUNK_ROW_SIZE = 400
const MAX_CHUNK_COMPRESSED_BYTES = 120 * 1024
const HASH_CONCURRENCY_BATCH = 256
const TEXT_ENCODER = new TextEncoder()
export const MAX_INCREMENTAL_PULL_CHUNKS = 24
export const MAX_INCREMENTAL_PULL_REVIEWS = 500
export const MAX_INCREMENTAL_PULL_NEW_WORDS = 5000

async function hashRowsIntoMap(
  rows: Array<Record<string, unknown>>,
  target: Record<string, string>,
  keyOf: (row: Record<string, unknown>) => string,
  reuseOf?: (key: string) => string | undefined,
): Promise<void> {
  const pending: Array<{ key: string; bytes: Uint8Array }> = []
  const flush = async () => {
    if (pending.length === 0) return
    const batch = pending.splice(0, pending.length)
    const digests = await Promise.all(batch.map(item => sha256Hex(item.bytes)))
    for (let i = 0; i < batch.length; i++) {
      target[batch[i].key] = digests[i]
    }
  }
  for (const row of rows) {
    const key = keyOf(row)
    const prior = reuseOf ? reuseOf(key) : undefined
    if (prior !== undefined) {
      target[key] = prior
      continue
    }
    pending.push({ key, bytes: TEXT_ENCODER.encode(stableStringify(row)) })
    if (pending.length >= HASH_CONCURRENCY_BATCH) {
      await flush()
    }
  }
  await flush()
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const obj = value as Record<string, unknown>
  return '{' + Object.keys(obj).sort().filter(k => obj[k] !== undefined)
    .map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}'
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + step)))
  }
  return btoa(binary)
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

export function reviewStateKey(dict: string, word: string): string {
  return `${dict}\0${word}`
}

export function stableRowKey(tableName: SqlChunkTableName, row: Record<string, unknown>): string {
  if (tableName === 'wordRecords') {
    if (typeof row.attemptId === 'string' && row.attemptId.trim()) return 'a:' + row.attemptId.trim()
    return `l:${String(row.id ?? '')}:${String(row.dict ?? '')}:${String(row.word ?? '')}:${String(row.timeStamp ?? '')}:${String(row.wrongCount ?? '')}`
  }
  if (tableName === 'chapterRecords') {
    if (typeof row.chapterRecordId === 'string' && row.chapterRecordId.trim()) return 'c:' + row.chapterRecordId.trim()
    return `l:${String(row.id ?? '')}:${String(row.dict ?? '')}:${String(row.chapter ?? '')}:${String(row.timeStamp ?? '')}`
  }
  if (tableName === 'reviewRecords') {
    if (typeof row.sessionId === 'string' && row.sessionId.trim()) return 's:' + row.sessionId.trim()
    return `l:${String(row.id ?? '')}:${String(row.dict ?? '')}:${String(row.createTime ?? '')}`
  }
  if (tableName === 'achievementEvents') {
    return typeof row.eventId === 'string' && row.eventId.trim()
      ? 'e:' + row.eventId.trim()
      : 'l:' + String(row.sourceRecordId ?? '') + ':' + String(row.occurredAt ?? '')
  }
  return typeof row.achievementId === 'string' && row.achievementId.trim()
    ? 'st:' + row.achievementId.trim()
    : 'l:' + stableStringify(row)
}

export async function compressSqlChunk(
  tableName: SqlChunkTableName,
  rows: Array<Record<string, unknown>>,
): Promise<SqlSyncChunkPayload> {
  const { gzip } = await import('pako')
  const json = JSON.stringify(rows)
  const gz = gzip(TEXT_ENCODER.encode(json))
  const payloadSha256 = await sha256Hex(gz)
  const prefix = tableName === 'wordRecords' ? 'w' : tableName.slice(0, 2)
  return {
    tableName,
    chunkId: `${prefix}-${payloadSha256.slice(0, 24)}`,
    recordCount: rows.length,
    payloadGz: bytesToBase64(gz),
    payloadSha256,
  }
}

/**
 * Adaptively packs rows into compact ~400-row gzip chunks, automatically
 * splitting smaller if a high-telemetry slice ever exceeds 200 KiB compressed.
 */
async function packAdaptiveSqlChunks(
  tableName: SqlChunkTableName,
  rows: Array<Record<string, unknown>>,
): Promise<SqlSyncChunkPayload[]> {
  const out: SqlSyncChunkPayload[] = []
  async function emitSlice(slice: Array<Record<string, unknown>>): Promise<void> {
    if (slice.length === 0) return
    const chunk = await compressSqlChunk(tableName, slice)
    const approxBytes = Math.ceil((chunk.payloadGz.length * 3) / 4)
    if (approxBytes > MAX_CHUNK_COMPRESSED_BYTES && slice.length > 1) {
      const mid = Math.ceil(slice.length / 2)
      await emitSlice(slice.slice(0, mid))
      await emitSlice(slice.slice(mid))
      return
    }
    out.push(chunk)
  }
  for (let i = 0; i < rows.length; i += CHUNK_ROW_SIZE) {
    await emitSlice(rows.slice(i, i + CHUNK_ROW_SIZE))
  }
  return out
}

export async function decompressSqlChunk(chunk: SqlSyncChunkPayload): Promise<Array<Record<string, unknown>>> {
  const bytes = base64ToBytes(chunk.payloadGz)
  if (await sha256Hex(bytes) !== chunk.payloadSha256) {
    throw new Error(`SQL sync chunk SHA-256 mismatch: ${chunk.tableName}/${chunk.chunkId}`)
  }
  const { ungzip } = await import('pako')
  const json = ungzip(bytes, { to: 'string' })
  const parsed: unknown = JSON.parse(json)
  if (!Array.isArray(parsed) || parsed.length !== chunk.recordCount) {
    throw new Error(`SQL sync chunk row count mismatch: ${chunk.tableName}/${chunk.chunkId}`)
  }
  return parsed as Array<Record<string, unknown>>
}

function getExportShape(snapshot: WorkspaceSnapshotV4): DexieExportShape {
  return snapshot.workspaceData.database as DexieExportShape
}

export function extractDatabaseMeta(snapshot: WorkspaceSnapshotV4): SqlSyncDatabaseMeta {
  const db = getExportShape(snapshot)
  const tableMeta: Record<string, { inbound?: boolean; $types?: unknown }> = Object.create(null)
  for (const entry of db.data.data) {
    tableMeta[entry.tableName] = {
      ...(entry.inbound !== undefined ? { inbound: entry.inbound } : {}),
      ...(entry.$types !== undefined ? { $types: structuredClone(entry.$types) } : {}),
    }
  }
  return {
    formatName: db.formatName,
    formatVersion: db.formatVersion,
    databaseName: db.data.databaseName,
    databaseVersion: db.data.databaseVersion,
    tables: db.data.tables.map(t => ({ name: t.name, schema: t.schema })),
    tableMeta,
  }
}

export async function buildSqlSyncIndex(
  snapshot: WorkspaceSnapshotV4,
  previousIndex: SqlSyncLocalIndex | null = null,
): Promise<SqlSyncLocalIndex> {
  const db = getExportShape(snapshot)
  const wordKeys: Record<string, string> = Object.create(null)
  const auxHashes: SqlSyncLocalIndex['auxHashes'] = {
    chapterRecords: Object.create(null),
    reviewRecords: Object.create(null),
    achievementEvents: Object.create(null),
    achievementStates: Object.create(null),
  }
  const reviewHashes: Record<string, string> = Object.create(null)

  for (const table of db.data.data) {
    if (table.tableName === 'wordRecords') {
      // wordRecords with immutable attemptId are append-only; reuse prior digest
      // and hash remaining rows in bounded concurrent batches to avoid 20,000+
      // sequential SubtleCrypto awaits on initial pull/import.
      await hashRowsIntoMap(
        table.rows,
        wordKeys,
        row => stableRowKey('wordRecords', row),
        previousIndex ? key => (key.startsWith('a:') ? previousIndex.wordKeys[key] : undefined) : undefined,
      )
    } else if (table.tableName === 'reviewWordStates') {
      await hashRowsIntoMap(
        table.rows,
        reviewHashes,
        row => reviewStateKey(String(row.dict ?? ''), String(row.word ?? '')),
      )
    } else if (table.tableName in auxHashes) {
      const name = table.tableName as Exclude<SqlChunkTableName, 'wordRecords'>
      await hashRowsIntoMap(
        table.rows,
        auxHashes[name],
        row => stableRowKey(name, row),
        name === 'achievementEvents' && previousIndex
          ? key => (key.startsWith('e:') ? previousIndex.auxHashes.achievementEvents?.[key] : undefined)
          : undefined,
      )
    }
  }

  return { wordKeys, auxHashes, reviewHashes }
}

export type SqlSyncDelta = {
  chunks: SqlSyncChunkPayload[]
  reviewStates: SqlSyncReviewStatePayload[]
  wordRecordCount: number
  databaseMeta: SqlSyncDatabaseMeta
  nextIndex: SqlSyncLocalIndex
  replaceAll: boolean
}

export async function computeSqlSyncDelta(
  snapshot: WorkspaceSnapshotV4,
  previousIndex: SqlSyncLocalIndex | null,
): Promise<SqlSyncDelta> {
  const db = getExportShape(snapshot)
  const nextIndex = await buildSqlSyncIndex(snapshot, previousIndex)
  const chunks: SqlSyncChunkPayload[] = []
  const reviewStates: SqlSyncReviewStatePayload[] = []
  let wordRecordCount = 0

  // Detect deletions relative to previous index; if rows were removed (e.g. local backup import),
  // switch to a clean replaceAll commit so the server matches local state exactly.
  let replaceAll = previousIndex === null
  if (previousIndex) {
    for (const oldKey of Object.keys(previousIndex.wordKeys)) {
      if (!(oldKey in nextIndex.wordKeys)) { replaceAll = true; break }
    }
    if (!replaceAll) {
      for (const oldKey of Object.keys(previousIndex.reviewHashes)) {
        if (!(oldKey in nextIndex.reviewHashes)) { replaceAll = true; break }
      }
    }
    if (!replaceAll) {
      const auxNames: Array<Exclude<SqlChunkTableName, 'wordRecords'>> = [
        'chapterRecords',
        'reviewRecords',
        'achievementEvents',
        'achievementStates',
      ]
      for (const name of auxNames) {
        const prevAux: Record<string, string> = previousIndex.auxHashes[name] || {}
        const prevKeys: string[] = Object.keys(prevAux)
        for (const k of prevKeys) {
          if (!(k in nextIndex.auxHashes[name])) { replaceAll = true; break }
        }
        if (replaceAll) break
      }
    }
  }

  const prev = replaceAll ? null : previousIndex

  for (const table of db.data.data) {
    if (table.tableName === 'wordRecords') {
      wordRecordCount = table.rows.length
      const changed: Array<Record<string, unknown>> = []
      for (const row of table.rows) {
        const key = stableRowKey('wordRecords', row)
        if (!prev || prev.wordKeys[key] !== nextIndex.wordKeys[key]) {
          changed.push(row)
        }
      }
      chunks.push(...(await packAdaptiveSqlChunks('wordRecords', changed)))
    } else if (table.tableName === 'reviewWordStates') {
      for (const row of table.rows) {
        const dict = String(row.dict ?? '')
        const word = String(row.word ?? '')
        const key = reviewStateKey(dict, word)
        if (!prev || prev.reviewHashes[key] !== nextIndex.reviewHashes[key]) {
          reviewStates.push({
            dict,
            word,
            nextReviewAt: Number.isSafeInteger(Number(row.nextReviewAt)) ? Number(row.nextReviewAt) : 0,
            lastReviewedAt: Number.isSafeInteger(Number(row.lastReviewedAt)) ? Number(row.lastReviewedAt) : 0,
            reviewCount: Number.isSafeInteger(Number(row.reviewCount)) ? Number(row.reviewCount) : 0,
            payload: structuredClone(row),
          })
        }
      }
    } else if (
      table.tableName === 'chapterRecords' ||
      table.tableName === 'reviewRecords' ||
      table.tableName === 'achievementEvents' ||
      table.tableName === 'achievementStates'
    ) {
      const name = table.tableName
      const changed: Array<Record<string, unknown>> = []
      for (const row of table.rows) {
        const key = stableRowKey(name, row)
        if (!prev || prev.auxHashes[name]?.[key] !== nextIndex.auxHashes[name][key]) {
          changed.push(row)
        }
      }
      chunks.push(...(await packAdaptiveSqlChunks(name, changed)))
    }
  }

  return {
    chunks,
    reviewStates,
    wordRecordCount,
    databaseMeta: extractDatabaseMeta(snapshot),
    nextIndex,
    replaceAll,
  }
}

/**
 * Fast incremental delta builder used when wordRecords is strictly append-only
 * and the historical wordRecords cache was verified. Never iterates or re-hashes
 * the 20,000+ historical wordRecords; returns null if any of the 5 small tables
 * deleted a row (signaling caller to fall back to full capture + replaceAll).
 */
export async function computeIncrementalSqlDelta(input: {
  partialSnapshot: WorkspaceSnapshotV4
  newWordRows: Array<Record<string, unknown>>
  previousIndex: SqlSyncLocalIndex
  totalWordCount: number
}): Promise<SqlSyncDelta | null> {
  const db = getExportShape(input.partialSnapshot)
  const wordKeys: Record<string, string> = Object.assign(Object.create(null), input.previousIndex.wordKeys)
  const auxHashes: SqlSyncLocalIndex['auxHashes'] = {
    chapterRecords: Object.create(null),
    reviewRecords: Object.create(null),
    achievementEvents: Object.create(null),
    achievementStates: Object.create(null),
  }
  const reviewHashes: Record<string, string> = Object.create(null)

  const changedWords: Array<Record<string, unknown>> = []
  for (const row of input.newWordRows) {
    const key = stableRowKey('wordRecords', row)
    const hash = await sha256Hex(TEXT_ENCODER.encode(stableStringify(row)))
    if (wordKeys[key] !== hash) {
      wordKeys[key] = hash
      changedWords.push(row)
    }
  }

  for (const table of db.data.data) {
    if (table.tableName === 'reviewWordStates') {
      await hashRowsIntoMap(
        table.rows,
        reviewHashes,
        row => reviewStateKey(String(row.dict ?? ''), String(row.word ?? '')),
      )
    } else if (table.tableName in auxHashes) {
      const name = table.tableName as Exclude<SqlChunkTableName, 'wordRecords'>
      await hashRowsIntoMap(
        table.rows,
        auxHashes[name],
        row => stableRowKey(name, row),
        name === 'achievementEvents'
          ? key => (key.startsWith('e:') ? input.previousIndex.auxHashes.achievementEvents?.[key] : undefined)
          : undefined,
      )
    }
  }

  // If any row in the 5 small tables was deleted, fall back to full capture + replaceAll.
  for (const oldKey of Object.keys(input.previousIndex.reviewHashes)) {
    if (!(oldKey in reviewHashes)) return null
  }
  const auxNames: Array<Exclude<SqlChunkTableName, 'wordRecords'>> = [
    'chapterRecords',
    'reviewRecords',
    'achievementEvents',
    'achievementStates',
  ]
  for (const name of auxNames) {
    const prevAux: Record<string, string> = input.previousIndex.auxHashes[name] || {}
    for (const k of Object.keys(prevAux)) {
      if (!(k in auxHashes[name])) return null
    }
  }

  const chunks: SqlSyncChunkPayload[] = []
  const reviewStates: SqlSyncReviewStatePayload[] = []
  if (changedWords.length > 0) {
    chunks.push(...(await packAdaptiveSqlChunks('wordRecords', changedWords)))
  }

  for (const table of db.data.data) {
    if (table.tableName === 'reviewWordStates') {
      for (const row of table.rows) {
        const dict = String(row.dict ?? '')
        const word = String(row.word ?? '')
        const key = reviewStateKey(dict, word)
        if (input.previousIndex.reviewHashes[key] !== reviewHashes[key]) {
          reviewStates.push({
            dict,
            word,
            nextReviewAt: Number.isSafeInteger(Number(row.nextReviewAt)) ? Number(row.nextReviewAt) : 0,
            lastReviewedAt: Number.isSafeInteger(Number(row.lastReviewedAt)) ? Number(row.lastReviewedAt) : 0,
            reviewCount: Number.isSafeInteger(Number(row.reviewCount)) ? Number(row.reviewCount) : 0,
            payload: structuredClone(row),
          })
        }
      }
    } else if (
      table.tableName === 'chapterRecords' ||
      table.tableName === 'reviewRecords' ||
      table.tableName === 'achievementEvents' ||
      table.tableName === 'achievementStates'
    ) {
      const name = table.tableName
      const changed: Array<Record<string, unknown>> = []
      for (const row of table.rows) {
        const key = stableRowKey(name, row)
        if (input.previousIndex.auxHashes[name]?.[key] !== auxHashes[name][key]) {
          changed.push(row)
        }
      }
      chunks.push(...(await packAdaptiveSqlChunks(name, changed)))
    }
  }

  return {
    chunks,
    reviewStates,
    wordRecordCount: input.totalWordCount,
    databaseMeta: extractDatabaseMeta(input.partialSnapshot),
    nextIndex: { wordKeys, auxHashes, reviewHashes },
    replaceAll: false,
  }
}

export type SqlPullAssembledInput = {
  accountId: string
  logicalFingerprint: string
  navigation: WorkspaceSnapshotV4['workspaceData']['navigation']
  settings: WorkspaceSnapshotV4['workspaceData']['settings']
  learnRuntime: WorkspaceSnapshotV4['workspaceData']['learnRuntime']
  databaseMeta: SqlSyncDatabaseMeta
  chunks: SqlSyncChunkPayload[]
  reviewStates: SqlSyncReviewStatePayload[]
  baseSnapshot?: WorkspaceSnapshotV4 | null
}

/**
 * Reassembles a complete WorkspaceSnapshotV4 from either a full SQL pull
 * (sinceSeq=0) or an incremental delta applied atop a verified local base.
 * Strictly checks logicalFingerprint before returning.
 */
export async function assembleWorkspaceFromSqlPull(input: SqlPullAssembledInput): Promise<WorkspaceSnapshotV4> {
  const tableMaps: Record<SqlChunkTableName, Map<string, Record<string, unknown>>> = {
    wordRecords: new Map(),
    chapterRecords: new Map(),
    reviewRecords: new Map(),
    achievementEvents: new Map(),
    achievementStates: new Map(),
  }
  const reviewMap = new Map<string, Record<string, unknown>>()

  if (input.baseSnapshot) {
    const baseDb = getExportShape(input.baseSnapshot)
    for (const table of baseDb.data.data) {
      if (table.tableName === 'reviewWordStates') {
        for (const row of table.rows) {
          reviewMap.set(reviewStateKey(String(row.dict ?? ''), String(row.word ?? '')), structuredClone(row))
        }
      } else if (table.tableName in tableMaps) {
        const name = table.tableName as SqlChunkTableName
        for (const row of table.rows) {
          tableMaps[name].set(stableRowKey(name, row), structuredClone(row))
        }
      }
    }
  }

  // Apply chunks in ascending seq order so newer updates supersede older keys
  const sortedChunks = [...input.chunks].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  for (const chunk of sortedChunks) {
    const rows = await decompressSqlChunk(chunk)
    const map = tableMaps[chunk.tableName]
    for (const row of rows) {
      map.set(stableRowKey(chunk.tableName, row), row)
    }
  }

  // Apply per-word review scheduling states keyed by (dict, word)
  const sortedReviews = [...input.reviewStates].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  for (const item of sortedReviews) {
    reviewMap.set(reviewStateKey(item.dict, item.word), structuredClone(item.payload))
  }

  const meta = input.databaseMeta
  const allTableNames = meta.tables.map(t => t.name)
  const dataTables: DexieExportTable[] = []
  const tablesWithCounts: Array<{ name: string; schema: string; rowCount: number }> = []

  for (const tableDef of meta.tables) {
    const name = tableDef.name
    let rows: Array<Record<string, unknown>>
    if (name === 'reviewWordStates') {
      rows = Array.from(reviewMap.values()).sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0))
    } else if (name in tableMaps) {
      rows = Array.from(tableMaps[name as SqlChunkTableName].values())
        .sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0))
    } else {
      rows = []
    }
    const extra = meta.tableMeta?.[name] || {}
    dataTables.push({
      tableName: name,
      inbound: extra.inbound ?? true,
      rows,
      ...(extra.$types !== undefined ? { $types: structuredClone(extra.$types) } : {}),
    })
    tablesWithCounts.push({ name, schema: tableDef.schema, rowCount: rows.length })
  }

  if (allTableNames.length === 0) {
    throw new Error('SQL pull response is missing Dexie table metadata')
  }

  const snapshot = createWorkspaceV4(
    {
      database: {
        formatName: meta.formatName || 'dexie',
        formatVersion: meta.formatVersion || 1,
        data: {
          databaseName: meta.databaseName || 'RecordDB',
          databaseVersion: meta.databaseVersion || 6,
          tables: tablesWithCounts,
          data: dataTables,
        },
      },
      learnRuntime: structuredClone(input.learnRuntime),
      settings: structuredClone(input.settings),
      navigation: structuredClone(input.navigation),
    },
    {
      createdAt: new Date().toISOString(),
      source: { kind: 'account', accountId: input.accountId },
    },
  )

  const actualFingerprint = await workspaceFingerprintV4(snapshot)
  if (actualFingerprint !== input.logicalFingerprint) {
    throw new Error(`SQL assembled workspace fingerprint mismatch (expected ${input.logicalFingerprint.slice(0, 12)}, got ${actualFingerprint.slice(0, 12)})`)
  }
  return snapshot
}

export type IncrementalSqlPullPlan = {
  patchDatabase: DexieExportShape
  navigation: WorkspaceSnapshotV4['workspaceData']['navigation']
  settings: WorkspaceSnapshotV4['workspaceData']['settings']
  learnRuntime: WorkspaceSnapshotV4['workspaceData']['learnRuntime']
  totalWordCount: number
  newWordCount: number
  logicalFingerprint: string
  nextWordCache: SqlWordRecordsCache
  nextIndex: SqlSyncLocalIndex
}

function hasUniquePrimaryKeys(tableName: string, rows: ReadonlyArray<Record<string, unknown>>): boolean {
  const seen = new Set<string>()
  for (const row of rows) {
    if (tableName === 'achievementEvents') {
      if (typeof row.eventId !== 'string' || row.eventId.length === 0) return false
      if (seen.has(row.eventId)) return false
      seen.add(row.eventId)
    } else if (tableName === 'achievementStates') {
      if (typeof row.achievementId !== 'string' || row.achievementId.length === 0) return false
      if (seen.has(row.achievementId)) return false
      seen.add(row.achievementId)
    } else {
      const id = row.id
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return false
      const key = String(id)
      if (seen.has(key)) return false
      seen.add(key)
    }
  }
  return true
}

/**
 * Pure planner for incremental direct-apply SQL pulls (PC 1 -> PC 2 or Mobile -> PC).
 * Decompresses ONLY the small SQL delta, verifies wordRecords is strictly append-only
 * above wordCache.maxWordId, merges the 5 small tables in memory, and proves the exact
 * 256-bit V4 logicalFingerprint via assembleIncrementalFingerprint BEFORE touching
 * RecordDB or localStorage. Returns null on ANY non-append-only change (compaction,
 * deletion, modification, ID renumbering, schema drift, or large catch-up), signaling
 * the caller to fall back cleanly to the full journaled pull.
 */
export async function planIncrementalSqlPull(input: {
  accountId: string
  localPartialSnapshot: WorkspaceSnapshotV4
  previousIndex: SqlSyncLocalIndex
  wordCache: SqlWordRecordsCache
  pull: {
    logicalFingerprint: string
    navigation: WorkspaceSnapshotV4['workspaceData']['navigation']
    settings: WorkspaceSnapshotV4['workspaceData']['settings']
    learnRuntime: WorkspaceSnapshotV4['workspaceData']['learnRuntime']
    databaseMeta: SqlSyncDatabaseMeta
    chunks: SqlSyncChunkPayload[]
    reviewStates: SqlSyncReviewStatePayload[]
  }
}): Promise<IncrementalSqlPullPlan | null> {
  if (
    input.pull.chunks.length > MAX_INCREMENTAL_PULL_CHUNKS ||
    input.pull.reviewStates.length > MAX_INCREMENTAL_PULL_REVIEWS
  ) {
    return null
  }

  const localDb = getExportShape(input.localPartialSnapshot)
  const meta = input.pull.databaseMeta
  if (
    !meta ||
    !Array.isArray(meta.tables) ||
    meta.tables.length === 0 ||
    meta.tables.length !== localDb.data.tables.length ||
    (meta.formatName || 'dexie') !== localDb.formatName ||
    (meta.formatVersion || 1) !== localDb.formatVersion ||
    (meta.databaseName || 'RecordDB') !== localDb.data.databaseName ||
    (meta.databaseVersion || 6) !== localDb.data.databaseVersion
  ) {
    return null
  }
  const localSchemas = new Map(localDb.data.tables.map(t => [t.name, t.schema]))
  for (const tableDef of meta.tables) {
    if (localSchemas.get(tableDef.name) !== tableDef.schema) return null
  }

  const auxMaps: Record<Exclude<SqlChunkTableName, 'wordRecords'>, Map<string, Record<string, unknown>>> = {
    chapterRecords: new Map(),
    reviewRecords: new Map(),
    achievementEvents: new Map(),
    achievementStates: new Map(),
  }
  const reviewMap = new Map<string, Record<string, unknown>>()

  for (const table of localDb.data.data) {
    if (table.tableName === 'reviewWordStates') {
      for (const row of table.rows) {
        reviewMap.set(reviewStateKey(String(row.dict ?? ''), String(row.word ?? '')), structuredClone(row))
      }
    } else if (table.tableName in auxMaps) {
      const name = table.tableName as Exclude<SqlChunkTableName, 'wordRecords'>
      for (const row of table.rows) {
        auxMaps[name].set(stableRowKey(name, row), structuredClone(row))
      }
    }
  }

  const incomingWordMap = new Map<string, Record<string, unknown>>()
  const sortedChunks = [...input.pull.chunks].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  for (const chunk of sortedChunks) {
    const rows = await decompressSqlChunk(chunk)
    if (chunk.tableName === 'wordRecords') {
      for (const row of rows) {
        const key = stableRowKey('wordRecords', row)
        if (key in input.previousIndex.wordKeys) return null
        incomingWordMap.set(key, row)
      }
    } else if (chunk.tableName in auxMaps) {
      const name = chunk.tableName as Exclude<SqlChunkTableName, 'wordRecords'>
      const map = auxMaps[name]
      for (const row of rows) {
        map.set(stableRowKey(name, row), row)
      }
    } else {
      return null
    }
  }

  const newWordRows = Array.from(incomingWordMap.values())
  if (newWordRows.length > MAX_INCREMENTAL_PULL_NEW_WORDS) return null
  const seenWordIds = new Set<number>()
  for (const row of newWordRows) {
    const id = row.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null
    if (input.wordCache.wordCount > 0 && id <= input.wordCache.maxWordId) return null
    if (seenWordIds.has(id)) return null
    seenWordIds.add(id)
  }
  newWordRows.sort((a, b) => Number(a.id) - Number(b.id))

  const sortedReviews = [...input.pull.reviewStates].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  for (const item of sortedReviews) {
    reviewMap.set(reviewStateKey(item.dict, item.word), structuredClone(item.payload))
  }

  const totalWordCount = input.wordCache.wordCount + newWordRows.length
  const rowsByTable: Record<string, Array<Record<string, unknown>>> = Object.create(null)
  for (const tableDef of meta.tables) {
    const name = tableDef.name
    if (name === 'wordRecords') {
      rowsByTable[name] = newWordRows
    } else if (name === 'reviewWordStates') {
      const rows = Array.from(reviewMap.values()).sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0))
      if (!hasUniquePrimaryKeys(name, rows)) return null
      rowsByTable[name] = rows
    } else if (name in auxMaps) {
      const rows = Array.from(auxMaps[name as Exclude<SqlChunkTableName, 'wordRecords'>].values())
        .sort((a, b) => Number(a.id ?? 0) - Number(b.id ?? 0))
      if (!hasUniquePrimaryKeys(name, rows)) return null
      rowsByTable[name] = rows
    } else {
      return null
    }
  }

  const buildDataTables = (wordRows: Array<Record<string, unknown>>): DexieExportTable[] =>
    meta.tables.map(tableDef => {
      const extra = meta.tableMeta?.[tableDef.name] || {}
      return {
        tableName: tableDef.name,
        inbound: extra.inbound ?? true,
        rows: tableDef.name === 'wordRecords' ? wordRows : rowsByTable[tableDef.name],
        ...(extra.$types !== undefined ? { $types: structuredClone(extra.$types) } : {}),
      }
    })

  const nextPartialSnapshot = createWorkspaceV4(
    {
      database: {
        formatName: meta.formatName || 'dexie',
        formatVersion: meta.formatVersion || 1,
        data: {
          databaseName: meta.databaseName || 'RecordDB',
          databaseVersion: meta.databaseVersion || 6,
          tables: meta.tables.map(t => ({
            name: t.name,
            schema: t.schema,
            rowCount: t.name === 'wordRecords' ? totalWordCount : rowsByTable[t.name].length,
          })),
          data: buildDataTables([]),
        },
      },
      learnRuntime: structuredClone(input.pull.learnRuntime),
      settings: structuredClone(input.pull.settings),
      navigation: structuredClone(input.pull.navigation),
    },
    {
      createdAt: new Date().toISOString(),
      source: { kind: 'account', accountId: input.accountId },
    },
  )

  const assembled = await assembleIncrementalFingerprint({
    accountId: input.accountId,
    partialSnapshot: nextPartialSnapshot,
    wordCache: input.wordCache,
    exportedNewWordRows: newWordRows,
    totalWordCount,
  })
  if (!assembled || assembled.logicalFingerprint !== input.pull.logicalFingerprint) {
    return null
  }

  // Incrementally update local SQL index without touching or re-hashing historical wordRecords.
  const wordKeys: Record<string, string> = Object.assign(Object.create(null), input.previousIndex.wordKeys)
  await hashRowsIntoMap(newWordRows, wordKeys, row => stableRowKey('wordRecords', row))
  const auxHashes: SqlSyncLocalIndex['auxHashes'] = {
    chapterRecords: Object.create(null),
    reviewRecords: Object.create(null),
    achievementEvents: Object.create(null),
    achievementStates: Object.create(null),
  }
  const reviewHashes: Record<string, string> = Object.create(null)
  await hashRowsIntoMap(
    rowsByTable.reviewWordStates,
    reviewHashes,
    row => reviewStateKey(String(row.dict ?? ''), String(row.word ?? '')),
  )
  const auxNames: Array<Exclude<SqlChunkTableName, 'wordRecords'>> = [
    'chapterRecords',
    'reviewRecords',
    'achievementEvents',
    'achievementStates',
  ]
  for (const name of auxNames) {
    await hashRowsIntoMap(
      rowsByTable[name],
      auxHashes[name],
      row => stableRowKey(name, row),
      name === 'achievementEvents'
        ? key => (key.startsWith('e:') ? input.previousIndex.auxHashes.achievementEvents?.[key] : undefined)
        : undefined,
    )
  }

  const patchDatabase: DexieExportShape = {
    formatName: meta.formatName || 'dexie',
    formatVersion: meta.formatVersion || 1,
    data: {
      databaseName: meta.databaseName || 'RecordDB',
      databaseVersion: meta.databaseVersion || 6,
      tables: meta.tables.map(t => ({
        name: t.name,
        schema: t.schema,
        rowCount: rowsByTable[t.name].length,
      })),
      data: buildDataTables(newWordRows),
    },
  }

  return {
    patchDatabase,
    navigation: structuredClone(input.pull.navigation),
    settings: structuredClone(input.pull.settings),
    learnRuntime: structuredClone(input.pull.learnRuntime),
    totalWordCount,
    newWordCount: newWordRows.length,
    logicalFingerprint: assembled.logicalFingerprint,
    nextWordCache: assembled.nextWordCache,
    nextIndex: { wordKeys, auxHashes, reviewHashes },
  }
}
