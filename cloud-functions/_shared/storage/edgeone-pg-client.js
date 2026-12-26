/* eslint-env node */
/**
 * Zero-dependency EdgeOne Makers PostgreSQL Data API (PostgREST) client.
 * Matches @edgeone/makers-pg wire protocol using server-side MY_PG_SECRET_KEY
 * only. Never expose MY_PG_SECRET_KEY or Data API URLs to client responses.
 */
const RETRY_DELAYS_MS = [0, 120, 350]
const RETRYABLE_HTTP = new Set([502, 503, 504])

export function isPostgresBackendActive(env) {
  if (!env || typeof env !== 'object') return false
  // Owner deployment policy: activate bound MY_PG on authorized EdgeOne
  // staging (etest) and production (master) deployments when credentials are bound.
  return (
    (env.branch === 'etest' || env.branch === 'master') &&
    typeof env.MY_PG_URL === 'string' &&
    env.MY_PG_URL.trim().length > 0 &&
    typeof env.MY_PG_SECRET_KEY === 'string' &&
    env.MY_PG_SECRET_KEY.trim().length > 0
  )
}

function normalizeBaseUrl(rawUrl) {
  let url = String(rawUrl || '').trim().replace(/\/+$/, '')
  url = url.replace(/\/rest\/v1$/i, '').replace(/\/+$/, '')
  if (!url) throw new Error('PostgreSQL Data API URL is required')
  return url
}

export class EdgeOnePgError extends Error {
  constructor(message, { status = 500, code = 'DATABASE_ERROR' } = {}) {
    super(message)
    this.name = 'EdgeOnePgError'
    this.status = status
    this.code = code
  }
}

export function createEdgeOnePgClient({
  url,
  secretKey,
  fetchImpl = globalThis.fetch,
  timeoutMs = 20000,
}) {
  const baseUrl = normalizeBaseUrl(url)
  const key = String(secretKey || '').trim()
  if (!key) throw new Error('PostgreSQL secret key is required')
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required')

  async function request(method, path, { query, body, prefer, retryable = false, returnHeaders = false } = {}) {
    const qs = query && [...query.entries()].length ? `?${query.toString()}` : ''
    const target = `${baseUrl}${path}${qs}`
    const headers = {
      apikey: key,
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
    }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (prefer) headers.Prefer = prefer

    const attempts = retryable ? RETRY_DELAYS_MS : [0]
    let lastError = null

    for (const delay of attempts) {
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay))
      let response
      try {
        response = await fetchImpl(target, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        })
      } catch (error) {
        lastError = new EdgeOnePgError('PostgreSQL Data API request failed', {
          status: 503,
          code: 'DATABASE_UNAVAILABLE',
        })
        if (!retryable) throw lastError
        continue
      }

      const text = await response.text()
      let parsed = null
      if (text) {
        try { parsed = JSON.parse(text) } catch { parsed = { message: text.slice(0, 200) } }
      }

      if (!response.ok) {
        const code =
          (parsed && typeof parsed === 'object' && parsed.code) ||
          (response.status === 401 ? 'API_KEY_INVALID' :
            response.status === 403 ? 'DATABASE_PERMISSION_DENIED' :
              response.status === 404 ? 'RESOURCE_NOT_EXPOSED' :
                response.status === 409 ? 'UNIQUE_VIOLATION' :
                  response.status === 429 ? 'RATE_LIMIT_EXCEEDED' :
                    response.status >= 500 ? 'DATABASE_UNAVAILABLE' : 'DATABASE_ERROR')
        const message =
          (parsed && typeof parsed === 'object' && (parsed.message || parsed.error)) ||
          `PostgreSQL HTTP ${response.status}`
        lastError = new EdgeOnePgError(String(message), { status: response.status, code: String(code) })
        if (retryable && RETRYABLE_HTTP.has(response.status)) continue
        throw lastError
      }

      return returnHeaders ? { data: parsed, headers: response.headers } : parsed
    }

    throw lastError || new EdgeOnePgError('PostgreSQL Data API unavailable', { status: 503, code: 'DATABASE_UNAVAILABLE' })
  }

  return Object.freeze({
    select(table, params = {}, { retryable = true } = {}) {
      const query = new URLSearchParams()
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) query.append(k, String(v))
      }
      return request('GET', `/rest/v1/${encodeURIComponent(table)}`, { query, retryable })
    },

    async count(table, params = {}, { retryable = true } = {}) {
      const query = new URLSearchParams()
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) query.append(k, String(v))
      }
      const { data, headers } = await request('GET', `/rest/v1/${encodeURIComponent(table)}`, {
        query,
        prefer: 'count=exact',
        retryable,
        returnHeaders: true,
      })
      const contentRange = headers?.get?.('content-range') || ''
      const match = /\/(\d+)$/.exec(contentRange)
      if (match) return Number(match[1])
      return Array.isArray(data) ? data.length : null
    },

    insert(table, rows, { returning = 'minimal', retryable = false } = {}) {
      return request('POST', `/rest/v1/${encodeURIComponent(table)}`, {
        body: rows,
        prefer: `return=${returning}`,
        retryable,
      })
    },

    upsert(table, rows, { onConflict, returning = 'minimal', retryable = true } = {}) {
      const query = new URLSearchParams()
      if (onConflict) query.set('on_conflict', onConflict)
      const prefer = `resolution=merge-duplicates,return=${returning}`
      return request('POST', `/rest/v1/${encodeURIComponent(table)}`, {
        query,
        body: rows,
        prefer,
        retryable,
      })
    },

    del(table, filters = {}, { retryable = true } = {}) {
      const query = new URLSearchParams()
      for (const [k, v] of Object.entries(filters)) {
        if (v !== undefined && v !== null) query.append(k, String(v))
      }
      if (![...query.entries()].length) {
        throw new Error('PostgreSQL delete requires at least one filter')
      }
      return request('DELETE', `/rest/v1/${encodeURIComponent(table)}`, {
        query,
        prefer: 'return=minimal',
        retryable,
      })
    },

    rpc(fnName, params = {}, { retryable = false } = {}) {
      return request('POST', `/rest/v1/rpc/${encodeURIComponent(fnName)}`, {
        body: params,
        retryable,
      })
    },
  })
}
