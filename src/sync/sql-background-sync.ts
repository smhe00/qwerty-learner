/**
 * Silent debounced background SQL incremental push (sql-sync-v1).
 * Runs while the React learning UI is mounted after word commits, pushing ONLY
 * tiny newly-added/updated records (~1-5 KB) to PostgreSQL without reloading
 * the page or interrupting typing.
 *
 * Safety invariants:
 * - Strictly outbound push-only: NEVER mutates RecordDB or localStorage.
 * - Requires an already-verified SQL baseline (revision >= 1) and matching
 *   S1 account ownership; never races initial imports or blank-device restores.
 * - Serialized single-flight mutex prevents overlapping commits.
 * - On 409 stale_revision or 401 auth failure, pauses silently until explicit
 *   sync / reload runs the full guarded pre-mount conflict merge.
 */
import { SyncApiError } from './api'
import { loadAuth } from './auth'
import { secureRandomUuid } from './sha256-compat'
import { commitSqlSync, supportsSqlSyncV1 } from './sql-sync-api'
import { loadSqlSyncState, saveSqlSyncState } from './sql-sync-baseline'
import { computeSqlSyncDelta } from './sql-sync-codec'
import { compareAndSwapSyncV2Baseline, loadSyncV2Baseline } from './v2-baseline'
import { assertRestorableWorkspaceV4, workspaceFingerprintV4 } from './workspace-v4'
import { captureWorkingWorkspaceV4 } from './workspace-v4-browser'
import { workspaceRegistryPort } from './workspace-vault'
import { appendDeveloperTrace } from '@/dev/diagnostic-trace'
import { flushReviewRecordWrites } from '@/utils/db/review-record-writer'

const DEBOUNCE_MS = 4000
const MAX_WAIT_MS = 20000
const INLINE_MAX_BYTES = 200 * 1024
const INLINE_MAX_CHUNKS = 15
const INLINE_MAX_REVIEWS = 150

export type BackgroundSqlSyncState = {
  status: 'idle' | 'scheduled' | 'syncing' | 'synced' | 'paused-conflict' | 'paused-auth' | 'offline' | 'error'
  revision: number | null
  pushedCount: number
  lastPushAt: number | null
}

let dirty = false
let inFlight: Promise<void> | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
let maxWaitTimer: ReturnType<typeof setTimeout> | null = null
let pausedReason: 'conflict' | 'auth' | null = null
let listenersInstalled = false

const state: BackgroundSqlSyncState = {
  status: 'idle',
  revision: null,
  pushedCount: 0,
  lastPushAt: null,
}

function publishState(patch: Partial<BackgroundSqlSyncState>): void {
  Object.assign(state, patch)
  if (typeof window !== 'undefined') {
    const win = window as unknown as { __qwertyBackgroundSqlSync?: BackgroundSqlSyncState }
    win.__qwertyBackgroundSqlSync = { ...state }
  }
}

function clearTimers(): void {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer)
    debounceTimer = null
  }
  if (maxWaitTimer !== null) {
    clearTimeout(maxWaitTimer)
    maxWaitTimer = null
  }
}

async function runSingleBackgroundPush(): Promise<void> {
  if (pausedReason !== null) return
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    publishState({ status: 'offline' })
    return
  }
  if (!(await supportsSqlSyncV1())) return

  const registry = await workspaceRegistryPort.read()
  if (registry.generation < 1 || registry.pending || registry.active.kind !== 'account') return
  const accountId = registry.active.accountId

  const auth = loadAuth({ preserveExpired: true })
  if (!auth || auth.user.userId !== accountId || !auth.token || auth.expiresAt * 1000 <= Date.now()) {
    pausedReason = 'auth'
    publishState({ status: 'paused-auth' })
    return
  }

  const [sqlState, v2Baseline] = await Promise.all([
    loadSqlSyncState(accountId),
    loadSyncV2Baseline(accountId),
  ])
  if (!sqlState || !v2Baseline || sqlState.revision < 1 || v2Baseline.baseRevision !== sqlState.revision) {
    // Wait for initial/explicit guarded sync to establish a verified SQL baseline first.
    return
  }

  // Let post-commit review/achievement micro-tasks settle and flush review writes
  await flushReviewRecordWrites()
  const identity = { kind: 'account' as const, accountId }
  const local = await captureWorkingWorkspaceV4(identity, 'sync')
  assertRestorableWorkspaceV4(local)
  if (local.metadata.source.kind !== 'account' || local.metadata.source.accountId !== accountId) return

  const localFingerprint = await workspaceFingerprintV4(local)
  if (localFingerprint === sqlState.logicalFingerprint) {
    publishState({ status: 'synced', revision: sqlState.revision })
    return
  }

  const delta = await computeSqlSyncDelta(local, sqlState.index)
  if (delta.replaceAll) {
    // Structural deletions or backup imports belong to the pre-mount guarded sync.
    return
  }
  let approxBytes = 0
  for (const c of delta.chunks) approxBytes += c.payloadGz.length + 180
  for (const r of delta.reviewStates) approxBytes += JSON.stringify(r.payload).length + 120
  if (delta.chunks.length > INLINE_MAX_CHUNKS || delta.reviewStates.length > INLINE_MAX_REVIEWS || approxBytes > INLINE_MAX_BYTES) {
    return
  }

  // Re-verify account ownership right before transmitting
  const recheckReg = await workspaceRegistryPort.read()
  const recheckAuth = loadAuth({ preserveExpired: true })
  if (
    recheckReg.generation !== registry.generation ||
    recheckReg.pending !== null ||
    recheckReg.active.kind !== 'account' ||
    recheckReg.active.accountId !== accountId ||
    !recheckAuth ||
    recheckAuth.token !== auth.token
  ) {
    return
  }

  publishState({ status: 'syncing' })
  const committed = await commitSqlSync(auth.token, {
    requestId: 'bg-' + secureRandomUuid(),
    baseRevision: sqlState.revision,
    logicalFingerprint: localFingerprint,
    navigation: local.workspaceData.navigation,
    settings: local.workspaceData.settings,
    learnRuntime: local.workspaceData.learnRuntime,
    databaseMeta: delta.databaseMeta,
    wordRecordCount: delta.wordRecordCount,
    inlineChunks: delta.chunks,
    reviewStates: delta.reviewStates,
    replaceAll: false,
  })

  await saveSqlSyncState({
    accountId,
    revision: committed.revision,
    seq: committed.seq,
    logicalFingerprint: localFingerprint,
    navigation: structuredClone(local.workspaceData.navigation),
    index: delta.nextIndex,
  })
  try {
    await compareAndSwapSyncV2Baseline(accountId, v2Baseline, {
      accountId,
      baseRevision: committed.revision,
      logicalFingerprint: localFingerprint,
      navigation: structuredClone(local.workspaceData.navigation),
    })
  } catch {
    // Baseline CAS mismatch means another sync moved it; SQL state remains valid.
  }

  publishState({
    status: 'synced',
    revision: committed.revision,
    pushedCount: state.pushedCount + 1,
    lastPushAt: Date.now(),
  })
  appendDeveloperTrace({
    scope: 'runtime',
    event: 'background-sql-push-ok',
    details: {
      revision: committed.revision,
      chunks: delta.chunks.length,
      reviews: delta.reviewStates.length,
      approxBytes,
    },
  })
}

export async function flushBackgroundSqlSyncNow(): Promise<void> {
  clearTimers()
  if (pausedReason !== null) return
  if (inFlight) {
    dirty = true
    return inFlight
  }
  dirty = false
  inFlight = runSingleBackgroundPush()
    .catch((error) => {
      if (error instanceof SyncApiError && error.status === 409 && error.code === 'stale_revision') {
        pausedReason = 'conflict'
        publishState({ status: 'paused-conflict' })
        appendDeveloperTrace({ scope: 'runtime', event: 'background-sql-paused-conflict' })
        return
      }
      if (error instanceof SyncApiError && error.status === 401) {
        pausedReason = 'auth'
        publishState({ status: 'paused-auth' })
        return
      }
      // Transient failure: mark dirty for retry on next word or reconnect.
      dirty = true
      publishState({ status: 'error' })
      appendDeveloperTrace({
        scope: 'runtime',
        event: 'background-sql-push-deferred',
        details: { code: error instanceof SyncApiError ? error.code : 'network_or_runtime' },
      })
    })
    .finally(() => {
      inFlight = null
      if (dirty && pausedReason === null && typeof navigator !== 'undefined' && navigator.onLine) {
        scheduleBackgroundSqlSync()
      }
    })
  return inFlight
}

export function scheduleBackgroundSqlSync(delayMs = DEBOUNCE_MS): void {
  if (pausedReason !== null) return
  dirty = true
  publishState({ status: 'scheduled' })
  if (debounceTimer !== null) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void flushBackgroundSqlSyncNow()
  }, delayMs)
  if (maxWaitTimer === null) {
    maxWaitTimer = setTimeout(() => {
      maxWaitTimer = null
      if (dirty) void flushBackgroundSqlSyncNow()
    }, MAX_WAIT_MS)
  }
}

export function installBackgroundSqlSyncListeners(): () => void {
  if (listenersInstalled || typeof window === 'undefined') return () => undefined
  listenersInstalled = true
  publishState({ status: 'idle' })

  const onVisibility = () => {
    if (document.visibilityState === 'hidden' && dirty && pausedReason === null) {
      void flushBackgroundSqlSyncNow()
    }
  }
  const onOnline = () => {
    if (dirty && pausedReason === null) {
      scheduleBackgroundSqlSync(1500)
    }
  }
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('online', onOnline)

  return () => {
    listenersInstalled = false
    clearTimers()
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('online', onOnline)
  }
}
