import type { GrantSummary, OAuthHelpers } from '@cloudflare/workers-oauth-provider'
import { displayName } from './consent'
import { retryGrantDeletion } from './grantState'
import { redirectOrigin } from './redirects'

const PAGE_SIZE = 100
const REVOCATION_CONCURRENCY = 4
const CLIENT_LOOKUP_CONCURRENCY = 4
/** Upper bound on KV list pages per pass so a corrupt cursor cannot loop forever. */
const MAX_PAGES = 100

export type GrantView = {
  id: string
  clientId: string
  clientName: string | null
  redirectOrigin: string | null
  createdAt: number
  expiresAt: number | null
}

export type CleanupReport = {
  revoked: number
  failed: number
  remaining: number
  complete: boolean
}

async function* listOwnedGrantPages(oauth: OAuthHelpers, userId: string): AsyncGenerator<GrantSummary[]> {
  let cursor: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await oauth.listUserGrants(userId, cursor ? { limit: PAGE_SIZE, cursor } : { limit: PAGE_SIZE })
    yield result.items.filter((grant) => grant.userId === userId)
    if (!result.cursor) return
    cursor = result.cursor
  }
  throw new Error('Grant listing did not terminate')
}

/** Walk every page of the provider's per-user grant index. */
export async function listAllUserGrants(oauth: OAuthHelpers, userId: string): Promise<GrantSummary[]> {
  const items: GrantSummary[] = []
  for await (const grants of listOwnedGrantPages(oauth, userId)) {
    items.push(...grants)
  }
  return items
}

export async function describeGrants(oauth: OAuthHelpers, grants: GrantSummary[]): Promise<GrantView[]> {
  const names = new Map<string, string | null>()
  // Only provider-issued opaque IDs can use the legacy lookup. URL lookups may contact the client.
  const legacyClients = grants.filter(({ metadata, clientId }) =>
    metadata?.clientName === undefined && /^[A-Za-z0-9_-]+$/.test(clientId))
  const clientIds = [...new Set(legacyClients.map((grant) => grant.clientId))]
  let next = 0
  await Promise.all(Array.from({ length: Math.min(CLIENT_LOOKUP_CONCURRENCY, clientIds.length) }, async () => {
    while (next < clientIds.length) {
      const clientId = clientIds[next++]
      try {
        const client = await oauth.lookupClient(clientId)
        names.set(clientId, displayName(client?.clientName))
      } catch {
        names.set(clientId, null)
      }
    }
  }))
  return grants
    .map((grant) => ({
      id: grant.id,
      clientId: grant.clientId,
      clientName: grant.metadata?.clientName === undefined
        ? names.get(grant.clientId) ?? null
        : displayName(grant.metadata.clientName),
      redirectOrigin: redirectOrigin(grant.redirectUri),
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt ?? null,
    }))
    .sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Revoke one grant only after confirming it is in this user's index.
 * `revokeGrant` keys on `{userId}:{grantId}` so a foreign grant id cannot
 * touch another user's data, but a miss is still not_found.
 */
export async function revokeUserGrant(
  oauth: OAuthHelpers,
  userId: string,
  grantId: string,
): Promise<'revoked' | 'not_found'> {
  for await (const grants of listOwnedGrantPages(oauth, userId)) {
    if (!grants.some((grant) => grant.id === grantId)) continue
    await oauth.revokeGrant(grantId, userId)
    return 'revoked'
  }
  return 'not_found'
}

/** List backing records, including grants hidden by durable revocation markers. */
async function listStoredUserGrantIds(kv: KVNamespace, userId: string): Promise<string[]> {
  const prefix = `grant:${userId}:`
  let cursor: string | undefined
  const ids: string[] = []
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await kv.list({ prefix, limit: PAGE_SIZE, cursor })
    ids.push(...result.keys.map(({ name }) => name.slice(prefix.length)))
    if (result.list_complete) return ids
    cursor = result.cursor
  }
  throw new Error('Grant record listing did not terminate')
}

/**
 * Revoke every grant the user holds. Each revocation is attempted even when a
 * sibling fails, then the index is re-read. `complete` is true only when
 * nothing failed and nothing remains.
 */
export async function cleanupUserGrants(oauth: OAuthHelpers, userId: string, env: Env): Promise<CleanupReport> {
  const grants = await listAllUserGrants(oauth, userId)
  const visibleIds = new Set(grants.map(({ id }) => id))
  const storedIds = await listStoredUserGrantIds(env.OAUTH_KV, userId)
  const ids = [...new Set([...visibleIds, ...storedIds])]
  let next = 0
  let failed = 0
  let revoked = 0
  await Promise.all(Array.from({ length: Math.min(REVOCATION_CONCURRENCY, ids.length) }, async () => {
    while (next < ids.length) {
      const id = ids[next++]
      try {
        if (visibleIds.has(id)) {
          await oauth.revokeGrant(id, userId)
          revoked += 1
        } else if (await retryGrantDeletion(env, userId, id)) {
          revoked += 1
        }
      } catch {
        failed += 1
      }
    }
  }))
  const visibleRemaining = (await listAllUserGrants(oauth, userId)).length
  const storedRemaining = (await listStoredUserGrantIds(env.OAUTH_KV, userId)).length
  const remaining = Math.max(visibleRemaining, storedRemaining)
  return { revoked, failed, remaining, complete: failed === 0 && remaining === 0 }
}
