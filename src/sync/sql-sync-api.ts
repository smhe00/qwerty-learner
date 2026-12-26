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
  chunkCount?: number | null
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

export { supportsSqlSyncV1 } from './sql-sync-capability'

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

const PULL_PROBE_CHUNK_LIMIT = 4
const PULL_PROBE_REVIEW_LIMIT = 200
const PULL_MAX_CHUNK_LIMIT = 8
const PULL_MAX_REVIEW_LIMIT = 250
const PULL_TARGET_CHUNK_PAGE_BYTES = 280_000
const PULL_TARGET_REVIEW_PAGE_BYTES = 220_000
const PULL_CONCURRENCY = 4
const PULL_SKIP_OFFSET = 1_000_000_000
const PULL_MAX_WAVES = 500

function isRetryablePullError(error: unknown): boolean {
  if (error instanceof SyncApiError) {
    if (error.status === 401 || error.status === 403 || error.status === 404 || error.status === 409) {
      return false
    }
    return error.code === 'invalid_response' || error.status >= 500 || error.status === 429
  }
  if (error instanceof Error) {
    return error.name === 'AbortError' || error.name === 'TypeError'
  }
  return false
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function fetchSinglePullPage(
  token: string,
  params: { sinceSeq: number; chunkOffset: number; reviewOffset: number; chunkLimit: number; reviewLimit: number },
): Promise<SqlSyncPullPage> {
  const qs = new URLSearchParams({
    sinceSeq: String(params.sinceSeq),
    chunkOffset: String(params.chunkOffset),
    reviewOffset: String(params.reviewOffset),
    chunkLimit: String(params.chunkLimit),
    reviewLimit: String(params.reviewLimit),
  })
  return sqlRequest<SqlSyncPullPage>(`/api/sync/sql/pull?${qs.toString()}`, { token })
}

async function fetchChunkRangeWithRetry(
  token: string,
  sinceSeq: number,
  expectedRevision: number,
  chunkOffset: number,
  chunkLimit: number,
  attempt = 0,
): Promise<{ chunks: SqlSyncChunkPayload[]; hasMoreChunks: boolean; nextChunkOffset: number }> {
  try {
    const res = await fetchSinglePullPage(token, {
      sinceSeq,
      chunkOffset,
      reviewOffset: PULL_SKIP_OFFSET,
      chunkLimit,
      reviewLimit: 1,
    })
    if (res.revision !== expectedRevision) {
      throw new SyncApiError(409, 'stale_pull_revision', 'Cloud SQL revision changed while pulling pages; please retry')
    }
    return {
      chunks: res.chunks,
      hasMoreChunks: res.hasMoreChunks,
      nextChunkOffset: res.nextChunkOffset,
    }
  } catch (error) {
    if (!isRetryablePullError(error)) throw error
    // If a multi-chunk page hit a response size/stream timeout cliff, split the range in half
    // so dense chunks still transfer reliably in small bounded HTTP responses.
    if (chunkLimit > 1) {
      const leftLimit = Math.floor(chunkLimit / 2)
      const rightLimit = chunkLimit - leftLimit
      const left = await fetchChunkRangeWithRetry(token, sinceSeq, expectedRevision, chunkOffset, leftLimit, 0)
      if (!left.hasMoreChunks) return left
      const right = await fetchChunkRangeWithRetry(token, sinceSeq, expectedRevision, left.nextChunkOffset, rightLimit, 0)
      return {
        chunks: [...left.chunks, ...right.chunks],
        hasMoreChunks: right.hasMoreChunks,
        nextChunkOffset: right.nextChunkOffset,
      }
    }
    if (attempt < 2) {
      await sleepMs(300 * (attempt + 1))
      return fetchChunkRangeWithRetry(token, sinceSeq, expectedRevision, chunkOffset, chunkLimit, attempt + 1)
    }
    throw error
  }
}

async function fetchReviewRangeWithRetry(
  token: string,
  sinceSeq: number,
  expectedRevision: number,
  reviewOffset: number,
  reviewLimit: number,
  attempt = 0,
): Promise<{ reviewStates: SqlSyncReviewStatePayload[]; hasMoreReviews: boolean; nextReviewOffset: number }> {
  try {
    const res = await fetchSinglePullPage(token, {
      sinceSeq,
      chunkOffset: PULL_SKIP_OFFSET,
      reviewOffset,
      chunkLimit: 1,
      reviewLimit,
    })
    if (res.revision !== expectedRevision) {
      throw new SyncApiError(409, 'stale_pull_revision', 'Cloud SQL revision changed while pulling pages; please retry')
    }
    return {
      reviewStates: res.reviewStates,
      hasMoreReviews: res.hasMoreReviews,
      nextReviewOffset: res.nextReviewOffset,
    }
  } catch (error) {
    if (!isRetryablePullError(error)) throw error
    if (reviewLimit > 50) {
      const leftLimit = Math.floor(reviewLimit / 2)
      const rightLimit = reviewLimit - leftLimit
      const left = await fetchReviewRangeWithRetry(token, sinceSeq, expectedRevision, reviewOffset, leftLimit, 0)
      if (!left.hasMoreReviews) return left
      const right = await fetchReviewRangeWithRetry(token, sinceSeq, expectedRevision, left.nextReviewOffset, rightLimit, 0)
      return {
        reviewStates: [...left.reviewStates, ...right.reviewStates],
        hasMoreReviews: right.hasMoreReviews,
        nextReviewOffset: right.nextReviewOffset,
      }
    }
    if (attempt < 2) {
      await sleepMs(300 * (attempt + 1))
      return fetchReviewRangeWithRetry(token, sinceSeq, expectedRevision, reviewOffset, reviewLimit, attempt + 1)
    }
    throw error
  }
}

export async function pullAllSqlSyncDelta(
  token: string,
  sinceSeq: number,
): Promise<Omit<SqlSyncPullPage, 'hasMoreChunks' | 'nextChunkOffset' | 'hasMoreReviews' | 'nextReviewOffset'>> {
  // 1. Small initial probe page keeps TTFB/body well below EdgeOne response limits even for
  //    compacted 400-row chunks (~65-160 KB compressed each), while completing tiny/incremental
  //    syncs in a single round trip.
  let probeChunkLimit = PULL_PROBE_CHUNK_LIMIT
  let probeReviewLimit = PULL_PROBE_REVIEW_LIMIT
  let head: SqlSyncPullPage | null = null
  let lastProbeError: unknown = null
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      head = await fetchSinglePullPage(token, {
        sinceSeq,
        chunkOffset: 0,
        reviewOffset: 0,
        chunkLimit: probeChunkLimit,
        reviewLimit: probeReviewLimit,
      })
      break
    } catch (error) {
      lastProbeError = error
      if (!isRetryablePullError(error) || attempt === 3) throw error
      probeChunkLimit = Math.max(1, Math.floor(probeChunkLimit / 2))
      probeReviewLimit = Math.max(50, Math.floor(probeReviewLimit / 2))
      await sleepMs(250 * (attempt + 1))
    }
  }
  if (!head) throw lastProbeError ?? new SyncApiError(500, 'sql_sync_error', 'SQL sync initial pull probe failed')
  if (!head.hasData) {
    return { ...head, chunks: [], reviewStates: [] }
  }

  const headRevision = head.revision
  const allChunks: SqlSyncChunkPayload[] = [...head.chunks]
  const allReviews: SqlSyncReviewStatePayload[] = [...head.reviewStates]

  // 2. Drain remaining chunks in adaptive byte-bounded 4-way parallel waves (~280 KB/page).
  //    Re-estimate chunk byte size after each wave because alphabetically earlier tables
  //    (achievementEvents/chapterRecords) are tiny while wordRecords chunks are ~65-160 KB.
  if (head.hasMoreChunks) {
    let observedChunkCount = 0
    let observedChunkBytes = 0
    let maxChunkBytes = 0
    const observeChunks = (items: SqlSyncChunkPayload[]) => {
      for (const c of items) {
        const sz = c.payloadGz.length + 180
        observedChunkCount++
        observedChunkBytes += sz
        if (sz > maxChunkBytes) maxChunkBytes = sz
      }
    }
    observeChunks(head.chunks)

    let chunkOffset = head.nextChunkOffset
    let doneChunks = false
    for (let wave = 0; wave < PULL_MAX_WAVES && !doneChunks; wave++) {
      const avgChunkBytes = observedChunkCount > 0 ? observedChunkBytes / observedChunkCount : 24_000
      const estChunkBytes = Math.max(24_000, avgChunkBytes, maxChunkBytes * 0.75)
      const chunkPageSize = Math.max(1, Math.min(PULL_MAX_CHUNK_LIMIT, Math.floor(PULL_TARGET_CHUNK_PAGE_BYTES / estChunkBytes)))
      const slots = Array.from({ length: PULL_CONCURRENCY }, (_, i) => chunkOffset + i * chunkPageSize)
      const pages = await Promise.all(
        slots.map(off => fetchChunkRangeWithRetry(token, sinceSeq, headRevision, off, chunkPageSize)),
      )
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i]
        allChunks.push(...page.chunks)
        observeChunks(page.chunks)
        chunkOffset = page.nextChunkOffset
        if (!page.hasMoreChunks || page.chunks.length === 0) {
          doneChunks = true
          break
        }
        // If server capped fewer rows than chunkPageSize, resume next wave strictly from nextChunkOffset
        // so there can never be a gap or duplicate between slots.
        if (page.nextChunkOffset !== slots[i] + chunkPageSize) {
          break
        }
      }
    }
    if (!doneChunks) {
      throw new SyncApiError(500, 'sql_pull_pagination_limit', 'SQL sync chunk pull exceeded pagination safety limit')
    }
  }

  // 3. Drain remaining review states in adaptive 4-way parallel waves (~220 KB/page)
  if (head.hasMoreReviews) {
    let totalReviewBytes = 0
    for (const r of head.reviewStates) {
      totalReviewBytes += JSON.stringify(r.payload).length + 120
    }
    const avgReviewBytes = head.reviewStates.length > 0 ? totalReviewBytes / head.reviewStates.length : 400
    const reviewPageSize = Math.max(50, Math.min(PULL_MAX_REVIEW_LIMIT, Math.floor(PULL_TARGET_REVIEW_PAGE_BYTES / Math.max(200, avgReviewBytes))))

    let reviewOffset = head.nextReviewOffset
    let doneReviews = false
    for (let wave = 0; wave < PULL_MAX_WAVES && !doneReviews; wave++) {
      const slots = Array.from({ length: PULL_CONCURRENCY }, (_, i) => reviewOffset + i * reviewPageSize)
      const pages = await Promise.all(
        slots.map(off => fetchReviewRangeWithRetry(token, sinceSeq, headRevision, off, reviewPageSize)),
      )
      for (let i = 0; i < pages.length; i++) {
        const page = pages[i]
        allReviews.push(...page.reviewStates)
        reviewOffset = page.nextReviewOffset
        if (!page.hasMoreReviews || page.reviewStates.length === 0) {
          doneReviews = true
          break
        }
        if (page.nextReviewOffset !== slots[i] + reviewPageSize) {
          break
        }
      }
    }
    if (!doneReviews) {
      throw new SyncApiError(500, 'sql_pull_pagination_limit', 'SQL sync review pull exceeded pagination safety limit')
    }
  }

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
