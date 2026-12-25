/**
 * Frontend HTTP transport for PostgreSQL incremental sync (sql-sync-v1).
 * Automatically checks /api/health capability so production Blob deployments
 * are never touched while MY_PG-bound staging uses record-level SQL sync.
 */
import { SyncApiError } from './api'
import { noteCloudActivity } from './idle-maintenance-trigger'
import { secureLearningEntry } from './learning-sync-policy'
import type {
  SqlSyncChunkPayload,
  SqlSyncDatabaseMeta,
  SqlSyncReviewStatePayload,
} from './sql-sync-codec'
import type { WorkspaceSnapshotV4 } from './workspace-v4'

export type SqlSyncMeta = {
  hasData: boolean
  revision: number
  seq: number
  logicalFingerprint: string | null
  wordRecordCount: number
  navigation: { currentDict: string; currentChapter: number } | null
  updatedAt: string | null
  storageBackend: 'postgres'
}

export type SqlSyncCommitResponse = {
  ok: true
  status: 'committed' | 'replayed'
  revision: number
  seq: number
  logicalFingerprint: string
  wordRecordCount: number
  stagedChunks: number
  stagedReviews: number
  storageBackend: 'postgres'
}

export type SqlSyncPullPage = {
  ok: true
  hasData: boolean
  revision: number
  seq: number
  logicalFingerprint: string | null
  navigation: WorkspaceSnapshotV4['workspaceData']['navigation'] | null
  settings: WorkspaceSnapshotV4['workspaceData']['settings'] | null
  learnRuntime: WorkspaceSnapshotV4['workspaceData']['learnRuntime'] | null
  databaseMeta: SqlSyncDatabaseMeta | null
  wordRecordCount: number
  updatedAt: string | null
  chunks: SqlSyncChunkPayload[]
  reviewStates: SqlSyncReviewStatePayload[]
  hasMoreChunks: boolean
  nextChunkOffset: number
  hasMoreReviews: boolean
  nextReviewOffset: number
  storageBackend: 'postgres'
}

function sqlApiUrl(path: string): string {
  if (typeof window !== 'undefined' && /(?:^|\.)edgeone\.(?:dev|cool)$/i.test(window.location.hostname)) {
    return path
  }
  const configuredBase = String(import.meta.env.VITE_QWERTY_SYNC_BASE_URL || '').trim()
  if (!configuredBase) return path
  const base = new URL(configuredBase)
  const url = new URL(path, `${base.origin}/`)
  base.searchParams.forEach((v, k) => url.searchParams.set(k, v))
  return url.toString()
}

async function sqlRequest<T>(
  path: string,
  { method = 'GET', token, body, timeoutMs = 45000 }: { method?: string; token?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  if (typeof window !== 'undefined' && secureLearningEntry(window.location.href)) {
    throw new SyncApiError(403, 'https_required', '请打开 HTTPS 安全站点后登录和同步。')
  }
  if (import.meta.env.VITE_QWERTY_SYNC_DISABLED === 'true' || REACT_APP_DEPLOY_ENV === 'pages') {
    throw new SyncApiError(403, 'cloud_disabled', 'GitHub Pages 测试版禁用云账号和云同步。')
  }

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (token) headers.Authorization = `Bearer ${token}`

  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), timeoutMs)
  let response: Response
  let text: string
  try {
    response = await fetch(sqlApiUrl(path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      signal: abort.signal,
    })
    text = await response.text()
  } finally {
    clearTimeout(timer)
  }

  let data: unknown = null
  if (text) {
    try { data = JSON.parse(text) } catch {
      throw new SyncApiError(response.status, 'invalid_response', `SQL Sync API returned non-JSON HTTP ${response.status}`)
    }
  }
  if (!response.ok) {
    const err = (data || {}) as { error?: string; message?: string; details?: unknown }
    throw new SyncApiError(response.status, err.error || 'sql_sync_error', err.message || `HTTP ${response.status}`, err.details)
  }
  if (token) noteCloudActivity(token)
  return data as T
}

let cachedSupport: boolean | null = null

export async function supportsSqlSyncV1(forceRefresh = false): Promise<boolean> {
  if (!forceRefresh && cachedSupport !== null) return cachedSupport
  if (import.meta.env.VITE_QWERTY_SYNC_DISABLED === 'true' || REACT_APP_DEPLOY_ENV === 'pages') {
    cachedSupport = false
    return false
  }
  try {
    const health = await sqlRequest<{ ok?: boolean; capabilities?: string[] }>('/api/health', { timeoutMs: 10000 })
    cachedSupport = Boolean(health?.ok && Array.isArray(health.capabilities) && health.capabilities.includes('sql-sync-v1'))
  } catch {
    cachedSupport = false
  }
  return cachedSupport
}

export function getSqlSyncMeta(token: string): Promise<{ ok: true } & SqlSyncMeta> {
  return sqlRequest<{ ok: true } & SqlSyncMeta>('/api/sync/sql/meta', { token })
}

export function stageSqlSyncBatch(
  token: string,
  input: {
    requestId: string
    chunks?: SqlSyncChunkPayload[]
    reviewStates?: SqlSyncReviewStatePayload[]
  },
): Promise<{ ok: true; requestId: string; stagedChunks: number; stagedReviews: number }> {
  return sqlRequest('/api/sync/sql/stage', { method: 'POST', token, body: input })
}

export function commitSqlSync(
  token: string,
  input: {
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
  },
): Promise<SqlSyncCommitResponse> {
  return sqlRequest<SqlSyncCommitResponse>('/api/sync/sql/commit', { method: 'POST', token, body: input })
}

export async function pullAllSqlSyncDelta(
  token: string,
  sinceSeq: number,
): Promise<Omit<SqlSyncPullPage, 'hasMoreChunks' | 'nextChunkOffset' | 'hasMoreReviews' | 'nextReviewOffset'>> {
  let chunkOffset = 0
  let reviewOffset = 0
  const allChunks: SqlSyncChunkPayload[] = []
  const allReviews: SqlSyncReviewStatePayload[] = []
  let head: SqlSyncPullPage | null = null

  for (let page = 0; page < 200; page++) {
    const qs = new URLSearchParams({
      sinceSeq: String(sinceSeq),
      chunkOffset: String(chunkOffset),
      reviewOffset: String(reviewOffset),
      chunkLimit: '30',
      reviewLimit: '400',
    })
    const res = await sqlRequest<SqlSyncPullPage>(`/api/sync/sql/pull?${qs.toString()}`, { token })
    if (!head) {
      head = res
    } else if (res.revision !== head.revision) {
      throw new SyncApiError(409, 'stale_pull_revision', 'Cloud SQL revision changed while pulling pages; please retry')
    }
    if (!res.hasData) {
      return { ...res, chunks: [], reviewStates: [] }
    }
    allChunks.push(...res.chunks)
    allReviews.push(...res.reviewStates)
    if (!res.hasMoreChunks && !res.hasMoreReviews) {
      return {
        ok: true,
        hasData: true,
        revision: head.revision,
        seq: head.seq,
        logicalFingerprint: head.logicalFingerprint,
        navigation: head.navigation,
        settings: head.settings,
        learnRuntime: head.learnRuntime,
        databaseMeta: head.databaseMeta,
        wordRecordCount: head.wordRecordCount,
        updatedAt: head.updatedAt,
        chunks: allChunks,
        reviewStates: allReviews,
        storageBackend: 'postgres',
      }
    }
    if (res.hasMoreChunks) chunkOffset = res.nextChunkOffset
    else chunkOffset += res.chunks.length + 1_000_000
    if (res.hasMoreReviews) reviewOffset = res.nextReviewOffset
    else reviewOffset += res.reviewStates.length + 1_000_000
  }
  throw new SyncApiError(500, 'sql_pull_pagination_limit', 'SQL sync pull exceeded pagination safety limit')
}
