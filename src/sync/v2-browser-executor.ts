/**
 * Production-shaped S2 adapter for use ONLY during the guarded pre-mount
 * S1 writer lease. Importing this module initializes RecordDB/Jotai; its
 * caller MUST require a fresh navigation after the Sync outcome.
 *
 * Deliberately not called by Cloud Sync V1 UI or mounted React handlers.
 */
import { getSyncV2Meta, getSyncV2MetaWithBinaryMigration,
  getSyncV2Snapshot, getSyncV2SnapshotBinary, putSyncV2Binary } from './api'
import { loadAuth } from './auth'
import { compareAndSwapSyncV2Baseline, loadSyncV2Baseline } from './v2-baseline'
import type { StartupSyncResult } from './startup-sync-v2'
import type { S2ExecutionResult } from './v2-manual-executor'
import type { SyncV2ExecutionPort } from './v2-manual-executor'
import { syncV2PullJournalPort } from './v2-pull-journal'
import { assertWorkspaceMigrationWitness } from './workspace-storage-witness'
import {
  applyIncrementalSqlPullV4,
  captureIncrementalWordDeltaV4,
  captureWorkingWorkspaceV4,
} from './workspace-v4-browser'
import { saveWorkspaceToVault, workspaceRegistryPort } from './workspace-vault'
import type { GuardedWorkspaceBoot } from './workspace-bootstrap'
import { flushReviewRecordWrites } from '@/utils/db/review-record-writer'

type SyncBoot = Pick<GuardedWorkspaceBoot, 'mode' | 'registry'>

export function executePreMountManualSyncV2(boot: SyncBoot, options?: { startup?: false }): Promise<S2ExecutionResult>
export function executePreMountManualSyncV2(boot: SyncBoot, options: { startup?: boolean }): Promise<StartupSyncResult>
export async function executePreMountManualSyncV2(
  boot: SyncBoot,
  options: { startup?: boolean } = {},
): Promise<StartupSyncResult> {
  const owner = boot.registry.active
  if (boot.mode !== 'isolated' || boot.registry.pending ||
      owner.kind !== 'account' || boot.registry.generation < 1) {
    throw new Error('S2 Sync requires an initialized, isolated account workspace')
  }
  const accountId = owner.accountId
  const auth = loadAuth({ preserveExpired: true })
  if (!auth || auth.user.userId !== accountId ||
      !auth.token || auth.expiresAt * 1000 <= Date.now()) {
    throw new Error('S2 account session is missing, expired or mismatched: reauthenticate first')
  }
  const recheck = async () => {
    const now = await workspaceRegistryPort.read()
    if (now.generation !== boot.registry.generation || now.pending !== null ||
        now.active.kind !== 'account' || now.active.accountId !== accountId) {
      throw new Error('S2 isolated working DB owner/generation changed')
    }
    const activeAuth = loadAuth({ preserveExpired: true })
    if (!activeAuth || activeAuth.user.userId !== accountId ||
        activeAuth.token !== auth.token || activeAuth.expiresAt * 1000 <= Date.now()) {
      throw new Error('S2 account authentication changed during Sync')
    }
    assertWorkspaceMigrationWitness()
  }
  await recheck()
  const identity = { kind: 'account' as const, accountId }
  const { supportsSqlSyncV1 } = await import('./sql-sync-api')
  if (await supportsSqlSyncV1()) {
    const [
      { commitSqlSync, getSqlSyncMeta, pullAllSqlSyncDelta, stageSqlSyncBatch },
      { loadSqlSyncState, saveSqlSyncState },
      { loadSqlWordRecordsCache, saveSqlWordRecordsCache },
      { executeSqlSyncV1 },
    ] =
      await Promise.all([
        import('./sql-sync-api'),
        import('./sql-sync-baseline'),
        import('./sql-word-cache'),
        import('./sql-sync-executor'),
      ])
    const sqlOutcome = await executeSqlSyncV1({
      accountId,
      registryGeneration: boot.registry.generation,
      assertQuiescentOwner: recheck,
      flush: () => flushReviewRecordWrites(),
      capture: () => captureWorkingWorkspaceV4(identity, 'sync'),
      readState: () => loadSqlSyncState(accountId),
      saveState: state => saveSqlSyncState(state),
      readWordCache: () => loadSqlWordRecordsCache(accountId),
      saveWordCache: cache => saveSqlWordRecordsCache(cache),
      captureIncremental: wordCache => captureIncrementalWordDeltaV4(identity, wordCache),
      applyIncrementalPull: (plan, previousWordCache, expectedFingerprint) =>
        applyIncrementalSqlPullV4(identity, plan, previousWordCache, expectedFingerprint),
      readV2Baseline: () => loadSyncV2Baseline(accountId),
      compareAndSwapV2Baseline: (expected, next) => compareAndSwapSyncV2Baseline(accountId, expected, next),
      getMeta: () => getSqlSyncMeta(auth.token),
      stage: input => stageSqlSyncBatch(auth.token, input),
      commit: input => commitSqlSync(auth.token, input),
      pull: sinceSeq => pullAllSqlSyncDelta(auth.token, sinceSeq),
      saveSource: snapshot => saveWorkspaceToVault(identity, snapshot),
      journal: syncV2PullJournalPort,
      automaticMerge: {
        build: async (local, remote, previous) => {
          const { mergeAccountV4Snapshots } = await import('./automatic-v4-browser')
          await recheck()
          return mergeAccountV4Snapshots(local, remote, previous)
        },
        archive: async (local, remote, candidate) => {
          const { archiveAutomaticV4Merge } = await import('./automatic-v4-archive')
          await recheck()
          await archiveAutomaticV4Merge(accountId, boot.registry.generation, local, remote, candidate)
        },
      },
    }, options)
    return sqlOutcome
  }
  const port: SyncV2ExecutionPort = {
    accountId,
    registryGeneration: boot.registry.generation,
    assertQuiescentOwner: recheck,
    flush: () => flushReviewRecordWrites(),
    capture: () => captureWorkingWorkspaceV4(identity, 'sync'),
    readBaseline: () => loadSyncV2Baseline(accountId),
    compareAndSwapBaseline: (expected, next) =>
      compareAndSwapSyncV2Baseline(accountId, expected, next),
    // Read-only metadata for deterministic conflict/noop/push/pull decision.
    getMeta: () => getSyncV2Meta(auth.token),
    // Only after noop/pull is authorized may the old cloud revision migrate.
    migrateBinary: async pinned => {
      await recheck()
      return getSyncV2MetaWithBinaryMigration(auth.token, pinned)
    },
    getSnapshot: pinned => pinned?.storageEncoding === 'base64'
      ? getSyncV2Snapshot(auth.token) : getSyncV2SnapshotBinary(auth.token),
    put: input => putSyncV2Binary(auth.token,
      { ...input, deviceId: 'qwerty-web-s2-manual' }),
    saveSource: snapshot => saveWorkspaceToVault(identity, snapshot),
    journal: syncV2PullJournalPort,
    automaticMerge: {
      build: async (local, remote, previous) => {
        const { mergeAccountV4Snapshots } = await import('./automatic-v4-browser')
        await recheck()
        return mergeAccountV4Snapshots(local, remote, previous)
      },
      archive: async (local, remote, candidate) => {
        const { archiveAutomaticV4Merge } = await import('./automatic-v4-archive')
        await recheck()
        await archiveAutomaticV4Merge(accountId, boot.registry.generation, local, remote, candidate)
      },
    },
  }
  const { executeStartupSyncV2 } = await import('./startup-sync-v2')
  const { readStartupLocalDigest, startupLocalProofCache } = await import('./startup-local-proof-browser')
  // Manual/Block completion still performs the complete sync, then refreshes
  // the proof so the next opening can use the records just synchronized.
  return executeStartupSyncV2(port, {
    readDigest: readStartupLocalDigest,
    read: () => startupLocalProofCache.read(accountId),
    save: proof => startupLocalProofCache.save(accountId, proof),
  }, { allowReuse: options.startup === true })
}
