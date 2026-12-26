/**
 * Durable per-account sorted canonical wordRecords cache stored in the S1
 * workspace vault. Allows Block sync, Daily Completion sync, and manual sync
 * to compute bit-for-bit identical Backup V4 SHA-256 logical fingerprints and
 * incremental SQL payloads by reading ONLY newly appended wordRecords
 * (id > maxWordId) instead of re-exporting and re-sorting 20,000+ rows.
 */
import { sha256Hex } from './sha256-compat'
import { canonicalWorkspaceData, stableWorkspaceJson } from './workspace-v4'
import type { WorkspaceSnapshotV4 } from './workspace-v4'
import { openWorkspaceVault } from './workspace-vault'

const STORE = 'registry'
const KEY_PREFIX = 'sql-word-cache:'
export const WORD_RECORDS_SPLICE_SENTINEL = '__QWERTY_SQL_WORD_RECORDS_SPLICE_V1__'

export type SqlWordRecordsCache = {
  version: 1
  accountId: string
  revision: number
  logicalFingerprint: string
  wordCount: number
  minWordId: number | null
  maxWordId: number
  maxWordCanonical: string
  /** Single newline-delimited string of sorted canonical JSON rows for fast IDB IO. */
  sortedCanonicalRowsText: string
  updatedAt: string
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

function key(accountId: string): string {
  if (!accountId || !accountId.trim() || accountId !== accountId.trim()) {
    throw new Error('SQL word cache requires a canonical immutable account ID')
  }
  return KEY_PREFIX + encodeURIComponent(accountId)
}

function idbRequest<T>(item: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    item.onsuccess = () => resolve(item.result)
    item.onerror = () => reject(item.error ?? new Error('SQL word cache IDB request failed'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('SQL word cache transaction aborted'))
    tx.onerror = () => reject(tx.error ?? new Error('SQL word cache transaction failed'))
  })
}

export function splitCachedCanonicalRows(text: string): string[] {
  return text.length === 0 ? [] : text.split('\n')
}

export function joinCachedCanonicalRows(rows: readonly string[]): string {
  return rows.join('\n')
}

/**
 * Merges newly added canonical JSON rows into an already localeCompare-sorted
 * array using binary search (O(K log N + N)), yielding the exact same order as
 * sorting the combined array with `(a, b) => a.localeCompare(b)`.
 */
export function mergeSortedCanonicalRows(existing: readonly string[], added: readonly string[]): string[] {
  if (added.length === 0) return existing.slice()
  const sortedAdded = [...added].sort((a, b) => a.localeCompare(b))
  if (existing.length === 0) return sortedAdded
  const out: string[] = []
  let prev = 0
  for (const item of sortedAdded) {
    let lo = prev
    let hi = existing.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (existing[mid].localeCompare(item) <= 0) lo = mid + 1
      else hi = mid
    }
    for (let i = prev; i < lo; i++) out.push(existing[i])
    out.push(item)
    prev = lo
  }
  for (let i = prev; i < existing.length; i++) out.push(existing[i])
  return out
}

export function buildSqlWordRecordsCache(input: {
  accountId: string
  revision: number
  logicalFingerprint: string
  snapshot: WorkspaceSnapshotV4
}): SqlWordRecordsCache | null {
  const db = input.snapshot.workspaceData.database as DexieExportShape | null | undefined
  const wordTable = db?.data?.data?.find(t => t.tableName === 'wordRecords')
  if (!wordTable || !Array.isArray(wordTable.rows)) return null

  const rows = wordTable.rows
  let minWordId: number | null = null
  let maxWordId = 0
  let maxWordCanonical = ''
  const canonicalRows: string[] = new Array(rows.length)

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const id = row?.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
      return null
    }
    const canonical = stableWorkspaceJson(row)
    if (canonical.includes('\n')) return null
    canonicalRows[i] = canonical
    if (minWordId === null || id < minWordId) minWordId = id
    if (id >= maxWordId) {
      maxWordId = id
      maxWordCanonical = canonical
    }
  }

  canonicalRows.sort((a, b) => a.localeCompare(b))
  return {
    version: 1,
    accountId: input.accountId,
    revision: input.revision,
    logicalFingerprint: input.logicalFingerprint,
    wordCount: rows.length,
    minWordId,
    maxWordId,
    maxWordCanonical,
    sortedCanonicalRowsText: joinCachedCanonicalRows(canonicalRows),
    updatedAt: new Date().toISOString(),
  }
}

/**
 * Computes the exact bit-for-bit Backup V4 SHA-256 logical fingerprint from a
 * partial snapshot (5 small tables + wordRecords metadata/sentinel) plus the
 * cached sorted historical wordRecords and newly appended exported wordRecords.
 */
export async function assembleIncrementalFingerprint(input: {
  accountId: string
  partialSnapshot: WorkspaceSnapshotV4
  wordCache: SqlWordRecordsCache
  exportedNewWordRows: Array<Record<string, unknown>>
  totalWordCount: number
}): Promise<{ logicalFingerprint: string; nextWordCache: SqlWordRecordsCache } | null> {
  const existingSorted = splitCachedCanonicalRows(input.wordCache.sortedCanonicalRowsText)
  if (existingSorted.length !== input.wordCache.wordCount) return null
  if (input.totalWordCount !== input.wordCache.wordCount + input.exportedNewWordRows.length) return null

  let minWordId = input.wordCache.minWordId
  let maxWordId = input.wordCache.maxWordId
  let maxWordCanonical = input.wordCache.maxWordCanonical
  const addedCanonical: string[] = new Array(input.exportedNewWordRows.length)

  for (let i = 0; i < input.exportedNewWordRows.length; i++) {
    const row = input.exportedNewWordRows[i]
    const id = row?.id
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return null
    if (input.wordCache.wordCount > 0 && id <= input.wordCache.maxWordId) return null
    const canonical = stableWorkspaceJson(row)
    if (canonical.includes('\n')) return null
    addedCanonical[i] = canonical
    if (minWordId === null || id < minWordId) minWordId = id
    if (id >= maxWordId) {
      maxWordId = id
      maxWordCanonical = canonical
    }
  }

  const mergedSorted = mergeSortedCanonicalRows(existingSorted, addedCanonical)
  const db = input.partialSnapshot.workspaceData.database as DexieExportShape | null | undefined
  if (!db?.data?.tables || !db?.data?.data) return null

  const patchedTables = db.data.tables.map(t =>
    t.name === 'wordRecords' ? { ...t, rowCount: input.totalWordCount } : t,
  )
  const patchedData = db.data.data.map(entry =>
    entry.tableName === 'wordRecords'
      ? { ...entry, rows: [WORD_RECORDS_SPLICE_SENTINEL] }
      : entry,
  )
  const skeletonData = {
    ...input.partialSnapshot.workspaceData,
    database: {
      ...db,
      data: {
        ...db.data,
        tables: patchedTables,
        data: patchedData,
      },
    },
  }

  const skeletonJson = stableWorkspaceJson(canonicalWorkspaceData(skeletonData))
  const needle = `["${WORD_RECORDS_SPLICE_SENTINEL}"]`
  const firstIdx = skeletonJson.indexOf(needle)
  if (firstIdx === -1 || skeletonJson.indexOf(needle, firstIdx + needle.length) !== -1) {
    return null
  }
  const fullCanonicalJson =
    skeletonJson.slice(0, firstIdx) + '[' + mergedSorted.join(',') + ']' + skeletonJson.slice(firstIdx + needle.length)
  const logicalFingerprint = await sha256Hex(new TextEncoder().encode(fullCanonicalJson))

  return {
    logicalFingerprint,
    nextWordCache: {
      version: 1,
      accountId: input.accountId,
      revision: input.wordCache.revision,
      logicalFingerprint,
      wordCount: input.totalWordCount,
      minWordId,
      maxWordId,
      maxWordCanonical,
      sortedCanonicalRowsText: joinCachedCanonicalRows(mergedSorted),
      updatedAt: new Date().toISOString(),
    },
  }
}

export async function loadSqlWordRecordsCache(accountId: string): Promise<SqlWordRecordsCache | null> {
  const k = key(accountId)
  const db = await openWorkspaceVault()
  try {
    const tx = db.transaction(STORE, 'readonly')
    const done = txDone(tx)
    const raw = await idbRequest<unknown>(tx.objectStore(STORE).get(k))
    await done
    if (!raw || typeof raw !== 'object') return null
    const c = raw as Partial<SqlWordRecordsCache>
    if (
      c.version !== 1 ||
      c.accountId !== accountId ||
      !Number.isSafeInteger(c.revision) ||
      (c.revision ?? 0) < 1 ||
      typeof c.logicalFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(c.logicalFingerprint) ||
      !Number.isSafeInteger(c.wordCount) ||
      (c.wordCount ?? -1) < 0 ||
      !Number.isSafeInteger(c.maxWordId) ||
      (c.maxWordId ?? -1) < 0 ||
      typeof c.maxWordCanonical !== 'string' ||
      typeof c.sortedCanonicalRowsText !== 'string'
    ) {
      return null
    }
    return c as SqlWordRecordsCache
  } finally {
    db.close()
  }
}

export async function saveSqlWordRecordsCache(cache: SqlWordRecordsCache): Promise<void> {
  const k = key(cache.accountId)
  const db = await openWorkspaceVault()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    const done = txDone(tx)
    tx.objectStore(STORE).put({ ...cache, version: 1, updatedAt: new Date().toISOString() }, k)
    await done
  } finally {
    db.close()
  }
}

export async function clearSqlWordRecordsCache(accountId: string): Promise<void> {
  const k = key(accountId)
  const db = await openWorkspaceVault()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    const done = txDone(tx)
    tx.objectStore(STORE).delete(k)
    await done
  } finally {
    db.close()
  }
}
