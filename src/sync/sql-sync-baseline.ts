/**
 * Durable per-account SQL incremental sync state stored inside the existing
 * S1 workspace vault registry (no IndexedDB schema bump required).
 * Tracks the last verified SQL revision, seq watermark, and per-record hashes
 * so subsequent study syncs transmit ONLY the newly added/changed records.
 */
import type { SqlSyncLocalIndex } from './sql-sync-codec'
import { openWorkspaceVault } from './workspace-vault'

const STORE = 'registry'
const KEY_PREFIX = 'sql-sync-state:'

export type SqlSyncBaselineState = {
  version: 1
  accountId: string
  revision: number
  seq: number
  logicalFingerprint: string
  navigation: { currentDict: string; currentChapter: number }
  index: SqlSyncLocalIndex
  syncedAt: string
}

function key(accountId: string): string {
  if (!accountId || !accountId.trim() || accountId !== accountId.trim()) {
    throw new Error('SQL sync state requires a canonical immutable account ID')
  }
  return KEY_PREFIX + encodeURIComponent(accountId)
}

function idbRequest<T>(item: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    item.onsuccess = () => resolve(item.result)
    item.onerror = () => reject(item.error ?? new Error('SQL sync state IDB request failed'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('SQL sync state transaction aborted'))
    tx.onerror = () => reject(tx.error ?? new Error('SQL sync state transaction failed'))
  })
}

export async function loadSqlSyncState(accountId: string): Promise<SqlSyncBaselineState | null> {
  const k = key(accountId)
  const db = await openWorkspaceVault()
  try {
    const tx = db.transaction(STORE, 'readonly')
    const done = txDone(tx)
    const raw = await idbRequest<unknown>(tx.objectStore(STORE).get(k))
    await done
    if (!raw || typeof raw !== 'object') return null
    const state = raw as Partial<SqlSyncBaselineState>
    if (
      state.version !== 1 ||
      state.accountId !== accountId ||
      !Number.isSafeInteger(state.revision) ||
      !Number.isSafeInteger(state.seq) ||
      typeof state.logicalFingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(state.logicalFingerprint) ||
      !state.index ||
      !state.navigation
    ) {
      return null
    }
    return state as SqlSyncBaselineState
  } finally {
    db.close()
  }
}

export async function saveSqlSyncState(state: Omit<SqlSyncBaselineState, 'version' | 'syncedAt'>): Promise<void> {
  const k = key(state.accountId)
  const db = await openWorkspaceVault()
  try {
    const tx = db.transaction(STORE, 'readwrite')
    const done = txDone(tx)
    tx.objectStore(STORE).put(
      { ...state, version: 1, syncedAt: new Date().toISOString() } satisfies SqlSyncBaselineState,
      k,
    )
    await done
  } finally {
    db.close()
  }
}

export async function clearSqlSyncState(accountId: string): Promise<void> {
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
