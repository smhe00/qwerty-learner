import { createAdministratorOverview } from '../_shared/administrator-overview.js'
import { readVisitorCounts, recordVisitor } from '../_shared/visitor-counts.js'
import { createAccountDeletionReceipts } from '../_shared/account-deletion-receipts.js'
import { isStartupSyncRead, withCircleBlobClients } from '../_shared/blob-clients.js'
import { profileCircleRequest } from '../_shared/circle/profile.js'
import { createFeedbackService } from '../_shared/feedback.js'
/* eslint-env node */
import { createRequestDiagnostics } from '../_shared/request-diagnostics.js'
import { isIsolatedEtestPilotOrigin } from '../_shared/etest-pilot-origin.js'
import crypto from 'node:crypto'
import { loadAdministrator } from '../_shared/administrator.js'
import { createIdleAccounts } from '../_shared/idle-accounts.js'
import { getStore, wasHandoffRateLimited, withPostgresStore } from '../_shared/session-handoff-context.js'
import { createEdgeOnePgClient, isPostgresBackendActive } from '../_shared/storage/edgeone-pg-client.js'
import { createPostgresKvStore } from '../_shared/storage/edgeone-pg-kv.js'
import { createSqlSyncService } from '../_shared/sql-sync.js'
import { withHandoffGateway } from '../_shared/session-handoff-gateway.js'
import { bufferedHandoffAuthBody } from '../_shared/session-handoff-auth-body.js'
import { checkAuthRateLimit } from '../_shared/auth-rate-limit.js'
import { circleAccountHasActivity, createCircleOpenGateway } from '../_shared/circle/open-gateway.js'
import { AppError, createBackendService } from '../_shared/core.js'
import { runtimeEnvironment } from '../_shared/runtime-environment.js'
import { idleDeploymentOptions } from '../_shared/idle-deployment-policy.js'
import { isS2WriteEnabled } from '../_shared/s2-write-gate.js'
import { createEdgeOneBlobStorage } from '../_shared/storage/edgeone-blob.js'
import { commitV4Upload, receiveV4UploadPart } from '../_shared/v4-http-parts.js'
import { hasV4CommitHeaders, readV4CommitHeaders } from '../_shared/v4-commit-header.js'

const TRUSTED_FRONTEND_ORIGINS = [
  'https://qwerty-plus.edgeone.dev',
  'https://smhe00.github.io',
]

function numberEnv(value, fallback) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? number : fallback
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...headers,
    },
  })
}

function bearer(request) {
  const value = request.headers.get('authorization') || ''
  const match = /^Bearer\s+(.+)$/i.exec(value)

  if (!match) {
    throw new AppError(401, 'missing_token', 'Authorization Bearer token is required')
  }

  return match[1]
}

function corsHeaders(request, configuredOrigin) {
  const origin = request.headers.get('origin') || ''
  if (!origin) return {}

  if (configuredOrigin === '*') {
    return { 'Access-Control-Allow-Origin': '*' }
  }

  const requestOrigin = new URL(request.url).origin
  const allowed = new Set(TRUSTED_FRONTEND_ORIGINS)

  // Same-origin requests are always safe to expose. Keep this behavior for
  // local development and for an EdgeOne custom domain added in the future.
  allowed.add(requestOrigin)

  // CORS_ORIGIN can add explicit origins without removing the two production
  // frontend origins above. "same-origin" remains a supported legacy value.
  if (configuredOrigin && configuredOrigin !== 'same-origin') {
    for (const item of configuredOrigin.split(',')) {
      const value = item.trim()
      if (value) allowed.add(value)
    }
  }

  return allowed.has(origin)
    ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
    : {}
}

// EdgeOne Maker has repeatedly failed request.body.getReader().read()
// at 192 KiB even when 32 KiB succeeds. Use the standard Request.arrayBuffer()
// receive path, then validate the declared 512-KiB size (no Base64 conversion).
// The Content-Length bound is checked before receiving when available.
// This changes the body primitive, NOT the request timeout, part size,
// revision CAS, immutable SHA evidence, or binary Blob layout.
function receiveTrace(request) {
  const started = performance.now()
  const bodyUsedBefore = request.bodyUsed === true
  const abortedBefore = request.signal?.aborted === true
  const declared = request.headers.get('content-length')
  return error => {
    // Fixed categories only; no provider messages, URLs, keys or payloads.
    const names = ['Error', 'TypeError', 'RangeError', 'AbortError', 'TimeoutError']
    const codes = ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ABORT_ERR',
      'ERR_STREAM_PREMATURE_CLOSE', 'ERR_STREAM_DESTROYED', 'ERR_INVALID_STATE',
      'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']
    return {
      errorName: names.includes(error?.name) ? error.name : 'UnknownError',
      errorCode: [error?.code, error?.cause?.code].find(code => codes.includes(code)) ?? null,
      declaredBytes: declared === null ? null : Number(declared),
      elapsedMs: Math.round((performance.now() - started) * 10) / 10,
      bodyUsedBefore, bodyUsedAfter: request.bodyUsed === true,
      abortedBefore, abortedAfter: request.signal?.aborted === true,
    }
  }
}

async function readBinaryPart(request, maxBytes, failureCode) {
  const declaredLength = request.headers.get('content-length')
  if (declaredLength !== null && (!/^\d+$/.test(declaredLength) ||
      Number(declaredLength) > maxBytes)) {
    throw new AppError(413, 'request_too_large', 'V4 binary part exceeds limit')
  }
  const trace = receiveTrace(request)
  let arrayBuffer
  try {
    arrayBuffer = await request.arrayBuffer()
  } catch (error) {
    throw new AppError(503, failureCode, 'Unable to receive V4 content; no V4 write was attempted', {
      failureStage: 'request-body', receive: trace(error),
    })
  }
  if (!arrayBuffer.byteLength || arrayBuffer.byteLength > maxBytes) {
    throw new AppError(413, 'request_too_large', 'V4 binary part outside limit')
  }
  if (declaredLength !== null && Number(declaredLength) !== arrayBuffer.byteLength) {
    throw new AppError(400, 'invalid_v4_upload_part', 'Binary part declared length mismatch')
  }
  return Buffer.from(arrayBuffer)
}

// Legacy master V4 JSON PUT remains the migration fixture input.
// EdgeOne's request.text() intermittently fails even for small valid bodies.
// Receive bounded UTF-8 JSON through the same proven arrayBuffer primitive
// used by native binary parts. This does NOT encode gzip as Base64 on S2.
async function readLegacyV4Json(request, maxBytes, failureCode = 'snapshot_body_read_failed') {
  const length = request.headers.get('content-length')
  if (length !== null &&
      (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new AppError(413, 'request_too_large', 'Legacy V4 JSON body exceeds limit')
  }
  const trace = receiveTrace(request)
  let bytes
  try { bytes = await request.arrayBuffer() }
  catch (error) {
    throw new AppError(503, failureCode, 'Unable to receive V4 JSON; no V4 write was attempted', {
      failureStage: failureCode === 'v4_commit_body_read_failed' ? 'commit_body' : 'request-body',
      receive: trace(error),
    })
  }
  if (bytes.byteLength > maxBytes) {
    throw new AppError(413, 'request_too_large', 'Legacy V4 JSON body exceeds limit')
  }
  if (length !== null && Number(length) !== bytes.byteLength) {
    throw new AppError(400, 'invalid_json', 'Legacy V4 JSON length mismatch')
  }
  if (!bytes.byteLength) return {}
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new AppError(400, 'invalid_json', 'Request body must contain valid JSON')
  }
}

async function readJson(request, maxBytes, traceReceive = false) {
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    throw new AppError(413, 'request_too_large', 'HTTP request body is too large')
  }
  const trace = traceReceive ? receiveTrace(request) : null
  let bytes
  try {
    // Authentication classification already received the original body once.
    // Reuse only its private request-keyed promise, including any rejection.
    // Other routes retain the native arrayBuffer receiver. No clone/second read.
    bytes = await (bufferedHandoffAuthBody(request) ?? request.arrayBuffer())
  } catch (error) {
    // No caller can execute its business operation before this await returns.
    // Only this typed PRE-operation rejection can authorize one client retry.
    throw new AppError(503, 'request_body_unavailable', 'Unable to receive request content; please retry',
      { stage: 'request-body', safeToRetry: true,
        ...(trace ? { failureStage: 'request-body', receive: trace(error) } : {}) })
  }
  if (bytes.byteLength > maxBytes) {
    throw new AppError(413, 'request_too_large', 'HTTP request body is too large')
  }
  if (declared !== null && Number(declared) !== bytes.byteLength) {
    throw new AppError(400, 'invalid_json', 'Request body length does not match its declaration')
  }
  if (!bytes.byteLength) return {}
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    throw new AppError(400, 'invalid_json', 'Request body must contain valid JSON')
  }
}

function logApiError(request, path, error, diagnostics) {
  const fields = {
    event: 'cloud_api_error',
    requestId: diagnostics?.requestId,
    failureStage: diagnostics?.stageFor(error),
    method: request.method,
    path,
    status: error instanceof AppError ? error.statusCode : 500,
    code: error instanceof AppError ? error.code : 'internal_error',
    errorName: error instanceof Error ? error.name : 'UnknownError',
  }

  if (['v4_direct_body_read_failed', 'v4_upload_body_read_failed', 'request_body_unavailable',
    'snapshot_body_read_failed', 'v4_commit_body_read_failed'].includes(error?.code) &&
      error?.details?.receive) {
    fields.failureStage = error.details.failureStage
    fields.receive = error.details.receive
  }
  if (error?.code === 'deletion_receipt_unverified' && error?.details?.receipt) {
    fields.failureStage = 'deletion-receipt'
    fields.receipt = error.details.receipt
  }
  const line = JSON.stringify(fields)
  if (fields.status >= 500) console.error(line)
  else console.warn(line)
}

function makeStorage(env) {
  const store = getStore({
    name: env.BLOB_STORE_NAME || 'qwerty-data',
    consistency: 'strong',
  })

  return createEdgeOneBlobStorage(store)
}

function makeService(env, storage, idle, administrator, diagnostics, parallelAuthReads = false) {
  // Append-only authenticated receipts need no Maker environment variable.
  // They cannot overwrite V4. Single-active-session remains enforced here.
  return createBackendService({
    storage,
    sessionTtlSeconds: numberEnv(env.SESSION_TTL_SECONDS, 7 * 24 * 60 * 60),
    maxSyncBytes: numberEnv(env.MAX_SYNC_BYTES, 16 * 1024 * 1024),
    // Single-login is a product invariant. Expired/revoked sessions
    // never authorize cloud mutation, even on isolated etest.
    multiSessionEnabled: false,
    parallelAuthReads,
    eventPilotEnabled: true,
    activityGuard: identity => diagnostics.run('idle-activity', () => idle.touch(identity)),
    registrationGuard: hash => diagnostics.run('idle-reservation', () => idle.beforeRegister(hash)),
    credentials: administrator.credentials ? { ...administrator.credentials,
      authorize: identity => diagnostics.run('administrator-enrollment', () => administrator.credentials.authorize(identity)),
    } : undefined,
  })
}

// V4 GA: authenticated accounts can write by default. Emergency lockdown is
// optional and global. No account-ID allowlist is consulted. The service
// enforces immutable user ownership, payload validation and revision CAS.
async function requireS2WriteAccount(service, request, env) {
  const token = bearer(request)
  // Validate the live session before using captured bytes or staging a payload.
  // Also prevents a revoked/invalid token from reaching any write action.
  const session = await service.me(token)
  if (!session?.user?.userId || typeof session.user.userId !== 'string') {
    throw new AppError(401, 'invalid_session', 'A valid account session is required')
  }
  if (session.user.role === 'administrator') {
    throw new AppError(403, 'administrator_learning_forbidden', 'Administrator accounts do not participate in learning synchronization')
  }
  if (!isS2WriteEnabled(env.S2_SYNC_WRITES_DISABLED)) {
    throw new AppError(503, 's2_writes_temporarily_disabled',
      'Cloud V4 writes are temporarily unavailable')
  }
  // Return the verified identity to avoid a second EdgeOne Blob-backed
  // session lookup within the same authorized HTTP request.
  return { token, account: session }
}

async function enforceAuthRateLimit(context, storage, env, cors) {
  const clientIp =
    typeof context.clientIp === 'string' ? context.clientIp.trim() : ''

  if (!clientIp) {
    throw new AppError(
      503,
      'client_ip_unavailable',
      'Client IP is unavailable; authentication is temporarily unavailable',
    )
  }

  const result = await checkAuthRateLimit({
    storage,
    clientIp,
    requestLimit: numberEnv(env.AUTH_RATE_LIMIT_REQUESTS, 10),
    windowSeconds: numberEnv(env.AUTH_RATE_LIMIT_WINDOW_SECONDS, 60),
  })

  if (result.allowed) return null

  return json(
    {
      ok: false,
      error: 'auth_rate_limited',
      message: 'Too many authentication attempts; please retry later',
      details: {
        retryAfterSeconds: result.retryAfterSeconds,
      },
    },
    429,
    {
      ...cors,
      'Retry-After': String(result.retryAfterSeconds),
    },
  )
}

// These bounded JSON bodies have no classification reader of their own.
// Receive before handoff/admin/idle lookups; the router consumes the held result
// only where it previously parsed, preserving authorization and error priority.
// Login/register keep their existing shared handoff body and rate-limit path.
function receiveRoutedJson(request, path, env) {
  if (request.method === 'PUT' && ['/sync/v2', '/sync/v2/recovery'].includes(path)) {
    const limit = Math.ceil(numberEnv(env.MAX_SYNC_BYTES, 16 * 1024 * 1024) * 1.5) + 256 * 1024
    return path === '/sync/v2' ? readLegacyV4Json(request, limit) : readJson(request, limit, true)
  }
  if (request.method === 'DELETE' && path === '/auth/account') return readJson(request, 64 * 1024, true)
  if (request.method !== 'POST') return null
  if (['/sync/v2/commit', '/sync/v2/commit/recovery'].includes(path)) {
    return hasV4CommitHeaders(request) ? null : readLegacyV4Json(request, 16 * 1024, 'v4_commit_body_read_failed')
  }
  if (path === '/sync/v2/parts') {
    return request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json'
      ? readJson(request, 48 * 1024, true) : null
  }
  const limit = {
    '/auth/change-password': 64 * 1024,
    '/admin/idle': 4096,
    '/sync/events/v1': 110 * 1024,
    '/sync/events/v2': 110 * 1024,
    '/sync/events/v2/verify': 8 * 1024,
    '/sync/events/v2/verify-set': 8 * 1024,
    '/sync/events/v2/checkout': 8 * 1024,
    '/sync/v2/binary/migrate': 4 * 1024,
    '/sync/sql/stage': 480 * 1024,
    '/sync/sql/commit': 480 * 1024,
  }[path]
  return limit ? readJson(request, limit, true) : null
}

const PG_KEEPALIVE_CACHE_MS = 60 * 1000
let lastPgKeepalive = null

async function probePostgresKeepalive(pgClient, cacheKey) {
  const now = Date.now()
  if (
    cacheKey &&
    lastPgKeepalive &&
    lastPgKeepalive.cacheKey === cacheKey &&
    now - lastPgKeepalive.at < PG_KEEPALIVE_CACHE_MS
  ) {
    return {
      ok: true,
      database: 'postgres',
      keepalive: true,
      cached: true,
      latencyMs: lastPgKeepalive.latencyMs,
      checkedAt: new Date(lastPgKeepalive.at).toISOString(),
    }
  }
  const started = performance.now()
  try {
    // Minimal read-only primary-key probe against t_pg; zero writes and zero user data returned.
    await pgClient.select('qwerty_kv', { select: 'key', limit: 1 }, { retryable: true })
    const latencyMs = Math.max(0, Math.round(performance.now() - started))
    if (cacheKey) {
      lastPgKeepalive = { cacheKey, at: Date.now(), latencyMs }
    }
    return {
      ok: true,
      database: 'postgres',
      keepalive: true,
      cached: false,
      latencyMs,
      checkedAt: new Date().toISOString(),
    }
  } catch {
    return {
      ok: false,
      database: 'postgres',
      keepalive: false,
      error: 'database_unavailable',
      checkedAt: new Date().toISOString(),
    }
  }
}

export async function onRequest(context) {
  const { request } = context
  const env = runtimeEnvironment(context.env)
  const pgClient =
    context.pgClient ||
    (isPostgresBackendActive(env)
      ? createEdgeOnePgClient({ url: env.MY_PG_URL, secretKey: env.MY_PG_SECRET_KEY })
      : null)
  const pgStore = pgClient ? createPostgresKvStore(pgClient) : null
  const sqlSync = pgClient ? createSqlSyncService(pgClient) : null
  const pgKeepaliveCacheKey = !context.pgClient && env.MY_PG_URL ? String(env.MY_PG_URL).trim() : null
  const path = new URL(request.url).pathname.replace(/^\/api(?=\/|$)/, '')
  return withPostgresStore(pgStore, async () => {
    // Lightweight PostgreSQL keepalive for EdgeOne Cron (prevents free-tier 7-day pause)
    // plus opportunistic pruning of abandoned >24h staging rows.
    if (path === '/cron/keepalive' && ['GET', 'POST'].includes(request.method)) {
      const cors = corsHeaders(request, env.CORS_ORIGIN || 'same-origin')
      if (!pgClient) {
        return json({ ok: true, database: 'none', keepalive: false, checkedAt: new Date().toISOString() }, 200, cors)
      }
      const probe = await probePostgresKeepalive(pgClient, pgKeepaliveCacheKey)
      let stageCleanup = 'skipped'
      if (probe.ok && !probe.cached && typeof pgClient.del === 'function') {
        const cutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()
        try {
          await Promise.all([
            pgClient.del('qwerty_sync_stage_chunks', { created_at: `lt.${cutoffIso}` }),
            pgClient.del('qwerty_sync_stage_reviews', { created_at: `lt.${cutoffIso}` }),
          ])
          stageCleanup = 'ok'
        } catch {
          stageCleanup = 'error'
        }
      }
      return json({ ...probe, stageCleanup }, probe.ok ? 200 : 503, cors)
    }
    // Public aggregate-only analytics never enters authentication, learning,
    // handoff or idle-maintenance scopes. Its response is always best-effort 204.
    if (path === '/visits') {
      return recordVisitor(request, () => getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }))
    }
    // Maker may release the original body across asynchronous Blob lookups.
    // Receive Circle writes immediately, exactly once, before handoff classification.
    // Authentication/rate checks still precede every Circle business operation.
    const circleBody = (path === '/circle/v2' || path.startsWith('/circle/v2/')) &&
      ['POST', 'DELETE'].includes(request.method) ? readJson(request, 8192) : null
    const feedbackBody = (path === '/feedback' || path.startsWith('/feedback/')) &&
      request.method === 'POST' ? readJson(request, 16384) : null
    // Buffer once before asynchronous guards; all authorization remains before
    // business writes. Circle and exact startup verification routes reuse SDK transport.
    const receivedBody = circleBody ?? feedbackBody ?? receiveRoutedJson(request, path, env)
    // Begin native receive before ANY asynchronous handoff/account/idle lookup.
    // This only captures bytes: auth, quotas, digests and revision checks still
    // run before staging/commit. Never clone, read twice or replay a failed body.
    const nativeV4Body = request.method === 'POST' &&
      ['/sync/v2/parts', '/sync/v2/binary/direct'].includes(path) &&
      request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/octet-stream'
      ? readBinaryPart(request, 512 * 1024, path.endsWith('/direct')
        ? 'v4_direct_body_read_failed' : 'v4_upload_body_read_failed') : null
    if (nativeV4Body) void nativeV4Body.catch(() => {})
    if (receivedBody) void receivedBody.catch(() => {})
    return withCircleBlobClients(request, () => profileCircleRequest(context, () => withHandoffGateway(context, next => onUncoordinatedRequest(next, receivedBody, nativeV4Body, sqlSync, pgClient, pgKeepaliveCacheKey))))
  })
}

async function onUncoordinatedRequest(context, receivedBody = null, nativeV4Body = null, sqlSync = null, pgClient = null, pgKeepaliveCacheKey = null) {
  const { request } = context
  const env = runtimeEnvironment(context.env)
  const diagnostics = createRequestDiagnostics(context)
  const readBody = maxBytes => diagnostics.run('request-body', () => receivedBody ?? readJson(request, maxBytes))
  const url = new URL(request.url)
  const path = url.pathname.replace(/^\/api(?=\/|$)/, '') || '/'
  const cors = corsHeaders(request, env.CORS_ORIGIN || 'same-origin')

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization,Content-Type,X-Feedback-Key,X-Qwerty-Payload-Sha256,X-Qwerty-Part-Sha256,X-Qwerty-Part-Index,X-Qwerty-Part-Count,X-Qwerty-Base-Revision,X-Qwerty-Logical-Fingerprint,X-Qwerty-Device-Id',
        'Access-Control-Max-Age': '86400',
      },
    })
  }

  let accountDeletionStage = 'identity'
  try {
    if (request.method === 'GET' && (path === '/' || path === '/health')) {
      const checkDb = url.searchParams.get('db') === '1'
      const databaseProbe = checkDb
        ? (pgClient
          ? await probePostgresKeepalive(pgClient, pgKeepaliveCacheKey)
          : { ok: true, database: 'none', keepalive: false, checkedAt: new Date().toISOString() })
        : undefined
      return json(
        {
          ok: databaseProbe ? databaseProbe.ok : true,
          service: 'qwerty-sync-gateway',
          apiVersion: 1,
          // Millisecond-resolution, uncached origin execution time. This is
          // an estimate for clock-skew preflight, not a signed event timestamp.
          serverTimeMs: Date.now(),
          authMode: 'single-active-session',
          // Authenticated immutable receipts are available without project env.
          // This does NOT enable concurrent login or full V4 auto-adoption.
          eventPilotMode: 'immutable-events-only',
          runtime: process.version,
          capabilities: [
            'snapshot-retention-v1',
            'bounded-session-history-v1',
            'bounded-auth-history-v1',
            'trusted-frontend-cors-v2',
            'same-origin-cors-v1',
            'application-auth-rate-limit-v1',
            'application-auth-rate-limit-v2',
            'hybrid-auth-rate-limit-v3',
            'blob-transient-retry-v1',
            'plain-gzip-sync-v2',
            'learning-state-backup-v3',
            'backup-v4-authenticated-write-ga',
            'circle-api-v2-authenticated',
            'edgeone-same-origin-e2e-v1',
            'v4-blob-stage-trace-20261014',
            'v4-http-multipart-v1',
            'v4-http-stage-trace-v1',
            'v4-http-binary-192k-v1',
            'v4-end-to-end-binary-v1',
            'v4-binary-direct-512k-v1',
            'backup-v3-explicit-migration-only',
            'account-delete-v1',
            'account-delete-receipt-v1',
            'idle-runtime-policy-v1',
            'idle-auto-policy-v1',
            'duplicate-register-protection-v1',
            // Distinguishes a new backend runtime from a new static build.
            'etest-single-session-relay-v1',
            'single-session-event-no-env-v1',
            ...(sqlSync ? ['sql-sync-v1', 'sql-keepalive-v1'] : []),
          ],
          ...(sqlSync ? { storageBackend: 'postgres' } : {}),
          ...(databaseProbe ? { databaseProbe } : {}),
          // Host is already apparent from the request URL; this probe
          // never exposes credentials, account IDs, store names, or env.
          pilotRequestHost: new URL(request.url).hostname,
          pilotOriginMatched: isIsolatedEtestPilotOrigin(request.url),
        },
        databaseProbe && !databaseProbe.ok ? 503 : 200,
        cors,
      )
    }

    const storage = diagnostics.storage(makeStorage(env))
    const administrator = await diagnostics.run('administrator-binding', () => loadAdministrator({
      store: getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }), env,
    }))
    // Transport reuse never caches Blob values; every authentication call still
    // performs fresh strong reads. Positive activity evidence lives only here.
    const fastRead = path === '/circle/v2' || path.startsWith('/circle/v2/') || isStartupSyncRead(request)
    const idle = createIdleAccounts({
      store: getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }),
      adminUserId: administrator.userId, ...idleDeploymentOptions(env),
      requestScopedActivity: fastRead,
      onDeleteAccount: sqlSync ? userId => sqlSync.eraseAccount(userId) : null,
    })
    const service = makeService(env, storage, idle, administrator, diagnostics, fastRead)
    if (path === '/feedback' || path.startsWith('/feedback/')) {
      const result = await createFeedbackService({
        store: getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }),
        backend: service, administrator, rateStorage: storage,
      }).handle({ request, clientIp: context.clientIp, readBody })
      return json({ ok: true, ...result }, 200, cors)
    }
    if (path === '/maintenance/idle' && request.method === 'POST') {
      // Any live account may signal maintenance, but never chooses an account,
      // cursor or deletion policy. This request is separate from login/sync.
      await service.me(bearer(request))
      try { return json({ ok: true, ...await idle.runDaily() }, 200, cors) }
      catch { return json({ ok: true, status: 'unavailable' }, 200, cors) }
    }
    if (path === '/account-policy' && request.method === 'GET') {
      return json({ ok: true, enabled: idle.configured,
        executionEnabled: idle.executionEnabled,
        idleDays: 180 }, 200, cors)
    }
    if (path === '/admin/access' && request.method === 'GET') {
      const { user } = await service.me(bearer(request))
      return json({ ok: true, administrator: administrator.isAdministrator({ ...user,
        normalizedUsername: user.username.toLowerCase(), status: 'active',
      }), policyEnabled: idle.configured }, 200, cors)
    }
    if (path === '/admin/logout' && request.method === 'POST') {
      return json({ ok: true, ...(await service.revokeSession(bearer(request), { administratorOnly: true })) }, 200, cors)
    }
    if (path === '/admin/overview' && request.method === 'GET') {
      const { user } = await service.me(bearer(request))
      const result = await createAdministratorOverview({
        store: getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }),
        administrator,
        sqlSync,
      }).read(user, url.searchParams.get('cursor') || '')
      // A revoked administrator cannot receive a completed sensitive scan.
      await service.me(bearer(request))
      return json({ ok: true, ...result }, 200, cors)
    }
    if (path === '/admin/visits' && request.method === 'GET') {
      const { user } = await service.me(bearer(request))
      await idle.requireAdmin({ ...user, normalizedUsername: user.username.toLowerCase(), status: 'active' })
      const result = await readVisitorCounts(getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }))
      await service.me(bearer(request))
      return json({ ok: true, ...result }, 200, cors)
    }
    if (path === '/admin/storage' && request.method === 'GET') {
      const { user } = await service.me(bearer(request))
      await idle.requireAdmin({ ...user, normalizedUsername: user.username.toLowerCase(), status: 'active' })
      const baseUsage = await idle.usage()
      if (sqlSync && typeof sqlSync.storageSummary === 'function') {
        const sqlSummary = await sqlSync.storageSummary()
        return json({
          ok: true,
          ...baseUsage,
          kvObjects: baseUsage.objects,
          objects: baseUsage.objects + Number(sqlSummary.sqlChunks || 0) + Number(sqlSummary.sqlReviewStates || 0),
          ...sqlSummary,
        }, 200, cors)
      }
      return json({ ok: true, ...baseUsage }, 200, cors)
    }
    if (path === '/admin/idle' && ['GET', 'POST'].includes(request.method)) {
      const { user } = await service.me(bearer(request))
      await idle.requireAdmin({ ...user, normalizedUsername: user.username.toLowerCase(), status: 'active' })
      const body = request.method === 'POST' ? await readBody(4096) : {}
      const result = await idle.run({ dryRun: request.method === 'GET' || body.dryRun !== false,
        cursor: request.method === 'GET' ? url.searchParams.get('cursor') || '' : body.cursor || '',
        limit: 5 })
      return json({ ok: true, ...result }, 200, cors)
    }
    const bodyLimit =
      Math.ceil(numberEnv(env.MAX_SYNC_BYTES, 16 * 1024 * 1024) * 1.5) + 256 * 1024

    // Circle uses authenticated V4 sessions and a social/ Blob key namespace.
    if (path === '/circle/v2' || path.startsWith('/circle/v2/')) {
      const result = await createCircleOpenGateway({
        backend: service, getStore, rateStorage: storage,
      }).handle({ ...context, readBody })
      for (const [key, value] of Object.entries(cors)) result.headers.set(key, value)
      return result
    }

    if (
      request.method === 'POST' &&
      (path === '/auth/register' || path === '/auth/login') &&
      !wasHandoffRateLimited(context)
    ) {
      const limited = await diagnostics.run('auth-rate-limit', () => enforceAuthRateLimit(context, storage, env, cors))
      if (limited) return limited
    }

    if (request.method === 'POST' && path === '/auth/register') {
      const body = await readBody(64 * 1024)
      return json(
        {
          ok: true,
          ...(await diagnostics.run('account-register', () => service.register(body.username, body.password, body.deviceId))),
        },
        201,
        cors,
      )
    }

    if (request.method === 'POST' && path === '/auth/login') {
      const body = await readBody(64 * 1024)
      return json(
        {
          ok: true,
          ...(await diagnostics.run('account-login', () => service.login(body.username, body.password, body.deviceId))),
        },
        200,
        cors,
      )
    }

    if (request.method === 'GET' && path === '/auth/me') {
      return json({ ok: true, ...(await service.me(bearer(request))) }, 200, cors)
    }

    if (request.method === 'POST' && path === '/auth/logout') {
      return json({ ok: true, ...(await service.revokeSession(bearer(request))) }, 200, cors)
    }

    if (request.method === 'GET' && path === '/auth/account/deletion-status') {
      const receipts = createAccountDeletionReceipts({ store: getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }) })
      // Exact original bearer + operation capability remains useful after erasure.
      // Never authenticate a new session, resume deletion or expose account lookup.
      return json({ ok: true, ...await receipts.status(bearer(request), url.searchParams.get('operationId')) }, 200, cors)
    }

    if (request.method === 'DELETE' && path === '/auth/account') {
      // Receive the small body before account-specific storage lookups. The service
      // still authenticates/password-checks before any business operation.
      accountDeletionStage = 'request-body'
      const body = await readBody(64 * 1024)
      const receipts = body.operationId === undefined ? null : createAccountDeletionReceipts({
        store: getStore({ name: env.BLOB_STORE_NAME || 'qwerty-data', consistency: 'strong' }),
      })
      let receipt
      accountDeletionStage = 'identity'
      const result = await service.deleteAccount(bearer(request), body.currentPassword, {
        beforeDelete: async identity => {
          // Social references must be independently scrubbed. No timing/profile
          // option or deletion receipt may bypass this guard.
          accountDeletionStage = 'circle-activity'
          if (await circleAccountHasActivity({ getStore, env, userId: identity.userId }))
            throw new AppError(409, 'circle_deletion_requires_cleanup',
              'Circle data cleanup must complete before account deletion')
          if (receipts) {
            accountDeletionStage = 'receipt-started'
            receipt = await receipts.begin(bearer(request), body.operationId, identity)
          }
          accountDeletionStage = 'content-delete'
          if (sqlSync) {
            await sqlSync.eraseAccount(identity.userId)
          }
        },
      })
      if (receipts) {
        accountDeletionStage = 'receipt-completed'
        await receipts.complete(receipt, result.deleted)
      }
      return json({ ok: true, ...result, ...(receipts ? { operationId: body.operationId } : {}) }, 200, cors)
    }

    if (request.method === 'POST' && path === '/auth/change-password') {
      const body = await readBody(64 * 1024)
      return json(
        {
          ok: true,
          ...(await service.changePassword(
            bearer(request),
            body.currentPassword,
            body.newPassword,
            body.deviceId,
          )),
        },
        200,
        cors,
      )
    }


    // Record-level PostgreSQL incremental sync routes (active only when MY_PG is bound on etest).
    if (path.startsWith('/sync/sql/')) {
      if (!sqlSync) {
        throw new AppError(404, 'sql_sync_unavailable', 'PostgreSQL incremental sync is not enabled on this deployment')
      }
      if (request.method === 'GET' && path === '/sync/sql/meta') {
        const session = await service.me(bearer(request))
        return json({ ok: true, ...(await sqlSync.meta(session.user.userId)) }, 200, cors)
      }
      if (request.method === 'POST' && path === '/sync/sql/stage') {
        const { account } = await requireS2WriteAccount(service, request, env)
        const body = await readBody(480 * 1024)
        return json({ ok: true, ...(await sqlSync.stage(account.user.userId, body)) }, 200, cors)
      }
      if (request.method === 'POST' && path === '/sync/sql/commit') {
        const { account } = await requireS2WriteAccount(service, request, env)
        const body = await readBody(480 * 1024)
        return json({ ok: true, ...(await sqlSync.commit(account.user.userId, body)) }, 200, cors)
      }
      if (request.method === 'GET' && path === '/sync/sql/pull') {
        const session = await service.me(bearer(request))
        const intParam = (name, fallback) => {
          const raw = url.searchParams.get(name)
          if (raw === null || raw === '') return fallback
          if (!/^\d+$/.test(raw)) throw new AppError(400, 'invalid_sql_sync_query', `Invalid ${name}`)
          return Number(raw)
        }
        const data = await sqlSync.pull(session.user.userId, {
          sinceSeq: intParam('sinceSeq', 0),
          chunkOffset: intParam('chunkOffset', 0),
          reviewOffset: intParam('reviewOffset', 0),
          chunkLimit: intParam('chunkLimit', 30),
          reviewLimit: intParam('reviewLimit', 400),
        })
        return json({ ok: true, ...data }, 200, cors)
      }
    }

    // M3.2: chained per-device history. Does not authorize V4 restore/sync.
    if (request.method === 'POST' && path === '/sync/events/v2') {
      const body = await readBody(110 * 1024)
      return json({ ok: true,
        ...(await service.publishChainedLearningBatch(bearer(request), body)) },
        201, cors)
    }
    if (request.method === 'GET' && path === '/sync/events/v2') {
      const selector = {
        deviceId: url.searchParams.get('deviceId'),
        batchId: url.searchParams.get('batchId'),
        sha256: url.searchParams.get('sha256'),
        sequence: Number(url.searchParams.get('sequence')),
      }
      return json({ ok: true,
        ...(await service.readChainedLearningBatch(bearer(request), selector)) },
        200, cors)
    }
    if (request.method === 'GET' && path === '/sync/events/v2/observed') {
      return json({ ok: true,
        ...(await service.observeChainedLearningReceipts(bearer(request))) }, 200, cors)
    }
    if (request.method === 'POST' && path === '/sync/events/v2/verify') {
      const body = await readBody(8 * 1024)
      return json({ ok: true,
        ...(await service.verifyChainedLearningHistory(bearer(request), body)) },
        200, cors)
    }

    // M2.10 device-bound checkout declarations; always bearer-authenticated.
    // Both endpoints require a live account session. No automatic merge.
    if (request.method === 'POST' && path === '/sync/events/v2/checkout') {
      const body = await readBody(8 * 1024)
      return json({ ok: true,
        ...(await service.issueChainedCheckout(bearer(request), body)) },
      201, cors)
    }
    if (request.method === 'GET' && path === '/sync/events/v2/checkout') {
      const selector = {
        deviceId: url.searchParams.get('deviceId'),
        checkoutId: url.searchParams.get('checkoutId'),
        sha256: url.searchParams.get('sha256'),
      }
      return json({ ok: true,
        ...(await service.readChainedCheckout(bearer(request), selector) || {
          verifiedExactReceipt: false,
          convergenceComplete: false,
        }) }, 200, cors)
    }

    // M3.5: cross-device witnessed prefixes only. Never claims discovery
    // completeness and never authorizes a V4 merge or publication.
    if (request.method === 'POST' && path === '/sync/events/v2/verify-set') {
      const body = await readBody(8 * 1024)
      return json({ ok: true,
        ...(await service.verifyWitnessedChainSet(bearer(request), body)) },
        200, cors)
    }

    // Independent immutable event pilot: separate from old V4 revision writer.
    // There is deliberately no "list complete" or auto-restore endpoint yet.
    if (request.method === 'POST' && path === '/sync/events/v1') {
      const body = await readBody(110 * 1024)
      return json({ ok: true,
        ...(await service.publishLearningBatch(bearer(request), body)) }, 201, cors)
    }
    if (request.method === 'GET' && path === '/sync/events/v1/observed') {
      return json({ ok: true,
        ...(await service.observeLearningBatchReceipts(bearer(request))) }, 200, cors)
    }
    if (request.method === 'GET' && path === '/sync/events/v1') {
      return json({ ok: true,
        ...(await service.readLearningBatch(bearer(request), {
          deviceId: url.searchParams.get('deviceId'),
          batchId: url.searchParams.get('batchId'),
          sha256: url.searchParams.get('sha256'),
        })) }, 200, cors)
    }

    // Single-request fast path for a SINGLE <=512-KiB native gzip chunk.
    // No separate staging/commit HTTP round trip; the ordinary V4 service
    // still performs six-table, identity, fingerprint and revision-CAS
    // validation, writing native 512-KiB Blob revision objects.
    // An ambiguous response MUST NOT trigger an automatic commit retry.
    if (request.method === 'POST' && path === '/sync/v2/binary/direct') {
      const { token } = await requireS2WriteAccount(service, request, env)
      const contentType = request.headers.get('content-type')?.split(';')[0]
        .trim().toLowerCase()
      if (contentType !== 'application/octet-stream') {
        throw new AppError(415, 'unsupported_v4_part_encoding',
          'Direct V4 upload must be native binary')
      }
      const revision = request.headers.get('x-qwerty-base-revision') || ''
      const fingerprint = request.headers.get('x-qwerty-logical-fingerprint') || ''
      const declaredSha = request.headers.get('x-qwerty-payload-sha256') || ''
      const deviceId = request.headers.get('x-qwerty-device-id') || undefined
      if (!/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision)) ||
          !/^[a-f0-9]{64}$/.test(fingerprint) ||
          !/^[a-f0-9]{64}$/.test(declaredSha) ||
          (deviceId && deviceId.length > 128)) {
        throw new AppError(400, 'invalid_v4_direct_metadata',
          'Direct V4 write has invalid bounded metadata')
      }
      let payloadBytes
      try {
        payloadBytes = await nativeV4Body
      } catch (error) {
        if (error instanceof AppError) throw error
        // No write has started at this point. By contrast, failures after
        // service.putSyncV4Binary remain potentially committed and fail closed.
        throw new AppError(503, 'v4_direct_body_read_failed',
          'Direct V4 request was not received; no commit was attempted')
      }
      if (crypto.createHash('sha256').update(payloadBytes).digest('hex') !== declaredSha) {
        throw new AppError(400, 'v4_direct_payload_sha_mismatch',
          'Direct V4 gzip bytes do not match declared SHA')
      }
      return json({ ok: true, ...(await service.putSyncV4Binary(token, {
        baseRevision: Number(revision),
        logicalFingerprint: fingerprint, payloadBytes,
        ...(deviceId ? { deviceId } : {}),
        clientFormatVersion: 'qwerty-backup-v4',
      })) }, 200, cors)
    }

    // Bounded HTTP parts avoid the EdgeOne request.text() large-body limit.
    // A part never advances the published V4 revision.
    if (request.method === 'POST' && path === '/sync/v2/parts') {
      const { account } = await requireS2WriteAccount(service, request, env)
      let body
      const contentType = request.headers.get('content-type')?.split(';')[0]
        .trim().toLowerCase()
      try {
        if (contentType === 'application/octet-stream') {
          const indexHeader = request.headers.get('x-qwerty-part-index')
          const countHeader = request.headers.get('x-qwerty-part-count')
          const declaredChunk = request.headers.get('x-qwerty-chunk-bytes')
          const wirePartBytes = 512 * 1024
          if (declaredChunk !== String(wirePartBytes)) {
            throw new AppError(400, 'invalid_v4_upload_part',
              'Binary V4 requires 512-KiB HTTP parts')
          }
          // Reject malformed metadata without trusting parseInt's prefix parsing.
          if (!/^\d+$/.test(indexHeader || '') || !/^\d+$/.test(countHeader || '')) {
            throw new AppError(400, 'invalid_v4_upload_part', 'Invalid binary part selector')
          }
          body = {
            payloadSha256: request.headers.get('x-qwerty-payload-sha256'),
            partSha256: request.headers.get('x-qwerty-part-sha256'),
            index: Number(indexHeader), count: Number(countHeader),
            wirePartBytes, data: await nativeV4Body,
          }
          // 192 parts was the old 32-KiB transport limit, not permission to
          // stage ~36 MiB when this account's max compressed gzip is 4 MiB.
          const maxBytes = numberEnv(env.MAX_SYNC_BYTES, 16 * 1024 * 1024)
          if (body.count > Math.ceil(maxBytes / body.wirePartBytes) ||
              (body.index === body.count - 1 &&
                (body.count - 1) * body.wirePartBytes + body.data.length > maxBytes)) {
            throw new AppError(413, 'request_too_large',
              'V4 binary upload exceeds compressed account quota')
          }
        } else if (contentType === 'application/json') {
          // Compatibility for open tabs using legacy 32-KiB Base64 JSON parts.
          body = await readBody(48 * 1024)
        } else {
          throw new AppError(415, 'unsupported_v4_part_encoding',
            'V4 parts must use octet-stream or legacy JSON')
        }
      } catch (error) {
        if (error instanceof AppError) throw error
        throw new AppError(503, 'v4_upload_body_read_failed',
          'Unable to receive bounded V4 part; retry the identical part')
      }
      return json({ ok: true,
        ...(await receiveV4UploadPart(storage, account.user.userId, body)) },
        200, cors)
    }
    if (request.method === 'POST' &&
        (path === '/sync/v2/commit' || path === '/sync/v2/commit/recovery')) {
      let validated
      try {
        validated = await requireS2WriteAccount(service, request, env)
      } catch (error) {
        if (error instanceof AppError) throw error
        throw new AppError(503, 'v4_commit_auth_preflight_unavailable',
          'Unable to validate account session for V4 commit',
          { failureStage: 'auth_preflight' })
      }
      const { token, account } = validated
      const recovery = path === '/sync/v2/commit/recovery'
      if (recovery && hasV4CommitHeaders(request)) {
        throw new AppError(400, 'invalid_v4_commit_headers',
          'Recovery requires an explicit JSON request and pinned evidence')
      }
      // Bodyless native multipart commit avoids EdgeOne Maker's intermittent
      // request.arrayBuffer failures on even tiny JSON payloads.
      // Existing JSON commits remain accepted for already-open clients.
      let body
      if (!recovery && hasV4CommitHeaders(request)) {
        body = readV4CommitHeaders(request)
      } else {
        try {
          body = await (receivedBody ?? readLegacyV4Json(request, 16 * 1024, 'v4_commit_body_read_failed'))
        } catch (error) {
          if (error instanceof AppError) throw error
          throw new AppError(503, 'v4_commit_body_read_failed',
            'Unable to read legacy V4 commit body; confirm cloud revision before retry',
            { failureStage: 'commit_body' })
        }
      }
      const maxBytes = numberEnv(env.MAX_SYNC_BYTES, 16 * 1024 * 1024)
      return json({ ok: true,
        ...(await commitV4Upload(storage, service, token, account.user.userId,
          body, maxBytes, recovery)) }, 200, cors)
    }

    if (request.method === 'PUT' && path === '/sync/v2/recovery') {
      const { token } = await requireS2WriteAccount(service, request, env)
      const body = await readBody(bodyLimit)
      return json({ ok: true, ...(await service.putSyncV4Recovery(token, body)) }, 200, cors)
    }

    if (request.method === 'PUT' && path === '/sync/v2') {
      const { token } = await requireS2WriteAccount(service, request, env)
      let body
      try {
        body = await (receivedBody ?? readLegacyV4Json(request, bodyLimit))
      } catch (error) {
        if (error instanceof AppError) throw error
        throw new AppError(503, 'snapshot_body_read_failed',
          'Unable to receive V4 request; check remote metadata before retry')
      }
      return json({ ok: true, ...(await service.putSyncV4(token, body)) }, 200, cors)
    }

    // Authenticated pinned binary download; every part comes directly from
    // the immutable native Blob object and is SHA checked before response.
    if (request.method === 'GET' && path === '/sync/v2/binary/manifest') {
      return json({ ok: true,
        ...(await service.getSyncV4BinaryManifest(bearer(request))) }, 200, cors)
    }
    if (request.method === 'GET' && path === '/sync/v2/binary/part') {
      const revisionParam = url.searchParams.get('revision') || ''
      const indexParam = url.searchParams.get('index') || ''
      if (!/^\d+$/.test(revisionParam) || !/^\d+$/.test(indexParam)) {
        throw new AppError(400, 'invalid_binary_part_selector',
          'Binary revision and part index must be decimal integers')
      }
      const bytes = await service.getSyncV4BinaryPart(bearer(request),
        Number(revisionParam), url.searchParams.get('sha') || '', Number(indexParam))
      return new Response(bytes, { status: 200, headers: {
        ...cors, 'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.length), 'Cache-Control': 'no-store',
      } })
    }
    if (request.method === 'POST' && path === '/sync/v2/binary/migrate') {
      const { token } = await requireS2WriteAccount(service, request, env)
      const expected = await readBody(4 * 1024)
      return json({ ok: true,
        ...(await service.migrateSyncV4Binary(token, expected)) }, 200, cors)
    }

    if (request.method === 'GET' && path === '/sync/v2/meta') {
      return json({ ok: true, ...(await service.syncMeta(bearer(request))) }, 200, cors)
    }

    if (request.method === 'GET' && path === '/sync/v2') {
      return json({ ok: true, ...(await service.getSync(bearer(request))) }, 200, cors)
    }

    if (request.method === 'GET' && path === '/sync/meta') {
      return json({ ok: true, ...(await service.syncMeta(bearer(request))) }, 200, cors)
    }

    if (request.method === 'GET' && path === '/sync') {
      return json({ ok: true, ...(await service.getSync(bearer(request))) }, 200, cors)
    }

    if (request.method === 'PUT' && path === '/sync') {
      throw new AppError(410, 'legacy_sync_retired',
        'Legacy cloud writes are retired; only V4 sync is supported')
    }

    throw new AppError(404, 'not_found', 'Not found')
  } catch (error) {
    logApiError(request, path, error, diagnostics)

    if (request.method === 'DELETE' && path === '/auth/account' &&
        !(error instanceof AppError)) {
      // Fixed stage only: provider errors may contain private Blob paths.
      // An unavailable check MUST keep deletion failed and retryable.
      return json({ ok: false, error: 'account_delete_unavailable',
        message: 'Account deletion could not be verified',
        details: { stage: error?.name === 'AccountDeletionStageError' &&
          ['owner-check', 'content-delete', 'session-delete', 'auth-delete', 'identity-delete'].includes(error.stage)
          ? error.stage : accountDeletionStage },
        failureStage: diagnostics.stageFor(error), requestId: diagnostics.requestId }, 500, cors)
    }

    if (error instanceof AppError) {
      return json(
        {
          ok: false,
          error: error.code,
          message: error.message,
          details: error.details || undefined,
          requestId: diagnostics.requestId,
        },
        error.statusCode,
        cors,
      )
    }

    return json(
      {
        ok: false,
        error: 'internal_error',
        message: 'Internal server error',
        details: { stage: diagnostics.stageFor(error) || 'request-routing' },
        requestId: diagnostics.requestId,
      },
      500,
      cors,
    )
  }
}
