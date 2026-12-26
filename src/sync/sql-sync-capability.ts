/**
 * Leaf capability probe for PostgreSQL incremental sync (sql-sync-v1).
 * Kept dependency-free so workspace bootstrap and pre-mount guards never
 * transitively pull full API/policy modules into isolated startup unit tests.
 */
let cachedSupport: boolean | null = null

export async function supportsSqlSyncV1(forceRefresh = false): Promise<boolean> {
  if (!forceRefresh && cachedSupport !== null) return cachedSupport
  if (import.meta.env.VITE_QWERTY_SYNC_DISABLED === 'true' || REACT_APP_DEPLOY_ENV === 'pages') {
    cachedSupport = false
    return false
  }
  if (typeof fetch !== 'function') {
    cachedSupport = false
    return false
  }
  const abort = typeof AbortController === 'function' ? new AbortController() : null
  const timer = abort ? setTimeout(() => abort.abort(), 10000) : null
  try {
    const response = await fetch('/api/health', {
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: abort?.signal,
    })
    if (!response.ok) {
      cachedSupport = false
      return false
    }
    const health = (await response.json()) as { ok?: boolean; capabilities?: string[] }
    cachedSupport = Boolean(health?.ok && Array.isArray(health.capabilities) && health.capabilities.includes('sql-sync-v1'))
  } catch {
    cachedSupport = false
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
  return cachedSupport
}
