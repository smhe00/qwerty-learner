/**
 * Guarded pre-mount PostgreSQL incremental sync executor (sql-sync-v1).
 * Preserves every S2 safety invariant:
 * - exclusive writer lease + immutable account checks before & after IO
 * - zero data transfer on noop (fingerprint match)
 * - compact ~1-2 KB single-request commit for daily incremental learning
 * - bounded multi-batch staging (<300 KiB/req) for 42,000+ record initial imports
 * - audited full-snapshot merge (FSRS recomputation + three-way navigation) on conflict
 * - pull journal + staged batched Dexie restore with atomic rollback on pull
 */
import { SyncApiError } from './api'
import { secureRandomUuid } from './sha256-compat'
import type { SqlSyncCommitResponse, SqlSyncMeta, SqlSyncPullPage } from './sql-sync-api'
import type { SqlSyncBaselineState } from './sql-sync-baseline'
import {
  MAX_INCREMENTAL_PULL_NEW_WORDS,
  assembleWorkspaceFromSqlPull,
  buildSqlSyncIndex,
  computeIncrementalSqlDelta,
  computeSqlSyncDelta,
  planIncrementalSqlPull,
} from './sql-sync-codec'
import type {
  IncrementalSqlPullPlan,
  SqlSyncChunkPayload,
  SqlSyncDatabaseMeta,
  SqlSyncDelta,
  SqlSyncReviewStatePayload,
} from './sql-sync-codec'
import { buildSqlWordRecordsCache } from './sql-word-cache'
import type { SqlWordRecordsCache } from './sql-word-cache'
import type { StartupSyncResult } from './startup-sync-v2'
import type { S2ExecutionResult } from './v2-manual-executor'
import type { SyncV2Baseline } from './v2-policy'
import type { PullJournalPort } from './v2-pull-transaction'
import { assertRestorableWorkspaceV4, workspaceFingerprintV4 } from './workspace-v4'
import type { WorkspaceSnapshotV4 } from './workspace-v4'
import type { IncrementalWordCaptureV4 } from './workspace-v4-browser'

const STAGE_BATCH_MAX_BYTES = 260 * 1024
const STAGE_BATCH_MAX_CHUNKS = 20
const STAGE_BATCH_MAX_REVIEWS = 200
const INLINE_COMMIT_MAX_BYTES = 200 * 1024
const INLINE_COMMIT_MAX_CHUNKS = 15
const INLINE_COMMIT_MAX_REVIEWS = 150

export type SqlSyncPullData = Omit<
  SqlSyncPullPage,
  'hasMoreChunks' | 'nextChunkOffset' | 'hasMoreReviews' | 'nextReviewOffset'
>

export type SqlSyncExecutionPort = {
  accountId: string
  registryGeneration: number
  assertQuiescentOwner(): Promise<void>
  flush(): Promise<void>
  capture(): Promise<WorkspaceSnapshotV4>
  readState(): Promise<SqlSyncBaselineState | null>
  saveState(state: Omit<SqlSyncBaselineState, 'version' | 'syncedAt'>): Promise<void>
  readWordCache?(): Promise<SqlWordRecordsCache | null>
  saveWordCache?(cache: SqlWordRecordsCache): Promise<void>
  captureIncremental?(wordCache: SqlWordRecordsCache): Promise<IncrementalWordCaptureV4 | null>
  applyIncrementalPull?(
    plan: IncrementalSqlPullPlan,
    previousWordCache: SqlWordRecordsCache,
    expectedFingerprint: string,
  ): Promise<void>
  readV2Baseline(): Promise<SyncV2Baseline | null>
  compareAndSwapV2Baseline(expected: SyncV2Baseline | null, next: SyncV2Baseline): Promise<void>
  getMeta(): Promise<SqlSyncMeta>
  stage(input: {
    requestId: string
    chunks?: SqlSyncChunkPayload[]
    reviewStates?: SqlSyncReviewStatePayload[]
  }): Promise<{ requestId: string; stagedChunks: number; stagedReviews: number }>
  commit(input: {
    requestId: string
    baseRevision: number
    logicalFingerprint: string
    navigation: WorkspaceSnapshotV4['workspaceData']['navigation']
    settings: WorkspaceSnapshotV4['workspaceData']['settings']
    learnRuntime: WorkspaceSnapshotV4['workspaceData']['learnRuntime']
    databaseMeta: SqlSyncDatabaseMeta
    wordRecordCount: number
    inlineChunks?: SqlSyncChunkPayload[]
    reviewStates?: SqlSyncReviewStatePayload[]
    replaceAll?: boolean
  }): Promise<SqlSyncCommitResponse>
  pull(sinceSeq: number): Promise<SqlSyncPullData>
  saveSource(snapshot: WorkspaceSnapshotV4): Promise<void>
  journal: PullJournalPort
  automaticMerge: {
    build(
      local: WorkspaceSnapshotV4,
      remote: WorkspaceSnapshotV4,
      previous?: SyncV2Baseline['navigation'],
    ): Promise<WorkspaceSnapshotV4>
    archive(local: WorkspaceSnapshotV4, remote: WorkspaceSnapshotV4, candidate: WorkspaceSnapshotV4): Promise<void>
  }
}

export function shouldCompactSqlChunks(remote: Pick<SqlSyncMeta, 'hasData' | 'chunkCount' | 'wordRecordCount'>): boolean {
  if (!remote.hasData || typeof remote.chunkCount !== 'number' || !Number.isSafeInteger(remote.chunkCount)) {
    return false
  }
  const expectedWordChunks = Math.ceil(Math.max(0, remote.wordRecordCount) / 400)
  const threshold = Math.max(120, expectedWordChunks + 60)
  return remote.chunkCount > threshold
}

function estimatePayloadBytes(chunks: SqlSyncChunkPayload[], reviews: SqlSyncReviewStatePayload[]): number {
  let total = 0
  for (const c of chunks) total += c.payloadGz.length + 180
  for (const r of reviews) total += JSON.stringify(r.payload).length + 120
  return total
}

async function commitPreparedDelta(
  port: SqlSyncExecutionPort,
  snapshot: WorkspaceSnapshotV4,
  logicalFingerprint: string,
  baseRevision: number,
  delta: SqlSyncDelta,
): Promise<{ commit: SqlSyncCommitResponse; nextIndex: SqlSyncBaselineState['index'] }> {
  const requestId = 'sql-' + secureRandomUuid()
  const totalBytes = estimatePayloadBytes(delta.chunks, delta.reviewStates)
  const canInline =
    delta.chunks.length <= INLINE_COMMIT_MAX_CHUNKS &&
    delta.reviewStates.length <= INLINE_COMMIT_MAX_REVIEWS &&
    totalBytes <= INLINE_COMMIT_MAX_BYTES

  if (!canInline) {
    // Upload chunks in bounded batches (<260 KiB each)
    let batch: SqlSyncChunkPayload[] = []
    let batchBytes = 0
    for (const chunk of delta.chunks) {
      const size = chunk.payloadGz.length + 180
      if (batch.length > 0 && (batch.length >= STAGE_BATCH_MAX_CHUNKS || batchBytes + size > STAGE_BATCH_MAX_BYTES)) {
        await port.assertQuiescentOwner()
        await port.stage({ requestId, chunks: batch })
        batch = []
        batchBytes = 0
      }
      batch.push(chunk)
      batchBytes += size
    }
    if (batch.length > 0) {
      await port.assertQuiescentOwner()
      await port.stage({ requestId, chunks: batch })
    }

    // Upload review states in bounded batches
    let rBatch: SqlSyncReviewStatePayload[] = []
    let rBytes = 0
    for (const review of delta.reviewStates) {
      const size = JSON.stringify(review.payload).length + 120
      if (rBatch.length > 0 && (rBatch.length >= STAGE_BATCH_MAX_REVIEWS || rBytes + size > STAGE_BATCH_MAX_BYTES)) {
        await port.assertQuiescentOwner()
        await port.stage({ requestId, reviewStates: rBatch })
        rBatch = []
        rBytes = 0
      }
      rBatch.push(review)
      rBytes += size
    }
    if (rBatch.length > 0) {
      await port.assertQuiescentOwner()
      await port.stage({ requestId, reviewStates: rBatch })
    }
  }

  await port.assertQuiescentOwner()
  const commit = await port.commit({
    requestId,
    baseRevision,
    logicalFingerprint,
    navigation: snapshot.workspaceData.navigation,
    settings: snapshot.workspaceData.settings,
    learnRuntime: snapshot.workspaceData.learnRuntime,
    databaseMeta: delta.databaseMeta,
    wordRecordCount: delta.wordRecordCount,
    inlineChunks: canInline ? delta.chunks : [],
    reviewStates: canInline ? delta.reviewStates : [],
    replaceAll: delta.replaceAll,
  })
  return { commit, nextIndex: delta.nextIndex }
}

async function uploadDeltaAndCommit(
  port: SqlSyncExecutionPort,
  snapshot: WorkspaceSnapshotV4,
  logicalFingerprint: string,
  baseRevision: number,
  previousIndex: SqlSyncBaselineState['index'] | null,
): Promise<{ commit: SqlSyncCommitResponse; nextIndex: SqlSyncBaselineState['index'] }> {
  const delta = await computeSqlSyncDelta(snapshot, previousIndex)
  return commitPreparedDelta(port, snapshot, logicalFingerprint, baseRevision, delta)
}

async function pullRemoteSnapshot(
  port: SqlSyncExecutionPort,
  baseSnapshot: WorkspaceSnapshotV4 | null,
  sinceSeq: number,
  prefetchedPull?: SqlSyncPullData | null,
): Promise<{ snapshot: WorkspaceSnapshotV4; pull: SqlSyncPullData }> {
  const pull = prefetchedPull ?? (await port.pull(sinceSeq))
  if (!pull.hasData || !pull.logicalFingerprint || !pull.navigation || !pull.settings || !pull.learnRuntime || !pull.databaseMeta) {
    throw new Error('Cloud SQL pull returned incomplete workspace head')
  }
  try {
    const snapshot = await assembleWorkspaceFromSqlPull({
      accountId: port.accountId,
      logicalFingerprint: pull.logicalFingerprint,
      navigation: pull.navigation,
      settings: pull.settings,
      learnRuntime: pull.learnRuntime,
      databaseMeta: pull.databaseMeta,
      chunks: pull.chunks,
      reviewStates: pull.reviewStates,
      baseSnapshot,
    })
    return { snapshot, pull }
  } catch (error) {
    // If incremental delta assembly fails fingerprint check (e.g. server had replaceAll),
    // fall back cleanly to a full sinceSeq=0 pull so recovery never gets stuck.
    if (sinceSeq > 0) {
      const fullPull = await port.pull(0)
      if (!fullPull.hasData || !fullPull.logicalFingerprint || !fullPull.navigation || !fullPull.settings || !fullPull.learnRuntime || !fullPull.databaseMeta) {
        throw error
      }
      const fullSnapshot = await assembleWorkspaceFromSqlPull({
        accountId: port.accountId,
        logicalFingerprint: fullPull.logicalFingerprint,
        navigation: fullPull.navigation,
        settings: fullPull.settings,
        learnRuntime: fullPull.learnRuntime,
        databaseMeta: fullPull.databaseMeta,
        chunks: fullPull.chunks,
        reviewStates: fullPull.reviewStates,
        baseSnapshot: null,
      })
      return { snapshot: fullSnapshot, pull: fullPull }
    }
    throw error
  }
}

async function saveWordCacheBestEffort(
  port: SqlSyncExecutionPort,
  cache: SqlWordRecordsCache | null,
): Promise<void> {
  if (!cache || !port.saveWordCache) return
  try {
    await port.saveWordCache(cache)
  } catch {
    // Word cache is purely a local performance accelerator; never fail a completed sync.
  }
}

async function persistBothBaselines(
  port: SqlSyncExecutionPort,
  oldV2: SyncV2Baseline | null,
  next: {
    revision: number
    seq: number
    logicalFingerprint: string
    navigation: { currentDict: string; currentChapter: number }
    index: SqlSyncBaselineState['index']
    wordCache?: SqlWordRecordsCache | null
  },
): Promise<void> {
  await port.saveState({
    accountId: port.accountId,
    revision: next.revision,
    seq: next.seq,
    logicalFingerprint: next.logicalFingerprint,
    navigation: structuredClone(next.navigation),
    index: next.index,
  })
  if (next.wordCache) {
    await saveWordCacheBestEffort(port, {
      ...next.wordCache,
      revision: next.revision,
      logicalFingerprint: next.logicalFingerprint,
    })
  }
  try {
    await port.compareAndSwapV2Baseline(oldV2, {
      accountId: port.accountId,
      baseRevision: next.revision,
      logicalFingerprint: next.logicalFingerprint,
      navigation: structuredClone(next.navigation),
    })
  } catch {
    // Keep SQL baseline authoritative if legacy V2 baseline had an older revision
  }
}

export function executeSqlSyncV1(port: SqlSyncExecutionPort, options?: { startup?: false }): Promise<S2ExecutionResult>
export function executeSqlSyncV1(port: SqlSyncExecutionPort, options?: { startup?: boolean }): Promise<StartupSyncResult>
export async function executeSqlSyncV1(
  port: SqlSyncExecutionPort,
  options: { startup?: boolean } = {},
): Promise<StartupSyncResult> {
  await port.assertQuiescentOwner()
  if (!port.accountId.trim() || !Number.isSafeInteger(port.registryGeneration) || port.registryGeneration < 1) {
    throw new Error('SQL Sync requires a valid isolated account workspace generation')
  }
  await port.flush()

  // Read lightweight baselines + cloud meta BEFORE capturing full IndexedDB (20,000+ rows).
  const [sqlState, v2Baseline, remote, wordCache] = await Promise.all([
    port.readState(),
    port.readV2Baseline(),
    port.getMeta(),
    port.readWordCache ? port.readWordCache().catch(() => null) : Promise.resolve(null),
  ])

  // If V2 baseline was cleared (e.g. by portable local V4 backup import), treat sqlState as invalidated too
  const activeState = v2Baseline === null && sqlState !== null ? null : sqlState

  // Startup fast path (matches startup-sync-v2): when cloud revision & fingerprint match
  // our verified baseline and cloud chunks do not need compaction, skip full local DB export/hash
  // so page open & refresh mount immediately.
  if (
    options.startup === true &&
    remote.hasData &&
    activeState !== null &&
    v2Baseline !== null &&
    activeState.revision === remote.revision &&
    activeState.logicalFingerprint === remote.logicalFingerprint &&
    v2Baseline.baseRevision === remote.revision &&
    v2Baseline.logicalFingerprint === remote.logicalFingerprint &&
    !shouldCompactSqlChunks(remote)
  ) {
    await port.assertQuiescentOwner()
    return { status: 'upload-deferred', revision: remote.revision }
  }

  // Incremental fast-push path (Block sync, Daily Completion, manual sync):
  // When cloud is still at our last synced revision and does not need compaction,
  // read ONLY newly appended wordRecords (id > maxWordId) + 5 small tables (~50-150 ms)
  // instead of exporting and sorting 20,000+ historical wordRecords.
  if (
    remote.hasData &&
    activeState !== null &&
    v2Baseline !== null &&
    remote.revision === activeState.revision &&
    remote.logicalFingerprint === activeState.logicalFingerprint &&
    !shouldCompactSqlChunks(remote) &&
    wordCache !== null &&
    wordCache.revision === remote.revision &&
    wordCache.logicalFingerprint === remote.logicalFingerprint &&
    port.captureIncremental
  ) {
    const inc = await port.captureIncremental(wordCache).catch(() => null)
    if (inc) {
      if (inc.logicalFingerprint === remote.logicalFingerprint) {
        return { status: 'noop', revision: remote.revision }
      }
      const incDelta = await computeIncrementalSqlDelta({
        partialSnapshot: inc.partialSnapshot,
        newWordRows: inc.newWordRows,
        previousIndex: activeState.index,
        totalWordCount: inc.totalWordCount,
      })
      if (incDelta) {
        try {
          const { commit, nextIndex } = await commitPreparedDelta(
            port,
            inc.partialSnapshot,
            inc.logicalFingerprint,
            remote.revision,
            incDelta,
          )
          await persistBothBaselines(port, v2Baseline, {
            revision: commit.revision,
            seq: commit.seq,
            logicalFingerprint: inc.logicalFingerprint,
            navigation: inc.partialSnapshot.workspaceData.navigation,
            index: nextIndex,
            wordCache: inc.nextWordCache,
          })
          return { status: 'pushed', revision: commit.revision }
        } catch (error) {
          if (!(error instanceof SyncApiError && error.status === 409 && error.code === 'stale_revision')) {
            throw error
          }
          // Concurrent commit from another device -> fall through cleanly to full capture & lossless merge
        }
      }
    }
  }

  // Incremental fast-pull path (PC 1 -> PC 2 or Mobile -> PC daily catch-up):
  // When remote advanced ahead of our verified local baseline with an append-only
  // delta and our local wordCache is valid, verify local has ZERO edits (~15 ms),
  // pull ONLY the ~2 KB SQL delta, prove the exact SHA-256 logicalFingerprint in
  // memory BEFORE touching storage, then apply ONLY the new wordRecords + 5 small
  // tables in a single atomic RecordDB transaction with 0 page reloads!
  let prefetchedDeltaPull: SqlSyncPullData | null = null
  if (
    remote.hasData &&
    activeState !== null &&
    v2Baseline !== null &&
    wordCache !== null &&
    remote.revision > activeState.revision &&
    v2Baseline.baseRevision === activeState.revision &&
    v2Baseline.logicalFingerprint === activeState.logicalFingerprint &&
    wordCache.revision === activeState.revision &&
    wordCache.logicalFingerprint === activeState.logicalFingerprint &&
    remote.wordRecordCount >= wordCache.wordCount &&
    remote.wordRecordCount - wordCache.wordCount <= MAX_INCREMENTAL_PULL_NEW_WORDS &&
    port.captureIncremental &&
    port.applyIncrementalPull &&
    !(await port.journal.read())
  ) {
    const incLocal = await port.captureIncremental(wordCache).catch(() => null)
    if (incLocal && incLocal.logicalFingerprint === activeState.logicalFingerprint) {
      const deltaPull = await port.pull(activeState.seq)
      if (
        deltaPull.hasData &&
        deltaPull.revision > activeState.revision &&
        deltaPull.logicalFingerprint &&
        deltaPull.navigation &&
        deltaPull.settings &&
        deltaPull.learnRuntime &&
        deltaPull.databaseMeta
      ) {
        let plan: IncrementalSqlPullPlan | null = null
        let planDecompressFailed = false
        try {
          plan = await planIncrementalSqlPull({
            accountId: port.accountId,
            localPartialSnapshot: incLocal.partialSnapshot,
            previousIndex: activeState.index,
            wordCache,
            pull: {
              logicalFingerprint: deltaPull.logicalFingerprint,
              navigation: deltaPull.navigation,
              settings: deltaPull.settings,
              learnRuntime: deltaPull.learnRuntime,
              databaseMeta: deltaPull.databaseMeta,
              chunks: deltaPull.chunks,
              reviewStates: deltaPull.reviewStates,
            },
          })
        } catch {
          planDecompressFailed = true
        }
        if (plan) {
          await port.assertQuiescentOwner()
          try {
            await port.applyIncrementalPull(plan, wordCache, deltaPull.logicalFingerprint)
          } catch {
            // Local was proven unchanged (0 user edits). If direct-apply failed
            // after potentially touching RecordDB/localStorage, fail closed by
            // staging a verified full sinceSeq=0 pull journal for clean reload
            // recovery instead of falling through into conflict merge.
            await port.assertQuiescentOwner()
            const { snapshot: fullTarget, pull: fullPull } = await pullRemoteSnapshot(port, null, 0)
            assertRestorableWorkspaceV4(fullTarget)
            const fullIndex = await buildSqlSyncIndex(fullTarget)
            await port.journal.stage({
              version: 1,
              accountId: port.accountId,
              registryGeneration: port.registryGeneration,
              revision: fullPull.revision,
              fingerprint: fullPull.logicalFingerprint as string,
              oldBaseline: v2Baseline,
              snapshot: fullTarget,
            })
            await port.saveState({
              accountId: port.accountId,
              revision: fullPull.revision,
              seq: fullPull.seq,
              logicalFingerprint: fullPull.logicalFingerprint as string,
              navigation: structuredClone(fullTarget.workspaceData.navigation),
              index: fullIndex,
            })
            await saveWordCacheBestEffort(
              port,
              buildSqlWordRecordsCache({
                accountId: port.accountId,
                revision: fullPull.revision,
                logicalFingerprint: fullPull.logicalFingerprint as string,
                snapshot: fullTarget,
              }),
            )
            return { status: 'pull-reload-required', revision: fullPull.revision }
          }
          await persistBothBaselines(port, v2Baseline, {
            revision: deltaPull.revision,
            seq: deltaPull.seq,
            logicalFingerprint: deltaPull.logicalFingerprint,
            navigation: plan.navigation,
            index: plan.nextIndex,
            wordCache: plan.nextWordCache,
          })
          return { status: 'pulled', revision: deltaPull.revision }
        }
        if (!planDecompressFailed) {
          // Reuse this already-fetched delta in the full-pull fallback below so
          // compaction/non-append-only pulls never pay for a duplicate download.
          prefetchedDeltaPull = deltaPull
        }
      }
    }
  }

  const local = await port.capture()
  assertRestorableWorkspaceV4(local)
  if (local.metadata.source.kind !== 'account' || local.metadata.source.accountId !== port.accountId) {
    throw new Error('SQL Sync working workspace immutable account mismatch')
  }

  const localFingerprint = await workspaceFingerprintV4(local)

  // 1. Exact content match -> NOOP (0 data transfer!), or opportunistic compaction
  //    when fragmented small chunks exceed threshold (repacks atomically via replaceAll CAS).
  if (remote.hasData && remote.logicalFingerprint === localFingerprint) {
    if (shouldCompactSqlChunks(remote)) {
      try {
        const { commit, nextIndex } = await uploadDeltaAndCommit(port, local, localFingerprint, remote.revision, null)
        await persistBothBaselines(port, v2Baseline, {
          revision: commit.revision,
          seq: commit.seq,
          logicalFingerprint: localFingerprint,
          navigation: local.workspaceData.navigation,
          index: nextIndex,
          wordCache: buildSqlWordRecordsCache({
            accountId: port.accountId,
            revision: commit.revision,
            logicalFingerprint: localFingerprint,
            snapshot: local,
          }),
        })
        return { status: 'noop', revision: commit.revision }
      } catch {
        // Compaction is opportunistic: local and cloud already match logically,
        // so fall through to noop on transient network failure or concurrent 409.
      }
    }
    if (!activeState || activeState.revision !== remote.revision || activeState.logicalFingerprint !== localFingerprint) {
      const idx = await buildSqlSyncIndex(local)
      await persistBothBaselines(port, v2Baseline, {
        revision: remote.revision,
        seq: remote.seq,
        logicalFingerprint: localFingerprint,
        navigation: local.workspaceData.navigation,
        index: idx,
        wordCache: buildSqlWordRecordsCache({
          accountId: port.accountId,
          revision: remote.revision,
          logicalFingerprint: localFingerprint,
          snapshot: local,
        }),
      })
    } else if (!wordCache || wordCache.revision !== remote.revision || wordCache.logicalFingerprint !== localFingerprint) {
      await saveWordCacheBestEffort(
        port,
        buildSqlWordRecordsCache({
          accountId: port.accountId,
          revision: remote.revision,
          logicalFingerprint: localFingerprint,
          snapshot: local,
        }),
      )
    }
    return { status: 'noop', revision: remote.revision }
  }

  // 2. Empty cloud account -> initial push (supports 42,000+ imported backup records!)
  if (!remote.hasData) {
    const { commit, nextIndex } = await uploadDeltaAndCommit(port, local, localFingerprint, 0, null)
    await persistBothBaselines(port, v2Baseline, {
      revision: commit.revision,
      seq: commit.seq,
      logicalFingerprint: localFingerprint,
      navigation: local.workspaceData.navigation,
      index: nextIndex,
      wordCache: buildSqlWordRecordsCache({
        accountId: port.accountId,
        revision: commit.revision,
        logicalFingerprint: localFingerprint,
        snapshot: local,
      }),
    })
    return { status: 'pushed', revision: commit.revision }
  }

  // 3. Local unchanged relative to synced baseline & remote advanced -> incremental PULL
  const localUnchanged =
    activeState !== null &&
    activeState.logicalFingerprint === localFingerprint &&
    remote.revision > activeState.revision

  // 3b. Fresh/blank device with no local learning records and no baseline -> full PULL
  const localWordCount = (local.workspaceData.database as { data: { data: Array<{ tableName: string; rows: unknown[] }> } })
    .data.data.find(t => t.tableName === 'wordRecords')?.rows.length ?? 0
  const localReviewCount = (local.workspaceData.database as { data: { data: Array<{ tableName: string; rows: unknown[] }> } })
    .data.data.find(t => t.tableName === 'reviewWordStates')?.rows.length ?? 0
  const isBlankDevice = activeState === null && v2Baseline === null && localWordCount === 0 && localReviewCount === 0

  if (localUnchanged || isBlankDevice) {
    if (await port.journal.read()) throw new Error('Previous sync pull journal requires recovery')
    await port.assertQuiescentOwner()
    const { snapshot: target, pull } = await pullRemoteSnapshot(
      port,
      localUnchanged ? local : null,
      localUnchanged && activeState ? activeState.seq : 0,
      localUnchanged && activeState ? prefetchedDeltaPull : null,
    )
    assertRestorableWorkspaceV4(target)
    await port.saveSource(local)
    const targetIndex = await buildSqlSyncIndex(target)
    await port.journal.stage({
      version: 1,
      accountId: port.accountId,
      registryGeneration: port.registryGeneration,
      revision: pull.revision,
      fingerprint: pull.logicalFingerprint as string,
      oldBaseline: v2Baseline,
      snapshot: target,
    })
    await port.saveState({
      accountId: port.accountId,
      revision: pull.revision,
      seq: pull.seq,
      logicalFingerprint: pull.logicalFingerprint as string,
      navigation: structuredClone(target.workspaceData.navigation),
      index: targetIndex,
    })
    await saveWordCacheBestEffort(
      port,
      buildSqlWordRecordsCache({
        accountId: port.accountId,
        revision: pull.revision,
        logicalFingerprint: pull.logicalFingerprint as string,
        snapshot: target,
      }),
    )
    return { status: 'pull-reload-required', revision: pull.revision }
  }

  // 4. Local changed & remote still at our last synced revision -> incremental PUSH
  //    (single ~2 KB request, or atomic full repack when chunkCount exceeded compaction threshold)
  const remoteUnchanged = activeState !== null && remote.revision === activeState.revision
  if (remoteUnchanged && activeState) {
    try {
      const { commit, nextIndex } = await uploadDeltaAndCommit(
        port,
        local,
        localFingerprint,
        remote.revision,
        shouldCompactSqlChunks(remote) ? null : activeState.index,
      )
      await persistBothBaselines(port, v2Baseline, {
        revision: commit.revision,
        seq: commit.seq,
        logicalFingerprint: localFingerprint,
        navigation: local.workspaceData.navigation,
        index: nextIndex,
        wordCache: buildSqlWordRecordsCache({
          accountId: port.accountId,
          revision: commit.revision,
          logicalFingerprint: localFingerprint,
          snapshot: local,
        }),
      })
      return { status: 'pushed', revision: commit.revision }
    } catch (error) {
      // Another device committed between meta check and commit -> fall through to merge!
      if (!(error instanceof SyncApiError && error.status === 409 && error.code === 'stale_revision')) {
        throw error
      }
    }
  }

  // 5. Diverged / concurrent conflict -> pull remote, merge losslessly, archive originals, commit & apply!
  if (await port.journal.read()) throw new Error('Previous sync pull journal requires recovery')
  await port.assertQuiescentOwner()
  const { snapshot: remoteSnapshot, pull } = await pullRemoteSnapshot(port, null, 0)
  const candidate = await port.automaticMerge.build(
    local,
    remoteSnapshot,
    activeState?.navigation ?? v2Baseline?.navigation,
  )
  assertRestorableWorkspaceV4(candidate)
  if (candidate.metadata.source.kind !== 'account' || candidate.metadata.source.accountId !== port.accountId) {
    throw new Error('SQL automatic merge candidate owner mismatch')
  }
  const mergedFingerprint = await workspaceFingerprintV4(candidate)
  await port.automaticMerge.archive(local, remoteSnapshot, candidate)
  await port.saveSource(local)

  let finalRevision = pull.revision
  let finalSeq = pull.seq
  let finalIndex: SqlSyncBaselineState['index']
  if (mergedFingerprint !== pull.logicalFingerprint) {
    // Diff against remoteSnapshot so we only transmit records not already in cloud SQL!
    const remoteIndex = await buildSqlSyncIndex(remoteSnapshot)
    const uploaded = await uploadDeltaAndCommit(port, candidate, mergedFingerprint, pull.revision, remoteIndex)
    finalRevision = uploaded.commit.revision
    finalSeq = uploaded.commit.seq
    finalIndex = uploaded.nextIndex
  } else {
    finalIndex = await buildSqlSyncIndex(candidate)
  }

  if (mergedFingerprint === localFingerprint) {
    await persistBothBaselines(port, v2Baseline, {
      revision: finalRevision,
      seq: finalSeq,
      logicalFingerprint: mergedFingerprint,
      navigation: candidate.workspaceData.navigation,
      index: finalIndex,
      wordCache: buildSqlWordRecordsCache({
        accountId: port.accountId,
        revision: finalRevision,
        logicalFingerprint: mergedFingerprint,
        snapshot: candidate,
      }),
    })
    return { status: 'pushed', revision: finalRevision }
  }

  await port.journal.stage({
    version: 1,
    accountId: port.accountId,
    registryGeneration: port.registryGeneration,
    revision: finalRevision,
    fingerprint: mergedFingerprint,
    oldBaseline: v2Baseline,
    snapshot: candidate,
  })
  await port.saveState({
    accountId: port.accountId,
    revision: finalRevision,
    seq: finalSeq,
    logicalFingerprint: mergedFingerprint,
    navigation: structuredClone(candidate.workspaceData.navigation),
    index: finalIndex,
  })
  await saveWordCacheBestEffort(
    port,
    buildSqlWordRecordsCache({
      accountId: port.accountId,
      revision: finalRevision,
      logicalFingerprint: mergedFingerprint,
      snapshot: candidate,
    }),
  )
  return { status: 'pull-reload-required', revision: finalRevision, automaticMerge: true }
}
