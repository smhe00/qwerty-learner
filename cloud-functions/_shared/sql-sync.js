/* eslint-env node */
/**
 * Record-level PostgreSQL incremental sync service (sql-sync-v1).
 * Stores word/auxiliary history in compact gzipped chunks (100-row batches on
 * initial import, tiny ~1-2 KB chunks on daily incremental sync) and keeps
 * per-word FSRS scheduling states in a dedicated (owner_id, dict, word) table.
 */
import crypto from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { AppError } from './core.js'

const ALLOWED_CHUNK_TABLES = new Set([
  'wordRecords',
  'chapterRecords',
  'reviewRecords',
  'achievementEvents',
  'achievementStates',
])

const SHA256_RE = /^[a-f0-9]{64}$/
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,96}$/
const CHUNK_ID_RE = /^[A-Za-z0-9_.:-]{1,96}$/
const MAX_CHUNK_COMPRESSED_BYTES = 256 * 1024
const MAX_CHUNK_INFLATED_BYTES = 4 * 1024 * 1024
const MAX_STAGE_CHUNKS_PER_REQ = 50
const MAX_STAGE_REVIEWS_PER_REQ = 500
const MAX_INLINE_CHUNKS = 30
const MAX_INLINE_REVIEWS = 500

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assertBoundedString(value, name, maxLen) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLen) {
    throw new AppError(400, 'invalid_sql_sync_payload', `Invalid ${name}`)
  }
}

function validateChunk(raw, index) {
  if (!isPlainObject(raw)) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Chunk ${index} must be an object`)
  }
  const { tableName, chunkId, recordCount, payloadGz, payloadSha256 } = raw
  if (!ALLOWED_CHUNK_TABLES.has(tableName)) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Unsupported table in chunk ${index}`)
  }
  if (typeof chunkId !== 'string' || !CHUNK_ID_RE.test(chunkId)) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Invalid chunkId in chunk ${index}`)
  }
  if (!Number.isSafeInteger(recordCount) || recordCount < 0 || recordCount > 10000) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Invalid recordCount in chunk ${index}`)
  }
  if (typeof payloadSha256 !== 'string' || !SHA256_RE.test(payloadSha256)) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Invalid payloadSha256 in chunk ${index}`)
  }
  if (typeof payloadGz !== 'string' || payloadGz.length === 0 || payloadGz.length > Math.ceil(MAX_CHUNK_COMPRESSED_BYTES * 1.4)) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Invalid or oversized payloadGz in chunk ${index}`)
  }
  const bytes = Buffer.from(payloadGz, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_CHUNK_COMPRESSED_BYTES) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Compressed chunk ${index} outside size bounds`)
  }
  if (sha256Hex(bytes) !== payloadSha256) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Chunk ${index} SHA-256 mismatch`)
  }
  // Verify valid gzip JSON array without blowing memory
  let inflated
  try {
    inflated = gunzipSync(bytes, { maxOutputLength: MAX_CHUNK_INFLATED_BYTES })
    const parsed = JSON.parse(inflated.toString('utf8'))
    if (!Array.isArray(parsed)) throw new Error('Chunk payload must be JSON array')
    if (parsed.length !== recordCount) throw new Error('Chunk recordCount mismatch')
  } catch (error) {
    throw new AppError(400, 'invalid_sql_sync_chunk', `Invalid gzip JSON array in chunk ${index}`)
  }
  return {
    table_name: tableName,
    chunk_id: chunkId,
    record_count: recordCount,
    payload_gz: payloadGz,
    payload_sha256: payloadSha256,
  }
}

function validateReviewState(raw, index) {
  if (!isPlainObject(raw)) {
    throw new AppError(400, 'invalid_sql_sync_review', `Review state ${index} must be an object`)
  }
  const { dict, word, nextReviewAt = 0, lastReviewedAt = 0, reviewCount = 0, payload } = raw
  assertBoundedString(dict, `reviewStates[${index}].dict`, 128)
  assertBoundedString(word, `reviewStates[${index}].word`, 256)
  if (!Number.isSafeInteger(nextReviewAt) || nextReviewAt < 0) {
    throw new AppError(400, 'invalid_sql_sync_review', `Invalid nextReviewAt at ${index}`)
  }
  if (!Number.isSafeInteger(lastReviewedAt) || lastReviewedAt < 0) {
    throw new AppError(400, 'invalid_sql_sync_review', `Invalid lastReviewedAt at ${index}`)
  }
  if (!Number.isSafeInteger(reviewCount) || reviewCount < 0) {
    throw new AppError(400, 'invalid_sql_sync_review', `Invalid reviewCount at ${index}`)
  }
  if (!isPlainObject(payload)) {
    throw new AppError(400, 'invalid_sql_sync_review', `Invalid review payload at ${index}`)
  }
  return {
    dict,
    word,
    next_review_at: nextReviewAt,
    last_reviewed_at: lastReviewedAt,
    review_count: reviewCount,
    payload,
  }
}

function validateNavigation(nav) {
  if (!isPlainObject(nav) || typeof nav.currentDict !== 'string' || !nav.currentDict.trim() ||
      !Number.isSafeInteger(nav.currentChapter) || nav.currentChapter < 0) {
    throw new AppError(400, 'invalid_sql_sync_payload', 'Invalid navigation payload')
  }
  return { currentDict: nav.currentDict, currentChapter: nav.currentChapter }
}

export function createSqlSyncService(pgClient) {
  if (!pgClient || typeof pgClient.rpc !== 'function') {
    throw new Error('PostgreSQL client is required for SQL sync service')
  }

  return Object.freeze({
    async meta(ownerId) {
      const rows = await pgClient.select('qwerty_sync_accounts', {
        select: 'owner_id,revision,next_seq,logical_fingerprint,navigation,word_record_count,updated_at',
        owner_id: `eq.${ownerId}`,
        limit: '1',
      })
      const row = Array.isArray(rows) ? rows[0] : null
      if (!row || Number(row.revision) <= 0) {
        return {
          hasData: false,
          revision: 0,
          seq: 0,
          logicalFingerprint: null,
          wordRecordCount: 0,
          chunkCount: 0,
          navigation: null,
          updatedAt: null,
          storageBackend: 'postgres',
        }
      }
      let chunkCount = null
      if (typeof pgClient.count === 'function') {
        try {
          chunkCount = await pgClient.count('qwerty_sync_chunks', {
            select: 'chunk_id',
            owner_id: `eq.${ownerId}`,
            limit: '500',
          })
        } catch {
          chunkCount = null
        }
      }
      return {
        hasData: true,
        revision: Number(row.revision),
        seq: Number(row.next_seq),
        logicalFingerprint: row.logical_fingerprint || null,
        wordRecordCount: Number(row.word_record_count || 0),
        chunkCount,
        navigation: row.navigation || null,
        updatedAt: row.updated_at || null,
        storageBackend: 'postgres',
      }
    },

    async stage(ownerId, body) {
      if (!isPlainObject(body)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Stage body must be an object')
      }
      const { requestId, chunks = [], reviewStates = [] } = body
      if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid requestId is required')
      }
      if (!Array.isArray(chunks) || chunks.length > MAX_STAGE_CHUNKS_PER_REQ) {
        throw new AppError(400, 'invalid_sql_sync_payload', `Stage chunks must be <= ${MAX_STAGE_CHUNKS_PER_REQ}`)
      }
      if (!Array.isArray(reviewStates) || reviewStates.length > MAX_STAGE_REVIEWS_PER_REQ) {
        throw new AppError(400, 'invalid_sql_sync_payload', `Stage reviewStates must be <= ${MAX_STAGE_REVIEWS_PER_REQ}`)
      }
      if (chunks.length === 0 && reviewStates.length === 0) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Stage requires at least one chunk or review state')
      }

      const validatedChunks = chunks.map((chunk, i) => ({
        owner_id: ownerId,
        request_id: requestId,
        ...validateChunk(chunk, i),
      }))
      const validatedReviews = reviewStates.map((item, i) => ({
        owner_id: ownerId,
        request_id: requestId,
        ...validateReviewState(item, i),
      }))

      if (validatedChunks.length > 0) {
        await pgClient.upsert('qwerty_sync_stage_chunks', validatedChunks, {
          onConflict: 'owner_id,request_id,table_name,chunk_id',
          returning: 'minimal',
        })
      }
      if (validatedReviews.length > 0) {
        await pgClient.upsert('qwerty_sync_stage_reviews', validatedReviews, {
          onConflict: 'owner_id,request_id,dict,word',
          returning: 'minimal',
        })
      }

      return {
        requestId,
        stagedChunks: validatedChunks.length,
        stagedReviews: validatedReviews.length,
      }
    },

    async commit(ownerId, body) {
      if (!isPlainObject(body)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Commit body must be an object')
      }
      const {
        requestId,
        baseRevision,
        logicalFingerprint,
        navigation,
        settings,
        learnRuntime,
        databaseMeta,
        wordRecordCount,
        inlineChunks = [],
        reviewStates = [],
        replaceAll = false,
      } = body

      if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid requestId is required')
      }
      if (!Number.isSafeInteger(baseRevision) || baseRevision < 0) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid non-negative baseRevision is required')
      }
      if (typeof logicalFingerprint !== 'string' || !SHA256_RE.test(logicalFingerprint)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid 64-hex logicalFingerprint is required')
      }
      const cleanNav = validateNavigation(navigation)
      if (!isPlainObject(settings) || settings.version !== 1 || !isPlainObject(settings.values)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid settings payload is required')
      }
      if (!isPlainObject(learnRuntime) || !isPlainObject(learnRuntime.dailySessions)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid learnRuntime payload is required')
      }
      if (!isPlainObject(databaseMeta)) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid databaseMeta payload is required')
      }
      if (!Number.isSafeInteger(wordRecordCount) || wordRecordCount < 0) {
        throw new AppError(400, 'invalid_sql_sync_payload', 'Valid wordRecordCount is required')
      }
      if (!Array.isArray(inlineChunks) || inlineChunks.length > MAX_INLINE_CHUNKS) {
        throw new AppError(400, 'invalid_sql_sync_payload', `inlineChunks must be <= ${MAX_INLINE_CHUNKS}`)
      }
      if (!Array.isArray(reviewStates) || reviewStates.length > MAX_INLINE_REVIEWS) {
        throw new AppError(400, 'invalid_sql_sync_payload', `reviewStates must be <= ${MAX_INLINE_REVIEWS}`)
      }

      const validatedChunks = inlineChunks.map((c, i) => validateChunk(c, i))
      const validatedReviews = reviewStates.map((r, i) => validateReviewState(r, i))
      const bodySha256 = sha256Hex(JSON.stringify({
        baseRevision,
        logicalFingerprint,
        wordRecordCount,
        replaceAll: Boolean(replaceAll),
        chunkShas: validatedChunks.map(c => `${c.table_name}:${c.chunk_id}:${c.payload_sha256}`),
        reviewKeys: validatedReviews.map(r => `${r.dict}:${r.word}:${r.next_review_at}:${r.review_count}`),
      }))

      const result = await pgClient.rpc('qwerty_sql_commit', {
        p_owner_id: ownerId,
        p_request_id: requestId,
        p_body_sha256: bodySha256,
        p_base_revision: baseRevision,
        p_logical_fingerprint: logicalFingerprint,
        p_navigation: cleanNav,
        p_settings: settings,
        p_learn_runtime: learnRuntime,
        p_database_meta: databaseMeta,
        p_word_record_count: wordRecordCount,
        p_inline_chunks: validatedChunks,
        p_review_states: validatedReviews,
        p_replace_all: Boolean(replaceAll),
      })

      if (!result || typeof result !== 'object') {
        throw new AppError(500, 'sql_commit_invalid_response', 'Unexpected SQL commit response')
      }
      if (!result.ok) {
        if (result.error === 'stale_revision') {
          throw new AppError(409, 'stale_revision', 'Cloud SQL revision has advanced; pull and merge before retry', {
            currentRevision: Number(result.currentRevision ?? 0),
            currentSeq: Number(result.currentSeq ?? 0),
          })
        }
        if (result.error === 'request_id_conflict') {
          throw new AppError(409, 'request_id_conflict', 'Sync requestId was reused with different content', {
            currentRevision: Number(result.currentRevision ?? 0),
            currentSeq: Number(result.currentSeq ?? 0),
          })
        }
        throw new AppError(400, String(result.error || 'sql_commit_failed'), 'SQL sync commit rejected')
      }

      return {
        status: result.status || 'committed',
        revision: Number(result.revision),
        seq: Number(result.seq),
        logicalFingerprint,
        wordRecordCount,
        stagedChunks: Number(result.stagedChunks || 0),
        stagedReviews: Number(result.stagedReviews || 0),
        storageBackend: 'postgres',
      }
    },

    async pull(ownerId, options = {}) {
      const sinceSeq = Number.isSafeInteger(options.sinceSeq) && options.sinceSeq >= 0 ? options.sinceSeq : 0
      const chunkOffset = Number.isSafeInteger(options.chunkOffset) && options.chunkOffset >= 0 ? options.chunkOffset : 0
      const reviewOffset = Number.isSafeInteger(options.reviewOffset) && options.reviewOffset >= 0 ? options.reviewOffset : 0
      const chunkLimit = Math.max(1, Math.min(50, Number(options.chunkLimit) || 30))
      const reviewLimit = Math.max(1, Math.min(500, Number(options.reviewLimit) || 400))

      // Prefer single-round-trip v2 RPC (decodes bytea payload_bin directly to compact Base64).
      // Gracefully fall back to v1 3-query path if database has not run the v2 upgrade script yet.
      try {
        const rpcRes = await pgClient.rpc('qwerty_sql_pull', {
          p_owner_id: ownerId,
          p_since_seq: sinceSeq,
          p_chunk_offset: chunkOffset,
          p_review_offset: reviewOffset,
          p_chunk_limit: chunkLimit,
          p_review_limit: reviewLimit,
        }, { retryable: true })
        if (rpcRes && typeof rpcRes === 'object' && typeof rpcRes.hasData === 'boolean') {
          return {
            hasData: rpcRes.hasData,
            revision: Number(rpcRes.revision || 0),
            seq: Number(rpcRes.seq || 0),
            logicalFingerprint: rpcRes.logicalFingerprint || null,
            navigation: rpcRes.navigation || null,
            settings: rpcRes.settings || null,
            learnRuntime: rpcRes.learnRuntime || null,
            databaseMeta: rpcRes.databaseMeta || null,
            wordRecordCount: Number(rpcRes.wordRecordCount || 0),
            updatedAt: rpcRes.updatedAt || null,
            chunks: Array.isArray(rpcRes.chunks) ? rpcRes.chunks : [],
            reviewStates: Array.isArray(rpcRes.reviewStates) ? rpcRes.reviewStates : [],
            hasMoreChunks: Boolean(rpcRes.hasMoreChunks),
            nextChunkOffset: Number(rpcRes.nextChunkOffset || 0),
            hasMoreReviews: Boolean(rpcRes.hasMoreReviews),
            nextReviewOffset: Number(rpcRes.nextReviewOffset || 0),
            storageBackend: 'postgres',
          }
        }
      } catch (error) {
        if (!(error?.status === 404 || error?.code === 'RESOURCE_NOT_EXPOSED' || error?.code === 'PGRST202')) {
          throw error
        }
      }

      const accountRows = await pgClient.select('qwerty_sync_accounts', {
        select: 'owner_id,revision,next_seq,logical_fingerprint,navigation,settings,learn_runtime,database_meta,word_record_count,updated_at',
        owner_id: `eq.${ownerId}`,
        limit: '1',
      })
      const head = Array.isArray(accountRows) ? accountRows[0] : null
      if (!head || Number(head.revision) <= 0) {
        return {
          hasData: false,
          revision: 0,
          seq: 0,
          logicalFingerprint: null,
          navigation: null,
          settings: null,
          learnRuntime: null,
          databaseMeta: null,
          wordRecordCount: 0,
          updatedAt: null,
          chunks: [],
          reviewStates: [],
          hasMoreChunks: false,
          nextChunkOffset: 0,
          hasMoreReviews: false,
          nextReviewOffset: 0,
          storageBackend: 'postgres',
        }
      }

      const [rawChunks, rawReviews] = await Promise.all([
        pgClient.select('qwerty_sync_chunks', {
          select: 'table_name,chunk_id,seq,record_count,payload_gz,payload_sha256',
          owner_id: `eq.${ownerId}`,
          seq: `gt.${sinceSeq}`,
          order: 'seq.asc,table_name.asc,chunk_id.asc',
          offset: String(chunkOffset),
          limit: String(chunkLimit + 1),
        }),
        pgClient.select('qwerty_review_word_states', {
          select: 'dict,word,seq,next_review_at,last_reviewed_at,review_count,payload',
          owner_id: `eq.${ownerId}`,
          seq: `gt.${sinceSeq}`,
          order: 'seq.asc,dict.asc,word.asc',
          offset: String(reviewOffset),
          limit: String(reviewLimit + 1),
        }),
      ])

      const chunkList = Array.isArray(rawChunks) ? rawChunks : []
      const reviewList = Array.isArray(rawReviews) ? rawReviews : []
      const hasMoreChunks = chunkList.length > chunkLimit
      const hasMoreReviews = reviewList.length > reviewLimit

      const chunks = chunkList.slice(0, chunkLimit).map(row => ({
        tableName: row.table_name,
        chunkId: row.chunk_id,
        seq: Number(row.seq),
        recordCount: Number(row.record_count || 0),
        payloadGz: row.payload_gz,
        payloadSha256: row.payload_sha256,
      }))
      const reviewStates = reviewList.slice(0, reviewLimit).map(row => ({
        dict: row.dict,
        word: row.word,
        seq: Number(row.seq),
        nextReviewAt: Number(row.next_review_at || 0),
        lastReviewedAt: Number(row.last_reviewed_at || 0),
        reviewCount: Number(row.review_count || 0),
        payload: row.payload,
      }))

      return {
        hasData: true,
        revision: Number(head.revision),
        seq: Number(head.next_seq),
        logicalFingerprint: head.logical_fingerprint || null,
        navigation: head.navigation || null,
        settings: head.settings || null,
        learnRuntime: head.learn_runtime || null,
        databaseMeta: head.database_meta || null,
        wordRecordCount: Number(head.word_record_count || 0),
        updatedAt: head.updated_at || null,
        chunks,
        reviewStates,
        hasMoreChunks,
        nextChunkOffset: hasMoreChunks ? chunkOffset + chunks.length : chunkOffset + chunks.length,
        hasMoreReviews,
        nextReviewOffset: hasMoreReviews ? reviewOffset + reviewStates.length : reviewOffset + reviewStates.length,
        storageBackend: 'postgres',
      }
    },

    async storageSummary() {
      if (typeof pgClient.count !== 'function') {
        return { storageBackend: 'postgres', sqlAccounts: null, sqlChunks: null, sqlReviewStates: null }
      }
      const [sqlAccounts, sqlChunks, sqlReviewStates] = await Promise.all([
        pgClient.count('qwerty_sync_accounts', { select: 'owner_id', limit: '1000' }).catch(() => null),
        pgClient.count('qwerty_sync_chunks', { select: 'chunk_id', limit: '5000' }).catch(() => null),
        pgClient.count('qwerty_review_word_states', { select: 'word', limit: '5000' }).catch(() => null),
      ])
      return { storageBackend: 'postgres', sqlAccounts, sqlChunks, sqlReviewStates }
    },

    async eraseAccount(ownerId) {
      return pgClient.rpc('qwerty_sql_delete_account', { p_owner_id: ownerId })
    },
  })
}
