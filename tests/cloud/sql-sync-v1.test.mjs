/* eslint-env node */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'
import { createEdgeOnePgClient, isPostgresBackendActive } from '../../cloud-functions/_shared/storage/edgeone-pg-client.js'
import { onRequest } from '../../cloud-functions/api/[[default]].js'

// Faithful in-memory PostgREST + RPC simulator matching docs/sql/edgeone-pg-v1.sql
function createMockPgClient() {
  const kv = new Map()
  const accounts = new Map()
  const chunks = new Map() // key: owner|table|chunkId
  const reviews = new Map() // key: owner|dict|word
  const stageChunks = new Map()
  const stageReviews = new Map()
  const receipts = new Map() // key: owner|requestId

  function matchLike(value, pattern) {
    const regexStr = '^' + pattern
      .replaceAll('\\*', '\u0001')
      .replaceAll('\\_', '\u0002')
      .replaceAll('\\%', '\u0003')
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('%', '.*')
      .replaceAll('\u0001', '\\*')
      .replaceAll('\u0002', '_')
      .replaceAll('\u0003', '%') + '$'
    return new RegExp(regexStr).test(value)
  }

  function filterRows(list, params) {
    return list.filter(row => {
      for (const [col, expr] of Object.entries(params)) {
        if (['select', 'order', 'limit', 'offset'].includes(col)) continue
        const s = String(expr)
        if (s.startsWith('eq.')) {
          if (String(row[col] ?? '') !== s.slice(3)) return false
        } else if (s.startsWith('gt.')) {
          if (!(Number(row[col]) > Number(s.slice(3)))) return false
        } else if (s.startsWith('like.')) {
          if (!matchLike(String(row[col] ?? ''), s.slice(5))) return false
        }
      }
      return true
    })
  }

  function sortAndSlice(list, params) {
    const out = [...list]
    if (params.order) {
      const specs = String(params.order).split(',').map(p => {
        const [col, dir] = p.split('.')
        return { col, desc: dir === 'desc' }
      })
      out.sort((a, b) => {
        for (const { col, desc } of specs) {
          const av = a[col], bv = b[col]
          if (av === bv) continue
          const cmp = typeof av === 'number' && typeof bv === 'number'
            ? av - bv
            : String(av ?? '').localeCompare(String(bv ?? ''))
          if (cmp !== 0) return desc ? -cmp : cmp
        }
        return 0
      })
    }
    const offset = Number(params.offset || 0)
    const limit = params.limit !== undefined ? Number(params.limit) : out.length
    return out.slice(offset, offset + limit).map(r => structuredClone(r))
  }

  function tableValues(table) {
    if (table === 'qwerty_kv') return [...kv.values()]
    if (table === 'qwerty_sync_accounts') return [...accounts.values()]
    if (table === 'qwerty_sync_chunks') return [...chunks.values()]
    if (table === 'qwerty_review_word_states') return [...reviews.values()]
    if (table === 'qwerty_sync_stage_chunks') return [...stageChunks.values()]
    if (table === 'qwerty_sync_stage_reviews') return [...stageReviews.values()]
    throw new Error('Unknown mock table: ' + table)
  }

  const client = {
    stats: { kvOps: 0, sqlStageCalls: 0, sqlCommitCalls: 0, sqlPullCalls: 0 },
    tables: { kv, accounts, chunks, reviews, stageChunks, stageReviews, receipts },
    async select(table, params = {}) {
      if (table === 'qwerty_kv') client.stats.kvOps++
      if (table === 'qwerty_sync_chunks') client.stats.sqlPullCalls++
      return sortAndSlice(filterRows(tableValues(table), params), params)
    },
    async count(table, params = {}) {
      return filterRows(tableValues(table), params).length
    },
    async insert(table, rows) {
      if (table === 'qwerty_kv') {
        client.stats.kvOps++
        for (const r of rows) {
          if (kv.has(r.key)) {
            const err = new Error('duplicate key value violates unique constraint')
            err.status = 409
            err.code = '23505'
            throw err
          }
        }
        for (const r of rows) kv.set(r.key, structuredClone(r))
        return []
      }
      throw new Error('Unsupported mock insert table: ' + table)
    },
    async upsert(table, rows) {
      if (table === 'qwerty_kv') {
        client.stats.kvOps++
        for (const r of rows) kv.set(r.key, structuredClone(r))
      } else if (table === 'qwerty_sync_stage_chunks') {
        client.stats.sqlStageCalls++
        for (const r of rows) stageChunks.set(`${r.owner_id}|${r.request_id}|${r.table_name}|${r.chunk_id}`, structuredClone(r))
      } else if (table === 'qwerty_sync_stage_reviews') {
        client.stats.sqlStageCalls++
        for (const r of rows) stageReviews.set(`${r.owner_id}|${r.request_id}|${r.dict}|${r.word}`, structuredClone(r))
      } else {
        throw new Error('Unsupported mock upsert table: ' + table)
      }
      return []
    },
    async del(table, filters = {}) {
      if (table === 'qwerty_kv') {
        client.stats.kvOps++
        const eqKey = String(filters.key || '')
        if (eqKey.startsWith('eq.')) kv.delete(eqKey.slice(3))
        return []
      }
      if (table === 'qwerty_sync_stage_chunks' || table === 'qwerty_sync_stage_reviews') {
        const target = table === 'qwerty_sync_stage_chunks' ? stageChunks : stageReviews
        const ltExpr = String(filters.created_at || '')
        if (ltExpr.startsWith('lt.')) {
          const cutoff = Date.parse(ltExpr.slice(3))
          for (const [k, row] of [...target.entries()]) {
            if (Date.parse(row.created_at || '') < cutoff) target.delete(k)
          }
        }
        return []
      }
      throw new Error('Unsupported mock delete table: ' + table)
    },
    async rpc(fnName, p) {
      if (fnName === 'qwerty_sql_commit') {
        client.stats.sqlCommitCalls++
        const owner = p.p_owner_id
        if (!accounts.has(owner)) {
          accounts.set(owner, {
            owner_id: owner, revision: 0, next_seq: 0, logical_fingerprint: '',
            navigation: { currentDict: 'cet4', currentChapter: 0 },
            settings: { version: 1, values: {} }, learn_runtime: { dailySessions: {} },
            database_meta: {}, word_record_count: 0, updated_at: new Date().toISOString(),
          })
        }
        const head = accounts.get(owner)
        const rKey = `${owner}|${p.p_request_id}`
        if (receipts.has(rKey)) {
          const prev = receipts.get(rKey)
          if (prev.body_sha256 === p.p_body_sha256) {
            return { ok: true, status: 'replayed', revision: prev.revision, seq: prev.seq }
          }
          return { ok: false, error: 'request_id_conflict', currentRevision: head.revision, currentSeq: head.next_seq }
        }
        if (head.revision !== p.p_base_revision) {
          return { ok: false, error: 'stale_revision', currentRevision: head.revision, currentSeq: head.next_seq }
        }
        const newRev = head.revision + 1
        const newSeq = head.next_seq + 1
        if (p.p_replace_all) {
          for (const k of [...chunks.keys()]) if (k.startsWith(owner + '|')) chunks.delete(k)
          for (const k of [...reviews.keys()]) if (k.startsWith(owner + '|')) reviews.delete(k)
        }
        let stagedChunkCount = 0
        for (const [k, row] of [...stageChunks.entries()]) {
          if (row.owner_id === owner && row.request_id === p.p_request_id) {
            chunks.set(`${owner}|${row.table_name}|${row.chunk_id}`, {
              owner_id: owner, table_name: row.table_name, chunk_id: row.chunk_id,
              seq: newSeq, record_count: row.record_count, payload_gz: row.payload_gz, payload_sha256: row.payload_sha256,
            })
            stageChunks.delete(k)
            stagedChunkCount++
          }
        }
        let stagedReviewCount = 0
        for (const [k, row] of [...stageReviews.entries()]) {
          if (row.owner_id === owner && row.request_id === p.p_request_id) {
            reviews.set(`${owner}|${row.dict}|${row.word}`, {
              owner_id: owner, dict: row.dict, word: row.word, seq: newSeq,
              next_review_at: row.next_review_at, last_reviewed_at: row.last_reviewed_at,
              review_count: row.review_count, payload: structuredClone(row.payload),
            })
            stageReviews.delete(k)
            stagedReviewCount++
          }
        }
        for (const c of p.p_inline_chunks || []) {
          chunks.set(`${owner}|${c.table_name}|${c.chunk_id}`, {
            owner_id: owner, table_name: c.table_name, chunk_id: c.chunk_id,
            seq: newSeq, record_count: c.record_count, payload_gz: c.payload_gz, payload_sha256: c.payload_sha256,
          })
        }
        for (const r of p.p_review_states || []) {
          reviews.set(`${owner}|${r.dict}|${r.word}`, {
            owner_id: owner, dict: r.dict, word: r.word, seq: newSeq,
            next_review_at: r.next_review_at, last_reviewed_at: r.last_reviewed_at,
            review_count: r.review_count, payload: structuredClone(r.payload),
          })
        }
        accounts.set(owner, {
          owner_id: owner, revision: newRev, next_seq: newSeq,
          logical_fingerprint: p.p_logical_fingerprint,
          navigation: structuredClone(p.p_navigation),
          settings: structuredClone(p.p_settings),
          learn_runtime: structuredClone(p.p_learn_runtime),
          database_meta: structuredClone(p.p_database_meta),
          word_record_count: p.p_word_record_count,
          updated_at: new Date().toISOString(),
        })
        receipts.set(rKey, { owner_id: owner, request_id: p.p_request_id, body_sha256: p.p_body_sha256, revision: newRev, seq: newSeq })
        return { ok: true, status: 'committed', revision: newRev, seq: newSeq, stagedChunks: stagedChunkCount, stagedReviews: stagedReviewCount }
      }
      if (fnName === 'qwerty_sql_pull') {
        client.stats.sqlPullCalls++
        const owner = p.p_owner_id
        const head = accounts.get(owner)
        if (!head || head.revision <= 0) {
          return {
            hasData: false, revision: 0, seq: 0, chunks: [], reviewStates: [],
            hasMoreChunks: false, nextChunkOffset: 0, hasMoreReviews: false, nextReviewOffset: 0,
          }
        }
        const sinceSeq = Number(p.p_since_seq || 0)
        const cOff = Number(p.p_chunk_offset || 0)
        const rOff = Number(p.p_review_offset || 0)
        const cLim = Number(p.p_chunk_limit || 30)
        const rLim = Number(p.p_review_limit || 400)
        const cAll = sortAndSlice(
          filterRows([...chunks.values()], { owner_id: `eq.${owner}`, seq: `gt.${sinceSeq}` }),
          { order: 'seq.asc,table_name.asc,chunk_id.asc' },
        )
        const rAll = sortAndSlice(
          filterRows([...reviews.values()], { owner_id: `eq.${owner}`, seq: `gt.${sinceSeq}` }),
          { order: 'seq.asc,dict.asc,word.asc' },
        )
        const cSlice = cAll.slice(cOff, cOff + cLim + 1)
        const rSlice = rAll.slice(rOff, rOff + rLim + 1)
        return {
          hasData: true,
          revision: head.revision,
          seq: head.next_seq,
          logicalFingerprint: head.logical_fingerprint,
          navigation: structuredClone(head.navigation),
          settings: structuredClone(head.settings),
          learnRuntime: structuredClone(head.learn_runtime),
          databaseMeta: structuredClone(head.database_meta),
          wordRecordCount: head.word_record_count,
          updatedAt: head.updated_at,
          chunks: cSlice.slice(0, cLim).map(row => ({
            tableName: row.table_name, chunkId: row.chunk_id, seq: row.seq,
            recordCount: row.record_count, payloadGz: row.payload_gz, payloadSha256: row.payload_sha256,
          })),
          reviewStates: rSlice.slice(0, rLim).map(row => ({
            dict: row.dict, word: row.word, seq: row.seq, nextReviewAt: row.next_review_at,
            lastReviewedAt: row.last_reviewed_at, reviewCount: row.review_count, payload: structuredClone(row.payload),
          })),
          hasMoreChunks: cSlice.length > cLim,
          nextChunkOffset: cOff + Math.min(cSlice.length, cLim),
          hasMoreReviews: rSlice.length > rLim,
          nextReviewOffset: rOff + Math.min(rSlice.length, rLim),
        }
      }
      if (fnName === 'qwerty_sql_delete_account') {
        const owner = p.p_owner_id
        for (const m of [stageChunks, stageReviews, receipts, chunks, reviews]) {
          for (const k of [...m.keys()]) if (k.startsWith(owner + '|')) m.delete(k)
        }
        accounts.delete(owner)
        return { ok: true }
      }
      throw new Error('Unknown mock RPC: ' + fnName)
    },
  }
  return client
}

async function bundleTs(entry) {
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    write: false,
    define: { REACT_APP_DEPLOY_ENV: '"production"', 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))
}

function makeSnapshot(accountId, wordRows, reviewRows, chapter = 0) {
  const tableDefs = [
    { name: 'wordRecords', schema: '++id,word,timeStamp,dict,chapter,wrongCount,[dict+chapter]', rowCount: wordRows.length },
    { name: 'chapterRecords', schema: '++id,timeStamp,dict,chapter,time,[dict+chapter]', rowCount: 0 },
    { name: 'reviewRecords', schema: '++id,dict,createTime,isFinished', rowCount: 0 },
    { name: 'reviewWordStates', schema: '++id,&[dict+word],dict,word,nextReviewAt,[dict+nextReviewAt],lastReviewedAt', rowCount: reviewRows.length },
    { name: 'achievementEvents', schema: '&eventId,sourceRecordId,occurredAt,dict,word', rowCount: 0 },
    { name: 'achievementStates', schema: '&achievementId,unlockedAt,seenAt', rowCount: 0 },
  ]
  return {
    backupFormatVersion: 'qwerty-backup-v4',
    metadata: { createdAt: '2026-12-25T00:00:00.000Z', source: { kind: 'account', accountId } },
    workspaceData: {
      database: {
        formatName: 'dexie',
        formatVersion: 1,
        data: {
          databaseName: 'RecordDB',
          databaseVersion: 6,
          tables: tableDefs,
          data: [
            { tableName: 'wordRecords', inbound: true, rows: wordRows },
            { tableName: 'chapterRecords', inbound: true, rows: [] },
            { tableName: 'reviewRecords', inbound: true, rows: [] },
            { tableName: 'reviewWordStates', inbound: true, rows: reviewRows },
            { tableName: 'achievementEvents', inbound: true, rows: [] },
            { tableName: 'achievementStates', inbound: true, rows: [] },
          ],
        },
      },
      learnRuntime: { dailySessions: {} },
      settings: { version: 1, values: { fontsize: { fontSize: 48 } } },
      navigation: { currentDict: 'cet4', currentChapter: chapter },
    },
  }
}

test('PostgreSQL backend activates ONLY for authorized branch (etest/master) with MY_PG_URL and MY_PG_SECRET_KEY', () => {
  assert.equal(isPostgresBackendActive({ branch: '', MY_PG_URL: 'https://pg.test', MY_PG_SECRET_KEY: 'sk_1' }), false)
  assert.equal(isPostgresBackendActive({ branch: 'preview', MY_PG_URL: 'https://pg.test', MY_PG_SECRET_KEY: 'sk_1' }), false)
  assert.equal(isPostgresBackendActive({ branch: 'etest', MY_PG_URL: 'https://pg.test' }), false)
  assert.equal(isPostgresBackendActive({ branch: 'master', MY_PG_URL: 'https://pg.test' }), false)
  assert.equal(isPostgresBackendActive({ branch: 'etest', MY_PG_URL: 'https://pg.test', MY_PG_SECRET_KEY: 'sk_1' }), true)
  assert.equal(isPostgresBackendActive({ branch: 'master', MY_PG_URL: 'https://pg.test', MY_PG_SECRET_KEY: 'sk_1' }), true)
})

test('createEdgeOnePgClient normalizes /rest/v1 URL and sends apikey + Bearer secret headers', async () => {
  const seen = []
  const client = createEdgeOnePgClient({
    url: 'https://db.example.test/rest/v1/',
    secretKey: 'sk_test_secret',
    fetchImpl: async (url, init) => {
      seen.push({ url, method: init.method, headers: init.headers, body: init.body })
      return new Response(JSON.stringify([{ ok: true }]), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  await client.select('qwerty_kv', { key: 'eq.foo', limit: '1' })
  await client.rpc('qwerty_sql_commit', { p_owner_id: 'u1' })
  assert.equal(seen[0].url, 'https://db.example.test/rest/v1/qwerty_kv?key=eq.foo&limit=1')
  assert.equal(seen[0].headers.apikey, 'sk_test_secret')
  assert.equal(seen[0].headers.Authorization, 'Bearer sk_test_secret')
  assert.equal(seen[1].url, 'https://db.example.test/rest/v1/rpc/qwerty_sql_commit')
  assert.equal(seen[1].method, 'POST')
})

test('full gateway auth, initial chunked import, 1-word incremental sync, blank restore, conflict merge, and account delete run with 0 Blob calls', async () => {
  const pg = createMockPgClient()
  const codec = await bundleTs('src/sync/sql-sync-codec.ts')
  const v4 = await bundleTs('src/sync/workspace-v4.ts')
  const execMod = await bundleTs('src/sync/sql-sync-executor.ts')

  const call = async (path, { method = 'GET', token, body } = {}) => {
    const headers = { Accept: 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const req = new Request('https://t.smhe.cn/api' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const res = await onRequest({ request: req, env: { branch: 'etest' }, clientIp: '203.0.113.10', pgClient: pg })
    const data = await res.json()
    return { status: res.status, data }
  }

  // 1. Health advertises sql-sync-v1 & postgres backend
  const health = await call('/health')
  assert.equal(health.status, 200)
  assert.ok(health.data.capabilities.includes('sql-sync-v1'))
  assert.equal(health.data.storageBackend, 'postgres')

  // 2. Register & login run 100% on qwerty_kv (zero EdgeOne Blob calls)
  const reg = await call('/auth/register', {
    method: 'POST',
    body: { username: 'sql_user_1', password: 'StrongPassword123!', deviceId: 'dev-a' },
  })
  assert.equal(reg.status, 201)
  const token = reg.data.token
  const accountId = reg.data.user.userId
  const me = await call('/auth/me', { token })
  assert.equal(me.status, 200)
  assert.equal(me.data.user.userId, accountId)

  // 3. Initial import of 250 historical wordRecords + 30 reviewWordStates via executeSqlSyncV1
  const initialWords = Array.from({ length: 250 }, (_, i) => ({
    id: i + 1,
    attemptId: `11111111-1111-4111-8111-${String(i + 1).padStart(12, '0')}`,
    word: 'word-' + (i % 30),
    dict: 'cet4',
    chapter: Math.floor(i / 20),
    timeStamp: 1800000000 + i,
    timing: [120, 110, 95],
    wrongCount: 0,
    mistakes: {},
  }))
  const initialReviews = Array.from({ length: 30 }, (_, i) => ({
    id: i + 1,
    dict: 'cet4',
    word: 'word-' + i,
    nextReviewAt: 1800100000 + i * 60,
    lastReviewedAt: 1800000000 + i,
    reviewCount: 2,
    stability: 4.5,
    difficulty: 5.1,
  }))
  let localSnap = makeSnapshot(accountId, initialWords, initialReviews, 3)
  let savedSqlState = null
  let savedV2Baseline = null
  let lastPullBytes = 0
  let lastCommitBytes = 0

  const makePort = (getLocal, setLocal, getState, setState, getV2, setV2) => ({
    accountId,
    registryGeneration: 1,
    assertQuiescentOwner: async () => {},
    flush: async () => {},
    capture: async () => structuredClone(getLocal()),
    readState: async () => structuredClone(getState()),
    saveState: async s => { setState({ ...structuredClone(s), version: 1, syncedAt: new Date().toISOString() }) },
    readV2Baseline: async () => structuredClone(getV2()),
    compareAndSwapV2Baseline: async (_e, n) => { setV2(structuredClone(n)) },
    getMeta: async () => (await call('/sync/sql/meta', { token })).data,
    stage: async input => {
      const r = await call('/sync/sql/stage', { method: 'POST', token, body: input })
      assert.equal(r.status, 200)
      return r.data
    },
    commit: async input => {
      lastCommitBytes = Buffer.byteLength(JSON.stringify(input))
      const r = await call('/sync/sql/commit', { method: 'POST', token, body: input })
      if (r.status !== 200) {
        const err = new Error(r.data.message || r.data.error)
        err.status = r.status
        err.code = r.data.error
        throw err
      }
      return r.data
    },
    pull: async sinceSeq => {
      const r = await call(`/sync/sql/pull?sinceSeq=${sinceSeq}&chunkLimit=50&reviewLimit=500`, { token })
      assert.equal(r.status, 200)
      lastPullBytes = Buffer.byteLength(JSON.stringify(r.data))
      return r.data
    },
    saveSource: async () => {},
    journal: {
      pending: null,
      read: async () => null,
      stage: async j => {
        setLocal(structuredClone(j.snapshot))
        setV2({
          accountId,
          baseRevision: j.revision,
          logicalFingerprint: j.fingerprint,
          navigation: structuredClone(j.snapshot.workspaceData.navigation),
        })
      },
      finalize: async () => {},
    },
    automaticMerge: {
      build: async (local, remote) => {
        // Simple union merge for unit test
        const lw = local.workspaceData.database.data.data[0].rows
        const rw = remote.workspaceData.database.data.data[0].rows
        const byAttempt = new Map()
        for (const r of [...rw, ...lw]) byAttempt.set(r.attemptId, r)
        const mergedWords = [...byAttempt.values()].sort((a, b) => a.timeStamp - b.timeStamp).map((r, idx) => ({ ...r, id: idx + 1 }))
        const lr = local.workspaceData.database.data.data[3].rows
        const rr = remote.workspaceData.database.data.data[3].rows
        const revMap = new Map()
        for (const r of [...rr, ...lr]) {
          const prev = revMap.get(r.dict + '\0' + r.word)
          if (!prev || r.lastReviewedAt >= prev.lastReviewedAt) revMap.set(r.dict + '\0' + r.word, r)
        }
        const mergedReviews = [...revMap.values()].map((r, idx) => ({ ...r, id: idx + 1 }))
        return makeSnapshot(accountId, mergedWords, mergedReviews, local.workspaceData.navigation.currentChapter)
      },
      archive: async () => {},
    },
  })

  const portA = makePort(
    () => localSnap, s => { localSnap = s },
    () => savedSqlState, s => { savedSqlState = s },
    () => savedV2Baseline, b => { savedV2Baseline = b },
  )
  const firstPush = await execMod.executeSqlSyncV1(portA)
  assert.equal(firstPush.status, 'pushed')
  assert.equal(firstPush.revision, 1)
  assert.equal(pg.tables.chunks.size, 1) // 250 wordRecords -> 1 compact 400-row chunk
  assert.equal(pg.tables.reviews.size, 30)

  // 4. Unchanged sync -> NOOP with 0 commit calls
  const commitsBeforeNoop = pg.stats.sqlCommitCalls
  const noop = await execMod.executeSqlSyncV1(portA)
  assert.equal(noop.status, 'noop')
  assert.equal(pg.stats.sqlCommitCalls, commitsBeforeNoop)

  // 5. Study 1 new word on Device A -> single tiny incremental commit (~2 KB, NOT 250 rows!)
  initialWords.push({
    id: 251,
    attemptId: '22222222-2222-4222-8222-000000000251',
    word: 'word-0',
    dict: 'cet4',
    chapter: 3,
    timeStamp: 1800009999,
    timing: [100, 90],
    wrongCount: 0,
    mistakes: {},
  })
  initialReviews[0] = { ...initialReviews[0], reviewCount: 3, lastReviewedAt: 1800009999, nextReviewAt: 1800500000 }
  localSnap = makeSnapshot(accountId, initialWords, initialReviews, 3)
  const secondPush = await execMod.executeSqlSyncV1(portA)
  assert.equal(secondPush.status, 'pushed')
  assert.equal(secondPush.revision, 2)
  assert.ok(lastCommitBytes < 4096, `Expected tiny incremental commit (<4 KiB), got ${lastCommitBytes} bytes`)
  assert.equal(pg.tables.chunks.size, 2) // 1 historical chunk untouched + 1 tiny new chunk

  // 6. Blank Device B restores ALL 251 wordRecords & 30 reviewWordStates with exact fingerprint match!
  let deviceBSnap = makeSnapshot(accountId, [], [], 0)
  let deviceBState = null
  let deviceBV2 = null
  const portB = makePort(
    () => deviceBSnap, s => { deviceBSnap = s },
    () => deviceBState, s => { deviceBState = s },
    () => deviceBV2, b => { deviceBV2 = b },
  )
  const restoreB = await execMod.executeSqlSyncV1(portB)
  assert.equal(restoreB.status, 'pull-reload-required')
  assert.equal(restoreB.revision, 2)
  assert.equal(await v4.workspaceFingerprintV4(deviceBSnap), await v4.workspaceFingerprintV4(localSnap))
  assert.equal(deviceBSnap.workspaceData.database.data.data[0].rows.length, 251)
  assert.equal(deviceBSnap.workspaceData.database.data.data[3].rows[0].reviewCount, 3)

  // 7. Device A studies 1 more word -> Device B pulls ONLY delta (sinceSeq=2, tiny payload!)
  initialWords.push({
    id: 252,
    attemptId: '33333333-3333-4333-8333-000000000252',
    word: 'word-1',
    dict: 'cet4',
    chapter: 4,
    timeStamp: 1800010500,
    timing: [95],
    wrongCount: 0,
    mistakes: {},
  })
  initialReviews[1] = { ...initialReviews[1], reviewCount: 3, lastReviewedAt: 1800010500, nextReviewAt: 1800600000 }
  localSnap = makeSnapshot(accountId, initialWords, initialReviews, 4)
  const thirdPush = await execMod.executeSqlSyncV1(portA)
  assert.equal(thirdPush.revision, 3)

  const deltaPullB = await execMod.executeSqlSyncV1(portB)
  assert.equal(deltaPullB.status, 'pull-reload-required')
  assert.equal(deltaPullB.revision, 3)
  assert.ok(lastPullBytes < 5000, `Expected tiny incremental pull (<5 KiB), got ${lastPullBytes} bytes`)
  assert.equal(await v4.workspaceFingerprintV4(deviceBSnap), await v4.workspaceFingerprintV4(localSnap))
  assert.equal(deviceBSnap.workspaceData.navigation.currentChapter, 4)

  // 7b. Two-device offline conflict: A and B both study offline from rev 3 -> lossless merge
  initialWords.push({
    id: 253,
    attemptId: '44444444-4444-4444-8444-000000000253',
    word: 'word-2',
    dict: 'cet4',
    chapter: 4,
    timeStamp: 1800011000,
    timing: [88],
    wrongCount: 0,
    mistakes: {},
  })
  localSnap = makeSnapshot(accountId, initialWords, initialReviews, 4)
  const pushA4 = await execMod.executeSqlSyncV1(portA)
  assert.equal(pushA4.status, 'pushed')
  assert.equal(pushA4.revision, 4)

  const bWords = structuredClone(deviceBSnap.workspaceData.database.data.data[0].rows)
  bWords.push({
    id: 253,
    attemptId: '55555555-5555-4555-8555-000000000254',
    word: 'word-3',
    dict: 'cet4',
    chapter: 5,
    timeStamp: 1800011200,
    timing: [92],
    wrongCount: 0,
    mistakes: {},
  })
  deviceBSnap = makeSnapshot(accountId, bWords, structuredClone(deviceBSnap.workspaceData.database.data.data[3].rows), 5)
  const mergeB5 = await execMod.executeSqlSyncV1(portB)
  assert.equal(mergeB5.status, 'pull-reload-required')
  assert.equal(mergeB5.automaticMerge, true)
  assert.equal(mergeB5.revision, 5)
  assert.equal(deviceBSnap.workspaceData.database.data.data[0].rows.length, 254)

  const syncA5 = await execMod.executeSqlSyncV1(portA)
  assert.equal(syncA5.status, 'pull-reload-required')
  assert.equal(syncA5.revision, 5)
  assert.equal(await v4.workspaceFingerprintV4(localSnap), await v4.workspaceFingerprintV4(deviceBSnap))
  assert.equal(localSnap.workspaceData.database.data.data[0].rows.length, 254)

  // 8. Idempotency replay & stale revision checks directly against /sync/sql/commit
  const metaNow = (await call('/sync/sql/meta', { token })).data
  const fpNow = await v4.workspaceFingerprintV4(localSnap)
  const dbMeta = codec.extractDatabaseMeta(localSnap)
  const stale = await call('/sync/sql/commit', {
    method: 'POST',
    token,
    body: {
      requestId: 'req-stale-0001',
      baseRevision: 1,
      logicalFingerprint: fpNow,
      navigation: localSnap.workspaceData.navigation,
      settings: localSnap.workspaceData.settings,
      learnRuntime: localSnap.workspaceData.learnRuntime,
      databaseMeta: dbMeta,
      wordRecordCount: 252,
    },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.data.error, 'stale_revision')
  assert.equal(stale.data.details.currentRevision, metaNow.revision)

  const idemBody = {
    requestId: 'req-idem-0001',
    baseRevision: metaNow.revision,
    logicalFingerprint: fpNow,
    navigation: localSnap.workspaceData.navigation,
    settings: localSnap.workspaceData.settings,
    learnRuntime: localSnap.workspaceData.learnRuntime,
    databaseMeta: dbMeta,
    wordRecordCount: 252,
  }
  const c1 = await call('/sync/sql/commit', { method: 'POST', token, body: idemBody })
  assert.equal(c1.status, 200)
  assert.equal(c1.data.status, 'committed')
  const c2 = await call('/sync/sql/commit', { method: 'POST', token, body: idemBody })
  assert.equal(c2.status, 200)
  assert.equal(c2.data.status, 'replayed')
  assert.equal(c2.data.revision, c1.data.revision)

  // 8b. Opportunistic chunk compaction when fragmented chunks exceed threshold
  assert.equal(execMod.shouldCompactSqlChunks({ hasData: true, chunkCount: 5, wordRecordCount: 252 }), false)
  assert.equal(execMod.shouldCompactSqlChunks({ hasData: true, chunkCount: 202, wordRecordCount: 20000 }), true)
  assert.equal(execMod.shouldCompactSqlChunks({ hasData: true, chunkCount: 54, wordRecordCount: 20000 }), false)
  // Seed 125 synthetic extra chunks to trigger atomic replaceAll compaction on NOOP
  for (let i = 0; i < 125; i++) {
    pg.tables.chunks.set(`${accountId}|wordRecords|frag-${i}`, {
      owner_id: accountId,
      table_name: 'wordRecords',
      chunk_id: `frag-${i}`,
      seq: 1,
      record_count: 0,
      payload_gz: '',
      payload_sha256: '0'.repeat(64),
    })
  }
  const metaBeforeCompact = (await call('/sync/sql/meta', { token })).data
  assert.ok(metaBeforeCompact.chunkCount > 120)
  const compacted = await execMod.executeSqlSyncV1(
    makePort(() => localSnap, s => { localSnap = s }, () => savedSqlState, s => { savedSqlState = s }, () => savedV2Baseline, b => { savedV2Baseline = b }),
  )
  assert.equal(compacted.status, 'noop')
  assert.ok(compacted.revision > metaBeforeCompact.revision)
  const metaAfterCompact = (await call('/sync/sql/meta', { token })).data
  assert.ok(metaAfterCompact.chunkCount <= 5, `Expected compacted chunks <= 5, got ${metaAfterCompact.chunkCount}`)

  // 8c. Startup fast path skips full local capture() when cloud revision & fingerprint match baseline
  let startupCaptureCount = 0
  const fastPort = {
    ...makePort(() => localSnap, s => { localSnap = s }, () => savedSqlState, s => { savedSqlState = s }, () => savedV2Baseline, b => { savedV2Baseline = b }),
    capture: async () => {
      startupCaptureCount++
      return structuredClone(localSnap)
    },
  }
  const fastOutcome = await execMod.executeSqlSyncV1(fastPort, { startup: true })
  assert.equal(fastOutcome.status, 'upload-deferred')
  assert.equal(fastOutcome.revision, metaAfterCompact.revision)
  assert.equal(startupCaptureCount, 0, 'Startup fast path must NOT capture full IndexedDB when cloud is unchanged')

  // Explicit sync (startup: false) MUST still run full capture()
  const explicitOutcome = await execMod.executeSqlSyncV1(fastPort, { startup: false })
  assert.equal(explicitOutcome.status, 'noop')
  assert.equal(startupCaptureCount, 1, 'Explicit sync must capture local workspace')

  // 9. Account deletion removes ALL SQL rows cleanly
  const del = await call('/auth/account', {
    method: 'DELETE',
    token,
    body: { currentPassword: 'StrongPassword123!' },
  })
  assert.equal(del.status, 200)
  assert.equal(pg.tables.accounts.size, 0)
  assert.equal(pg.tables.chunks.size, 0)
  assert.equal(pg.tables.reviews.size, 0)
})

test('edgeone-pg-kv enforces atomic onlyIfNew via PostgreSQL INSERT and pg-client supports count + insert', async () => {
  const { createPostgresKvStore } = await import('../../cloud-functions/_shared/storage/edgeone-pg-kv.js')
  const seen = []
  const fakeFetch = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body })
    if (init.method === 'GET' && init.headers.Prefer === 'count=exact') {
      if (url.includes('owner_id=eq.u2')) {
        // Simulate gateway stripping Content-Range header: fallback to data.length
        return new Response(JSON.stringify([{ chunk_id: 'a' }, { chunk_id: 'b' }, { chunk_id: 'c' }]), { status: 200 })
      }
      return new Response(JSON.stringify([{ chunk_id: 'a' }]), { status: 200, headers: { 'content-range': '0-0/202' } })
    }
    if (init.method === 'POST' && init.headers.Prefer === 'return=minimal') {
      if (seen.filter(s => s.method === 'POST').length > 1) {
        return new Response(JSON.stringify({ code: '23505', message: 'duplicate key' }), { status: 409 })
      }
      return new Response('', { status: 201 })
    }
    return new Response('[]', { status: 200 })
  }
  const realClient = createEdgeOnePgClient({ url: 'https://pg.example', secretKey: 'secret-k', fetchImpl: fakeFetch })
  const cnt = await realClient.count('qwerty_sync_chunks', { select: 'chunk_id', owner_id: 'eq.u1', limit: '500' })
  assert.equal(cnt, 202)
  assert.equal(seen[0].method, 'GET')
  assert.equal(seen[0].headers.Prefer, 'count=exact')
  const cntFallback = await realClient.count('qwerty_sync_chunks', { select: 'chunk_id', owner_id: 'eq.u2', limit: '500' })
  assert.equal(cntFallback, 3)

  await realClient.insert('qwerty_kv', [{ key: 'k1', kind: 'json', json_val: { a: 1 } }])
  assert.equal(seen[2].headers.Prefer, 'return=minimal')
  await assert.rejects(
    () => realClient.insert('qwerty_kv', [{ key: 'k1', kind: 'json', json_val: { a: 2 } }]),
    err => err.status === 409 && err.code === '23505',
  )

  const pg = createMockPgClient()
  const kv = createPostgresKvStore(pg)
  await kv.setJSON('unique-k', { v: 1 }, { onlyIfNew: true })
  await assert.rejects(() => kv.setJSON('unique-k', { v: 2 }, { onlyIfNew: true }), err => err.status === 409)
  assert.deepEqual(await kv.get('unique-k', { type: 'json' }), { v: 1 })
  await kv.setJSON('unique-k', { v: 3 })
  assert.deepEqual(await kv.get('unique-k', { type: 'json' }), { v: 3 })
  await kv.set('unique-bin', new Uint8Array([1, 2, 3]), { onlyIfNew: true })
  await assert.rejects(() => kv.set('unique-bin', new Uint8Array([4, 5]), { onlyIfNew: true }), err => err.status === 409)

  // Paginated list({ paginate: false, limit, cursor }) required by /api/admin/overview & /api/feedback
  for (let i = 0; i < 12; i++) {
    await kv.setJSON(`accounts/p-${String(i).padStart(2, '0')}/identity.json`, { i })
  }
  const p1 = await kv.list({ prefix: 'accounts/', paginate: false, limit: 5 })
  assert.equal(p1.blobs.length, 5)
  assert.equal(p1.cursor, 'pg-offset:5')
  const p2 = await kv.list({ prefix: 'accounts/', paginate: false, limit: 5, cursor: p1.cursor })
  assert.equal(p2.blobs.length, 5)
  assert.equal(p2.cursor, 'pg-offset:10')
  const p3 = await kv.list({ prefix: 'accounts/', paginate: false, limit: 5, cursor: p2.cursor })
  assert.equal(p3.blobs.length, 2)
  assert.equal(p3.cursor, undefined)
  await assert.rejects(() => kv.list({ prefix: 'accounts/', paginate: false, limit: 5, cursor: 'bad-cursor' }))
  const full = await kv.list({ prefix: 'accounts/' })
  assert.equal(full.blobs.length, 12)
})

test('PostgreSQL keepalive endpoint & EdgeOne daily cron prevent 7-day free-tier pause and prune stale stages', async () => {
  const { readFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  const edgeoneConfig = JSON.parse(readFileSync(join(process.cwd(), 'edgeone.json'), 'utf8'))
  const keepaliveSchedule = edgeoneConfig.schedules?.find(s => s.name === 'pg-daily-keepalive')
  assert.deepEqual(keepaliveSchedule, {
    name: 'pg-daily-keepalive',
    cron: '0 4 * * *',
    path: '/api/cron/keepalive',
    method: 'GET',
    timezone: 'Asia/Shanghai',
  })

  const queries = []
  const deletions = []
  const healthyPg = {
    async select(table, params) {
      queries.push({ table, params })
      return [{ key: 'secret-internal-key-must-never-leak' }]
    },
    async del(table, filters) {
      deletions.push({ table, filters })
      return []
    },
    async rpc() { return [] },
  }
  const resGet = await onRequest({
    request: new Request('https://q.smhe.cn/api/cron/keepalive', { method: 'GET' }),
    env: { branch: 'master' },
    clientIp: '203.0.113.11',
    pgClient: healthyPg,
  })
  assert.equal(resGet.status, 200)
  const bodyGet = await resGet.json()
  assert.equal(bodyGet.ok, true)
  assert.equal(bodyGet.database, 'postgres')
  assert.equal(bodyGet.keepalive, true)
  assert.equal(bodyGet.stageCleanup, 'ok')
  assert.equal(JSON.stringify(bodyGet).includes('secret-internal-key'), false)
  assert.equal(queries.length, 1)
  assert.equal(queries[0].table, 'qwerty_kv')
  assert.deepEqual(queries[0].params, { select: 'key', limit: 1 })
  assert.equal(deletions.length, 2)
  assert.deepEqual(deletions.map(d => d.table).sort(), ['qwerty_sync_stage_chunks', 'qwerty_sync_stage_reviews'])
  assert.ok(deletions.every(d => String(d.filters.created_at).startsWith('lt.')))

  const resHealthDb = await onRequest({
    request: new Request('https://q.smhe.cn/api/health?db=1', { method: 'GET' }),
    env: { branch: 'master' },
    clientIp: '203.0.113.11',
    pgClient: healthyPg,
  })
  assert.equal(resHealthDb.status, 200)
  const bodyHealthDb = await resHealthDb.json()
  assert.equal(bodyHealthDb.ok, true)
  assert.ok(bodyHealthDb.capabilities.includes('sql-keepalive-v1'))
  assert.equal(bodyHealthDb.databaseProbe?.ok, true)
  assert.equal(bodyHealthDb.databaseProbe?.keepalive, true)
  assert.equal(queries.length, 2)
  assert.equal(deletions.length, 2, '/api/health?db=1 must remain strictly read-only')

  const failingPg = {
    async select() {
      throw new Error('upstream postgres secret url https://internal.example')
    },
    async rpc() { return [] },
  }
  const resFail = await onRequest({
    request: new Request('https://q.smhe.cn/api/cron/keepalive', { method: 'POST' }),
    env: { branch: 'master' },
    clientIp: '203.0.113.11',
    pgClient: failingPg,
  })
  assert.equal(resFail.status, 503)
  const bodyFail = await resFail.json()
  assert.equal(bodyFail.ok, false)
  assert.equal(bodyFail.error, 'database_unavailable')
  assert.equal(JSON.stringify(bodyFail).includes('internal.example'), false)
})

test('SQL storageSummary counts SQL tables cleanly and idle deletion invokes SQL account erasure hook', async () => {
  const { createSqlSyncService } = await import('../../cloud-functions/_shared/sql-sync.js')
  const { createIdleAccounts } = await import('../../cloud-functions/_shared/idle-accounts.js')
  const pg = createMockPgClient()
  pg.tables.accounts.set('u1', { owner_id: 'u1', revision: 1 })
  pg.tables.chunks.set('u1|wordRecords|c1', { owner_id: 'u1', table_name: 'wordRecords', chunk_id: 'c1' })
  pg.tables.reviews.set('u1|cet4|apple', { owner_id: 'u1', dict: 'cet4', word: 'apple' })
  const svc = createSqlSyncService(pg)
  const summary = await svc.storageSummary()
  assert.deepEqual(summary, {
    storageBackend: 'postgres',
    sqlAccounts: 1,
    sqlChunks: 1,
    sqlReviewStates: 1,
  })
  const erased = []
  const nowMs = Date.parse('2026-12-26T00:00:00Z')
  const objects = new Map()
  const store = {
    async get(k) { return structuredClone(objects.get(k) ?? null) },
    async setJSON(k, v) { objects.set(k, structuredClone(v)) },
    async delete(k) { objects.delete(k) },
    async list({ prefix }) {
      return { blobs: [...objects.keys()].filter(k => k.startsWith(prefix)).sort().map(key => ({ key })) }
    },
  }
  const uid = 'b'.repeat(32)
  const hash = 'c'.repeat(64)
  objects.set(`accounts/${hash}/identity.json`, {
    userId: uid,
    username: 'old_student',
    normalizedUsername: 'old_student',
    usernameHash: hash,
    status: 'active',
    createdAt: '2025-01-01T00:00:00Z',
  })
  objects.set(`maintenance/idle/v1/${uid}/fence.json`, {
    phase: 'draining',
    createdAt: nowMs - 2 * 86400000,
    userId: uid,
  })
  const idle = createIdleAccounts({
    store,
    adminUserId: 'a'.repeat(32),
    startAt: '2025-01-01T00:00:00Z',
    execute: true,
    clock: () => nowMs,
    onDeleteAccount: async id => { erased.push(id) },
  })
  const runRes = await idle.run({ dryRun: false, limit: 5 })
  assert.equal(runRes.results[0]?.action, 'deleted')
  assert.deepEqual(erased, [uid])
})

test('incremental wordRecords cache produces bit-for-bit identical V4 fingerprint, skips full capture() on Block push, and yields to compaction', async () => {
  const pg = createMockPgClient()
  const v4 = await bundleTs('src/sync/workspace-v4.ts')
  const execMod = await bundleTs('src/sync/sql-sync-executor.ts')
  const cacheMod = await bundleTs('src/sync/sql-word-cache.ts')
  const codec = await bundleTs('src/sync/sql-sync-codec.ts')

  const call = async (path, { method = 'GET', token, body } = {}) => {
    const headers = { Accept: 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const req = new Request('https://t.smhe.cn/api' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const res = await onRequest({ request: req, env: { branch: 'etest' }, clientIp: '203.0.113.22', pgClient: pg })
    const data = await res.json()
    return { status: res.status, data }
  }

  const reg = await call('/auth/register', {
    method: 'POST',
    body: { username: 'sql_inc_fast', password: 'StrongPassword123!', deviceId: 'dev-fast' },
  })
  assert.equal(reg.status, 201)
  const token = reg.data.token
  const accountId = reg.data.user.userId

  const words1 = Array.from({ length: 500 }, (_, i) => ({
    id: i + 1,
    attemptId: `22222222-2222-4222-8222-${String(i + 1).padStart(12, '0')}`,
    word: 'word-' + (i % 60),
    dict: 'cet4',
    chapter: Math.floor(i / 20),
    timeStamp: 1800000000 + i,
    timing: [110, 95, 130],
    wrongCount: i % 5 === 0 ? 1 : 0,
    mistakes: i % 5 === 0 ? { 0: ['x'] } : {},
  }))
  const reviews1 = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1,
    dict: 'cet4',
    word: 'word-' + i,
    nextReviewAt: 1800100000 + i * 60,
    lastReviewedAt: 1800000000 + i,
    reviewCount: 2,
    stability: 4.5,
    difficulty: 5.1,
  }))
  let localSnap = makeSnapshot(accountId, words1, reviews1, 4)
  let savedSqlState = null
  let savedV2Baseline = null
  let savedWordCache = null
  let fullCaptureCalls = 0
  let incCaptureCalls = 0

  const makePort = (newWordsRef) => ({
    accountId,
    registryGeneration: 1,
    assertQuiescentOwner: async () => {},
    flush: async () => {},
    capture: async () => {
      fullCaptureCalls++
      return structuredClone(localSnap)
    },
    readState: async () => structuredClone(savedSqlState),
    saveState: async s => { savedSqlState = { ...structuredClone(s), version: 1, syncedAt: new Date().toISOString() } },
    readWordCache: async () => structuredClone(savedWordCache),
    saveWordCache: async c => { savedWordCache = structuredClone(c) },
    captureIncremental: async wordCache => {
      incCaptureCalls++
      const partial = structuredClone(localSnap)
      const wt = partial.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords')
      wt.rows = []
      const res = await cacheMod.assembleIncrementalFingerprint({
        accountId,
        partialSnapshot: partial,
        wordCache,
        exportedNewWordRows: structuredClone(newWordsRef()),
        totalWordCount: localSnap.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows.length,
      })
      if (!res) return null
      return {
        partialSnapshot: partial,
        newWordRows: structuredClone(newWordsRef()),
        totalWordCount: localSnap.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows.length,
        logicalFingerprint: res.logicalFingerprint,
        nextWordCache: res.nextWordCache,
      }
    },
    readV2Baseline: async () => structuredClone(savedV2Baseline),
    compareAndSwapV2Baseline: async (_e, n) => { savedV2Baseline = structuredClone(n) },
    getMeta: async () => (await call('/sync/sql/meta', { token })).data,
    stage: async input => (await call('/sync/sql/stage', { method: 'POST', token, body: input })).data,
    commit: async input => (await call('/sync/sql/commit', { method: 'POST', token, body: input })).data,
    pull: async sinceSeq => (await call(`/sync/sql/pull?sinceSeq=${sinceSeq}&chunkLimit=50&reviewLimit=400`, { token })).data,
    saveSource: async () => {},
    journal: { pending: null, read: async () => null, stage: async () => {}, finalize: async () => {} },
    automaticMerge: { build: async (_l, r) => r, archive: async () => {} },
  })

  // 1. Initial full push seeds savedWordCache
  const initRes = await execMod.executeSqlSyncV1(makePort(() => []))
  assert.equal(initRes.status, 'pushed')
  assert.equal(fullCaptureCalls, 1)
  assert.ok(savedWordCache && savedWordCache.wordCount === 500 && savedWordCache.maxWordId === 500)

  // 2. Append 25 new words + update 3 review states + advance chapter (Block / Daily Completion)
  const new25 = Array.from({ length: 25 }, (_, i) => ({
    id: 501 + i,
    attemptId: `33333333-3333-4333-8333-${String(i + 1).padStart(12, '0')}`,
    word: 'block-word-' + i,
    dict: 'cet4',
    chapter: 5,
    timeStamp: 1800050000 + i,
    timing: [88, 92, 105],
    wrongCount: i % 3 === 0 ? 1 : 0,
    mistakes: i % 3 === 0 ? { 1: ['z'] } : {},
  }))
  const reviews2 = reviews1.map((r, idx) => idx < 3 ? { ...r, reviewCount: r.reviewCount + 1, lastReviewedAt: 1800050099 } : r)
  localSnap = makeSnapshot(accountId, [...words1, ...new25], reviews2, 5)
  const expectedFullFp = await v4.workspaceFingerprintV4(localSnap)

  // Execute sync -> MUST use incremental fast-push (0 full capture() calls!)
  const fastPush = await execMod.executeSqlSyncV1(makePort(() => new25))
  assert.equal(fastPush.status, 'pushed')
  assert.equal(fullCaptureCalls, 1, 'Incremental Block/Daily push must NOT call full capture()')
  assert.equal(incCaptureCalls, 1)
  assert.equal(savedSqlState.logicalFingerprint, expectedFullFp, 'Incremental fingerprint must match full V4 fingerprint bit-for-bit!')
  assert.equal(savedWordCache.wordCount, 525)
  assert.equal(savedWordCache.maxWordId, 525)

  // 3. Verify a fresh second device pulling from SQL reassembles all 525 words with exact matching V4 fingerprint!
  const pulled = (await call('/sync/sql/pull?sinceSeq=0&chunkLimit=50&reviewLimit=400', { token })).data
  const reassembled = await codec.assembleWorkspaceFromSqlPull({
    accountId,
    logicalFingerprint: pulled.logicalFingerprint,
    navigation: pulled.navigation,
    settings: pulled.settings,
    learnRuntime: pulled.learnRuntime,
    databaseMeta: pulled.databaseMeta,
    chunks: pulled.chunks,
    reviewStates: pulled.reviewStates,
    baseSnapshot: null,
  })
  assert.equal(await v4.workspaceFingerprintV4(reassembled), expectedFullFp)
  const reassembledWords = reassembled.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows
  assert.equal(reassembledWords.length, 525)

  // 4. When cloud chunks exceed compaction threshold, incremental push yields cleanly to full capture + atomic replaceAll compaction!
  for (let i = 0; i < 125; i++) {
    pg.tables.chunks.set(`${accountId}|wordRecords|frag-inc-${i}`, {
      owner_id: accountId,
      table_name: 'wordRecords',
      chunk_id: `frag-inc-${i}`,
      seq: 1,
      record_count: 0,
      payload_gz: '',
      payload_sha256: '0'.repeat(64),
    })
  }
  const compactRes = await execMod.executeSqlSyncV1(makePort(() => []))
  assert.equal(compactRes.status, 'noop')
  assert.equal(fullCaptureCalls, 2, 'Compaction must yield to full capture() + replaceAll repack')
  const metaAfter = (await call('/sync/sql/meta', { token })).data
  assert.ok(metaAfter.chunkCount <= 5)
})

test('SQL pull caps oversized server page requests and adaptively splits truncated dense pages', async () => {
  const pg = createMockPgClient()
  const call = async (path, { method = 'GET', token, body } = {}) => {
    const headers = { Accept: 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const req = new Request('https://t.smhe.cn/api' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const res = await onRequest({ request: req, env: { branch: 'etest' }, clientIp: '203.0.113.23', pgClient: pg })
    const data = await res.json()
    return { status: res.status, data }
  }
  const reg = await call('/auth/register', {
    method: 'POST',
    body: { username: 'sql_pull_adapt_1', password: 'pull-adapt-password', deviceId: 'dev-adapt' },
  })
  assert.equal(reg.status, 201)
  const { token, user: { userId } } = reg.data

  const codec = await bundleTs('src/sync/sql-sync-codec.ts')
  const pullApi = await bundleTs('src/sync/sql-sync-api.ts')

  // Seed 26 chunks (2 tiny aux chunks + 24 dense ~70KB wordRecords chunks) and 520 reviewWordStates
  const auxChunks = [
    await codec.compressSqlChunk('achievementEvents', [{ eventId: 'ev-1', occurredAt: 1 }]),
    await codec.compressSqlChunk('chapterRecords', [{ id: 1, chapterRecordId: 'ch-1', dict: 'cet4', chapter: 0, timeStamp: 1 }]),
  ]
  const denseChunks = []
  for (let i = 0; i < 24; i++) {
    const rows = Array.from({ length: 40 }, (_, r) => ({
      id: i * 40 + r + 1,
      attemptId: `44444444-4444-4444-8444-${String(i * 40 + r + 1).padStart(12, '0')}`,
      word: `w-${i}-${r}`,
      dict: 'cet4',
      chapter: i,
      timeStamp: 1800000000 + i * 40 + r,
      timing: Array.from({ length: 120 }, (_, k) => ((i * 31 + r * 17 + k * 13) % 250) + 50),
      wrongCount: 0,
      mistakes: {},
    }))
    denseChunks.push(await codec.compressSqlChunk('wordRecords', rows))
  }
  const allSeedChunks = [...auxChunks, ...denseChunks]
  const allSeedReviews = Array.from({ length: 520 }, (_, i) => ({
    dict: 'cet4',
    word: `rev-${String(i).padStart(4, '0')}`,
    nextReviewAt: 1800100000 + i,
    lastReviewedAt: 1800000000 + i,
    reviewCount: 2,
    payload: { id: i + 1, dict: 'cet4', word: `rev-${String(i).padStart(4, '0')}`, reviewCount: 2, nextReviewAt: 1800100000 + i, lastReviewedAt: 1800000000 + i },
  }))

  const reqId = 'adapt-seed-0001'
  for (let i = 0; i < allSeedChunks.length; i += 10) {
    const st = await call('/sync/sql/stage', { method: 'POST', token, body: { requestId: reqId, chunks: allSeedChunks.slice(i, i + 10) } })
    assert.equal(st.status, 200)
  }
  for (let i = 0; i < allSeedReviews.length; i += 200) {
    const st = await call('/sync/sql/stage', { method: 'POST', token, body: { requestId: reqId, reviewStates: allSeedReviews.slice(i, i + 200) } })
    assert.equal(st.status, 200)
  }
  const commit = await call('/sync/sql/commit', {
    method: 'POST',
    token,
    body: {
      requestId: reqId,
      baseRevision: 0,
      logicalFingerprint: 'd'.repeat(64),
      navigation: { currentDict: 'cet4', currentChapter: 0 },
      settings: { version: 1, values: {} },
      learnRuntime: { dailySessions: {} },
      databaseMeta: { formatName: 'dexie', formatVersion: 1, databaseName: 'RecordDB', databaseVersion: 6, tables: [], tableMeta: {} },
      wordRecordCount: 960,
      inlineChunks: [],
      reviewStates: [],
      replaceAll: true,
    },
  })
  assert.equal(commit.status, 200)

  // 1. Server caps legacy stale clients asking for chunkLimit=50&reviewLimit=400 to safe bounds (<=10 chunks, <=250 reviews)
  const capped = await call('/sync/sql/pull?sinceSeq=0&chunkOffset=0&reviewOffset=0&chunkLimit=50&reviewLimit=400', { token })
  assert.equal(capped.status, 200)
  assert.equal(capped.data.chunks.length, 10)
  assert.equal(capped.data.hasMoreChunks, true)
  assert.equal(capped.data.nextChunkOffset, 10)
  assert.equal(capped.data.reviewStates.length, 250)
  assert.equal(capped.data.hasMoreReviews, true)
  assert.equal(capped.data.nextReviewOffset, 250)

  // 2. Client pullAllSqlSyncDelta recovers seamlessly even if EdgeOne truncates HTTP 200 responses
  //    whenever chunkLimit > 2 (simulating the ~1.85 MB stream cutoff on dense compacted chunks!)
  const origFetch = globalThis.fetch
  const origDeploy = globalThis.REACT_APP_DEPLOY_ENV
  let simulatedTruncations = 0
  let maxObservedChunkLimit = 0
  globalThis.REACT_APP_DEPLOY_ENV = 'production'
  globalThis.fetch = async (url, init) => {
    const parsed = new URL(String(url), 'https://q.smhe.cn')
    const cLim = Number(parsed.searchParams.get('chunkLimit') || 0)
    const cOff = Number(parsed.searchParams.get('chunkOffset') || 0)
    if (cOff < 1_000_000 && cLim > maxObservedChunkLimit) maxObservedChunkLimit = cLim
    if (cOff >= 4 && cOff < 1_000_000 && cLim > 2) {
      simulatedTruncations++
      // Simulate EdgeOne mid-JSON truncation with HTTP 200
      return new Response('{"ok":true,"chunks":[{"tableName":"wordRecords","pay', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    const r = await call(parsed.pathname.replace(/^\/api/, '') + parsed.search, {
      method: init?.method || 'GET',
      token,
    })
    return new Response(JSON.stringify(r.data), {
      status: r.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  try {
    const pulled = await pullApi.pullAllSqlSyncDelta(token, 0)
    assert.equal(pulled.hasData, true)
    assert.equal(pulled.revision, 1)
    assert.equal(pulled.chunks.length, allSeedChunks.length, 'Adaptive parallel pull + half-split must recover every chunk')
    assert.equal(pulled.reviewStates.length, allSeedReviews.length, 'Adaptive parallel pull must recover every review state')
    assert.ok(simulatedTruncations > 0, 'Test must exercise recursive half-splitting on truncated responses')
    assert.ok(maxObservedChunkLimit <= 8, `Expected bounded client chunkLimit <= 8, saw ${maxObservedChunkLimit}`)
    const pulledChunkIds = new Set(pulled.chunks.map(c => `${c.tableName}:${c.chunkId}`))
    assert.equal(pulledChunkIds.size, allSeedChunks.length, 'No duplicate or missing chunks after adaptive split')
    const pulledReviewKeys = new Set(pulled.reviewStates.map(r => `${r.dict}:${r.word}`))
    assert.equal(pulledReviewKeys.size, allSeedReviews.length, 'No duplicate or missing reviews after parallel pull')
  } finally {
    globalThis.fetch = origFetch
    globalThis.REACT_APP_DEPLOY_ENV = origDeploy
  }

  // 3. Revision advance mid-pull fails fast with 409 stale_pull_revision (no inconsistent assembly)
  let reqCount = 0
  globalThis.REACT_APP_DEPLOY_ENV = 'production'
  globalThis.fetch = async (url, init) => {
    reqCount++
    const parsed = new URL(String(url), 'https://q.smhe.cn')
    if (reqCount >= 2) {
      const head = pg.tables.accounts.get(userId)
      head.revision = 2
    }
    const r = await call(parsed.pathname.replace(/^\/api/, '') + parsed.search, {
      method: init?.method || 'GET',
      token,
    })
    return new Response(JSON.stringify(r.data), {
      status: r.status,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  try {
    await assert.rejects(
      () => pullApi.pullAllSqlSyncDelta(token, 0),
      err => err && err.status === 409 && err.code === 'stale_pull_revision',
    )
  } finally {
    globalThis.fetch = origFetch
    globalThis.REACT_APP_DEPLOY_ENV = origDeploy
  }
})

test('two-PC incremental direct-apply SQL pull catches up with 0 full captures / 0 reloads and fails closed on deletions, conflicts, or apply errors', async () => {
  const pg = createMockPgClient()
  const v4 = await bundleTs('src/sync/workspace-v4.ts')
  const execMod = await bundleTs('src/sync/sql-sync-executor.ts')
  const cacheMod = await bundleTs('src/sync/sql-word-cache.ts')

  const call = async (path, { method = 'GET', token, body } = {}) => {
    const headers = { Accept: 'application/json' }
    if (token) headers.Authorization = 'Bearer ' + token
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    const req = new Request('https://t.smhe.cn/api' + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const res = await onRequest({ request: req, env: { branch: 'etest' }, clientIp: '203.0.113.24', pgClient: pg })
    const data = await res.json()
    return { status: res.status, data }
  }

  const reg = await call('/auth/register', {
    method: 'POST',
    body: { username: 'sql_two_pc_pull', password: 'StrongPassword123!', deviceId: 'pc-1' },
  })
  assert.equal(reg.status, 201)
  const token = reg.data.token
  const accountId = reg.data.user.userId

  const makeWords = (startId, count, prefix = 'w') =>
    Array.from({ length: count }, (_, i) => ({
      id: startId + i,
      attemptId: `77777777-7777-4777-8777-${String(startId + i).padStart(12, '0')}`,
      word: `${prefix}-${(startId + i) % 80}`,
      dict: 'cet4',
      chapter: Math.floor((startId + i - 1) / 20),
      timeStamp: 1800000000 + startId + i,
      timing: [100, 90, 110],
      wrongCount: (startId + i) % 7 === 0 ? 1 : 0,
      mistakes: (startId + i) % 7 === 0 ? { 0: ['q'] } : {},
    }))

  const makeReviews = (count) =>
    Array.from({ length: count }, (_, i) => ({
      id: i + 1,
      dict: 'cet4',
      word: `w-${i}`,
      nextReviewAt: 1800100000 + i * 60,
      lastReviewedAt: 1800000000 + i,
      reviewCount: 2,
      stability: 4.5,
      difficulty: 5.1,
    }))

  // Helper simulating a full PC device with local RecordDB + wordCache + incremental pull applier
  const createPc = (initialSnap) => {
    const dev = {
      snap: structuredClone(initialSnap),
      sqlState: null,
      v2Baseline: null,
      wordCache: null,
      fullCaptures: 0,
      incCaptures: 0,
      directApplies: 0,
      journalStages: 0,
      mergeBuilds: 0,
      failNextDirectApply: false,
    }
    const port = {
      accountId,
      registryGeneration: 1,
      assertQuiescentOwner: async () => {},
      flush: async () => {},
      capture: async () => {
        dev.fullCaptures++
        return structuredClone(dev.snap)
      },
      readState: async () => structuredClone(dev.sqlState),
      saveState: async s => { dev.sqlState = { ...structuredClone(s), version: 1, syncedAt: new Date().toISOString() } },
      readWordCache: async () => structuredClone(dev.wordCache),
      saveWordCache: async c => { dev.wordCache = structuredClone(c) },
      captureIncremental: async wordCache => {
        dev.incCaptures++
        const allWords = dev.snap.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows
        if (allWords.length < wordCache.wordCount) return null
        const newRows = wordCache.wordCount > 0
          ? allWords.filter(r => r.id > wordCache.maxWordId)
          : allWords
        if (allWords.length !== wordCache.wordCount + newRows.length) return null
        const partial = structuredClone(dev.snap)
        partial.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows = []
        const assembled = await cacheMod.assembleIncrementalFingerprint({
          accountId,
          partialSnapshot: partial,
          wordCache,
          exportedNewWordRows: structuredClone(newRows),
          totalWordCount: allWords.length,
        })
        if (!assembled) return null
        return {
          partialSnapshot: partial,
          newWordRows: structuredClone(newRows),
          totalWordCount: allWords.length,
          logicalFingerprint: assembled.logicalFingerprint,
          nextWordCache: assembled.nextWordCache,
        }
      },
      applyIncrementalPull: async (plan, previousWordCache, expectedFingerprint) => {
        dev.directApplies++
        if (dev.failNextDirectApply) {
          dev.failNextDirectApply = false
          // Simulate a partial/corrupted local write before post-write verification fails!
          dev.snap.workspaceData.navigation.currentChapter = 999
          throw new Error('Incremental SQL pull post-write verification mismatch')
        }
        assert.equal(plan.logicalFingerprint, expectedFingerprint)
        const existingWords = dev.snap.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows
        assert.equal(existingWords.length, previousWordCache.wordCount)
        const patchWords = plan.patchDatabase.data.data.find(t => t.tableName === 'wordRecords').rows
        const combinedWords = [...existingWords, ...structuredClone(patchWords)]
        assert.equal(combinedWords.length, plan.totalWordCount)
        const nextDb = structuredClone(plan.patchDatabase)
        nextDb.data.tables.find(t => t.name === 'wordRecords').rowCount = combinedWords.length
        nextDb.data.data.find(t => t.tableName === 'wordRecords').rows = combinedWords
        dev.snap = v4.createWorkspaceV4(
          {
            database: nextDb,
            learnRuntime: structuredClone(plan.learnRuntime),
            settings: structuredClone(plan.settings),
            navigation: structuredClone(plan.navigation),
          },
          { createdAt: new Date().toISOString(), source: { kind: 'account', accountId } },
        )
        assert.equal(await v4.workspaceFingerprintV4(dev.snap), expectedFingerprint)
      },
      readV2Baseline: async () => structuredClone(dev.v2Baseline),
      compareAndSwapV2Baseline: async (_e, n) => { dev.v2Baseline = structuredClone(n) },
      getMeta: async () => (await call('/sync/sql/meta', { token })).data,
      stage: async input => (await call('/sync/sql/stage', { method: 'POST', token, body: input })).data,
      commit: async input => (await call('/sync/sql/commit', { method: 'POST', token, body: input })).data,
      pull: async sinceSeq => (await call(`/sync/sql/pull?sinceSeq=${sinceSeq}&chunkLimit=50&reviewLimit=400`, { token })).data,
      saveSource: async () => {},
      journal: {
        pending: null,
        read: async () => null,
        stage: async entry => {
          dev.journalStages++
          dev.snap = structuredClone(entry.snapshot)
          dev.v2Baseline = {
            accountId,
            baseRevision: entry.revision,
            logicalFingerprint: entry.fingerprint,
            navigation: structuredClone(entry.snapshot.workspaceData.navigation),
          }
        },
        finalize: async () => {},
      },
      automaticMerge: {
        build: async (local, remote) => {
          dev.mergeBuilds++
          const mergedWords = new Map()
          for (const src of [remote, local]) {
            for (const r of src.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows) {
              mergedWords.set(r.attemptId, structuredClone(r))
            }
          }
          const rows = Array.from(mergedWords.values()).sort((a, b) => a.timeStamp - b.timeStamp)
            .map((r, idx) => ({ ...r, id: idx + 1 }))
          return makeSnapshot(
            accountId,
            rows,
            structuredClone(remote.workspaceData.database.data.data.find(t => t.tableName === 'reviewWordStates').rows),
            Math.max(local.workspaceData.navigation.currentChapter, remote.workspaceData.navigation.currentChapter),
          )
        },
        archive: async () => {},
      },
    }
    return { dev, port }
  }

  const baseWords = makeWords(1, 300)
  const baseReviews = makeReviews(15)
  const pc1 = createPc(makeSnapshot(accountId, baseWords, baseReviews, 3))
  const pc2 = createPc(makeSnapshot(accountId, [], [], 0))

  // 1. PC 1 initial push (rev 1), PC 2 initial blank restore (rev 1) -> seeds wordCache on both PCs
  const r1 = await execMod.executeSqlSyncV1(pc1.port)
  assert.equal(r1.status, 'pushed')
  assert.equal(r1.revision, 1)
  const r2Init = await execMod.executeSqlSyncV1(pc2.port)
  assert.equal(r2Init.status, 'pull-reload-required')
  assert.equal(pc2.dev.wordCache?.wordCount, 300)
  assert.equal(pc2.dev.wordCache?.maxWordId, 300)

  const pc2FullCapturesBefore = pc2.dev.fullCaptures
  const pc2JournalStagesBefore = pc2.dev.journalStages

  // 2. PC 1 studies 5 new words + updates 2 review states + advances chapter -> pushes rev 2 via fast-push
  const pc1Words2 = [...baseWords, ...makeWords(301, 5, 'pc1')]
  const pc1Reviews2 = baseReviews.map((r, i) => i < 2 ? { ...r, reviewCount: r.reviewCount + 1, lastReviewedAt: 1800050100 } : r)
  pc1.dev.snap = makeSnapshot(accountId, pc1Words2, pc1Reviews2, 4)
  const push2 = await execMod.executeSqlSyncV1(pc1.port)
  assert.equal(push2.status, 'pushed')
  assert.equal(push2.revision, 2)
  assert.equal(pc1.dev.fullCaptures, 1, 'PC 1 fast-push must use 0 additional full captures')

  // 3. PC 2 opens with startup=true -> MUST direct-apply via status='pulled' with 0 full captures & 0 journal stages!
  const pull2 = await execMod.executeSqlSyncV1(pc2.port, { startup: true })
  assert.equal(pull2.status, 'pulled')
  assert.equal(pull2.revision, 2)
  assert.equal(pc2.dev.fullCaptures, pc2FullCapturesBefore, 'PC 2 fast-pull must NOT run full capture()')
  assert.equal(pc2.dev.journalStages, pc2JournalStagesBefore, 'PC 2 fast-pull must NOT stage a pull journal or reload')
  assert.equal(pc2.dev.directApplies, 1)
  assert.equal(await v4.workspaceFingerprintV4(pc2.dev.snap), await v4.workspaceFingerprintV4(pc1.dev.snap))
  assert.equal(pc2.dev.wordCache?.wordCount, 305)
  assert.equal(pc2.dev.wordCache?.maxWordId, 305)
  assert.equal(pc2.dev.snap.workspaceData.navigation.currentChapter, 4)

  // 4. PC 2 now types 2 new words -> fast-push to rev 3 STILL uses 0 full captures (proves updated wordCache & index!)
  const pc2Words3 = [...pc1Words2, ...makeWords(306, 2, 'pc2')]
  pc2.dev.snap = makeSnapshot(accountId, pc2Words3, pc1Reviews2, 5)
  const push3 = await execMod.executeSqlSyncV1(pc2.port)
  assert.equal(push3.status, 'pushed')
  assert.equal(push3.revision, 3)
  assert.equal(pc2.dev.fullCaptures, pc2FullCapturesBefore, 'PC 2 subsequent fast-push after fast-pull must use 0 full captures')

  // 5. PC 1 catches up with PC 2 (rev 3) via direct-apply pull, then PC 2 makes a review/navigation-only edit (0 new words -> rev 4)
  const pull3Pc1 = await execMod.executeSqlSyncV1(pc1.port, { startup: true })
  assert.equal(pull3Pc1.status, 'pulled')
  assert.equal(pull3Pc1.revision, 3)
  assert.equal(pc1.dev.fullCaptures, 1)

  const pc2Reviews4 = pc1Reviews2.map((r, i) => i === 3 ? { ...r, reviewCount: 9, lastReviewedAt: 1800090000 } : r)
  pc2.dev.snap = makeSnapshot(accountId, pc2Words3, pc2Reviews4, 6)
  const push4 = await execMod.executeSqlSyncV1(pc2.port)
  assert.equal(push4.status, 'pushed')
  assert.equal(push4.revision, 4)

  const pull4Pc1 = await execMod.executeSqlSyncV1(pc1.port, { startup: true })
  assert.equal(pull4Pc1.status, 'pulled')
  assert.equal(pull4Pc1.revision, 4)
  assert.equal(pc1.dev.fullCaptures, 1, 'Zero-new-word delta (review/navigation-only) must also direct-apply with 0 full captures')
  assert.equal(pc1.dev.snap.workspaceData.navigation.currentChapter, 6)
  assert.equal(await v4.workspaceFingerprintV4(pc1.dev.snap), await v4.workspaceFingerprintV4(pc2.dev.snap))

  // 6. Fail-closed recovery: if applyIncrementalPull throws after partial mutation, executor stages verified full pull (NEVER conflict merge!)
  const pc1Words5 = [...pc2Words3, ...makeWords(308, 2, 'pc1b')]
  pc1.dev.snap = makeSnapshot(accountId, pc1Words5, pc2Reviews4, 7)
  const push5 = await execMod.executeSqlSyncV1(pc1.port)
  assert.equal(push5.status, 'pushed')
  assert.equal(push5.revision, 5)

  pc2.dev.failNextDirectApply = true
  const pull5Recover = await execMod.executeSqlSyncV1(pc2.port, { startup: true })
  assert.equal(pull5Recover.status, 'pull-reload-required')
  assert.equal(pull5Recover.revision, 5)
  assert.equal(pull5Recover.automaticMerge, undefined, 'Direct-apply error on unchanged local must recover via full pull, NOT conflict merge')
  assert.equal(pc2.dev.mergeBuilds, 0)
  assert.equal(await v4.workspaceFingerprintV4(pc2.dev.snap), await v4.workspaceFingerprintV4(pc1.dev.snap))

  // 7. Deletion on PC 1 (replaceAll) -> PC 2 falls back cleanly to full journaled pull
  const pc1Words6 = pc1Words5.slice(0, 300)
  pc1.dev.snap = makeSnapshot(accountId, pc1Words6, pc2Reviews4, 7)
  const push6 = await execMod.executeSqlSyncV1(pc1.port)
  assert.equal(push6.status, 'pushed')
  assert.equal(push6.revision, 6)

  const pull6Delete = await execMod.executeSqlSyncV1(pc2.port, { startup: true })
  assert.equal(pull6Delete.status, 'pull-reload-required')
  assert.equal(pull6Delete.revision, 6)
  assert.equal(pc2.dev.snap.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows.length, 300)
  assert.equal(await v4.workspaceFingerprintV4(pc2.dev.snap), await v4.workspaceFingerprintV4(pc1.dev.snap))

  // 8. Dual-PC concurrent offline edits -> PC 2 MUST NOT overwrite its local edit; falls back to lossless automaticMerge
  const pc1Words7 = [...pc1Words6, ...makeWords(301, 1, 'pc1c')]
  pc1.dev.snap = makeSnapshot(accountId, pc1Words7, pc2Reviews4, 8)
  const push7 = await execMod.executeSqlSyncV1(pc1.port)
  assert.equal(push7.status, 'pushed')
  assert.equal(push7.revision, 7)

  const pc2LocalWord = {
    id: 301,
    attemptId: '99999999-9999-4999-8999-000000000301',
    word: 'pc2-offline-word',
    dict: 'cet4',
    chapter: 9,
    timeStamp: 1800099999,
    timing: [120],
    wrongCount: 0,
    mistakes: {},
  }
  pc2.dev.snap = makeSnapshot(accountId, [...pc1Words6, pc2LocalWord], pc2Reviews4, 9)
  const directAppliesBeforeConflict = pc2.dev.directApplies
  const mergeRes = await execMod.executeSqlSyncV1(pc2.port, { startup: true })
  assert.equal(mergeRes.status, 'pull-reload-required')
  assert.equal(mergeRes.automaticMerge, true)
  assert.equal(mergeRes.revision, 8)
  assert.equal(pc2.dev.directApplies, directAppliesBeforeConflict, 'Divergent local edits must bypass direct-apply completely')
  assert.equal(pc2.dev.mergeBuilds, 1)
  const mergedWords = pc2.dev.snap.workspaceData.database.data.data.find(t => t.tableName === 'wordRecords').rows
  assert.equal(mergedWords.length, 302, 'Lossless conflict merge must preserve both PC 1 and PC 2 offline words')
  assert.ok(mergedWords.some(r => r.word === 'pc2-offline-word'))
})
