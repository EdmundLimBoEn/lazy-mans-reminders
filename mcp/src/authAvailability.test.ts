import { afterEach, describe, expect, it, vi } from 'vitest'
import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { MCP_HOSTS } from './constants'
import { handlePublicRequest, resolveExternalPat } from './oauth'
import { verifySupabaseUserWith } from './supabaseUser'
import { hashSecret } from './token'
import type { TokenSecret } from './domain'

const tokenId = '11111111-1111-4111-8111-111111111111'
const env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'test-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service',
  WEB_ORIGINS: 'https://lmr.sillyapps.co',
  OAUTH_KV: { get: async () => null },
} as unknown as Env
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
})
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

const routes = [
  ['GET', '/consent'], ['POST', '/consent/deny'], ['POST', '/bind'],
  ['GET', '/grants'], ['POST', '/grants/revoke'], ['POST', '/account/grants/cleanup'],
]

describe('browser authentication availability', () => {
  it.each(routes)('%s %s preserves verification outages and rejected credentials', async (method, path) => {
    for (const status of [503, 500, 429, 400, 401, 403]) {
      const response = await handlePublicRequest(new Request(`https://lmr-mcp.edmundlim.systems${path}`, {
        method, headers: { Authorization: 'Bearer test-session', Origin: env.WEB_ORIGINS },
      }), env, {
        verifyUser: verifySupabaseUserWith(async () => json(status, { message: 'test failure' })),
        accountExists: vi.fn(),
      })
      expect(response.status).toBe(status === 401 || status === 403 ? 401 : 503)
      expect(await response.json()).toEqual({ error: status === 401 || status === 403 ? 'unauthorized' : 'account_lookup_unavailable' })
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(env.WEB_ORIGINS)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
    }
  })

  it('returns unauthorized for a revoked browser session', async () => {
    const revoked = json(403, { code: 'session_not_found', message: 'Session not found' })
    revoked.headers.set('X-Supabase-Api-Version', '2024-01-01')
    const response = await handlePublicRequest(new Request('https://lmr-mcp.edmundlim.systems/consent', {
      headers: { Authorization: 'Bearer test-session' },
    }), env, {
      verifyUser: verifySupabaseUserWith(async () => revoked),
      accountExists: vi.fn(),
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'unauthorized' })
  })

  it('returns a controlled response when the network fails', async () => {
    // Supabase logs fetch exceptions; suppress the synthetic failure in this test.
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const response = await handlePublicRequest(new Request('https://lmr-mcp.edmundlim.systems/consent', {
        headers: { Authorization: 'Bearer test-session' },
      }), env, {
        verifyUser: verifySupabaseUserWith(async () => { throw new TypeError('test network failure') }),
        accountExists: vi.fn(),
      })
      expect(response.status).toBe(503)
      expect(await response.json()).toEqual({ error: 'account_lookup_unavailable' })
    } finally { log.mockRestore() }
  })
})

describe('personal token authentication through the OAuth provider', () => {
  const accepted = vi.fn(async () => new Response('accepted'))
  const background: Promise<unknown>[] = []
  const provider = new OAuthProvider<Env>({
    apiRoute: '/mcp', apiHandler: { fetch: accepted },
    defaultHandler: { fetch: async () => new Response(null, { status: 404 }) },
    authorizeEndpoint: '/authorize', tokenEndpoint: '/token',
    resolveExternalToken: (input) => resolveExternalPat(input, (promise) => { background.push(promise) }),
  })
  const request = (host: string) => provider.fetch(new Request(`https://${host}/mcp`, {
    headers: { Authorization: `Bearer lmr_${tokenId}_test-secret` },
  }), env, { waitUntil: vi.fn() } as unknown as ExecutionContext)

  afterEach(async () => {
    await Promise.all(background.splice(0))
  })

  it.each(
    MCP_HOSTS.flatMap((host) => [204, 503].map((status) => [host, status] as const)),
  )('on %s authenticates before bookkeeping completes with status %s', async (host, status) => {
    const token_hash = await hashSecret('test-secret' as TokenSecret)
    let finish!: (response: Response) => void
    const pendingWrite = new Promise<Response>((resolve) => { finish = resolve })
    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => init?.method === 'PATCH'
      ? pendingWrite
      : json(200, { id: tokenId, user_id: tokenId, name: 'Test', token_hash, revoked_at: null }))
    vi.stubGlobal('fetch', fetch)
    let response: Response | undefined
    const pending = request(host).then((result) => { response = result })
    try {
      await vi.waitFor(() => expect(response?.status).toBe(200))
      expect(background).toHaveLength(1)
      expect(fetch.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true)
    } finally {
      finish(status === 204 ? new Response(null, { status }) : json(status, { message: 'test storage failure' }))
      await pending
      await Promise.all(background)
    }
  })

  it('coalesces last use without caching authentication or revocation', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = new Date('2026-12-01T12:00:00Z').getTime()
    vi.setSystemTime(start)
    const token_hash = await hashSecret('test-secret' as TokenSecret)
    let lastUsed: string | null = null
    let revokedAt: string | null = null
    let writes = 0
    let lookups = 0
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'PATCH') {
        lookups++
        return json(200, { id: tokenId, user_id: tokenId, name: 'Test', token_hash, revoked_at: revokedAt })
      }
      const params = new URL(String(input)).searchParams
      const cutoff = new Date(Date.now() - 60_000).toISOString()
      expect(params.get('id')).toBe(`eq.${tokenId}`)
      expect(params.get('revoked_at')).toBe('is.null')
      expect(params.get('or')).toBe(`(last_used_at.is.null,last_used_at.lte.${cutoff})`)
      if (!revokedAt && (lastUsed === null || lastUsed <= cutoff)) {
        lastUsed = JSON.parse(init.body as string).last_used_at
        writes++
      }
      return new Response(null, { status: 204 })
    })
    const authenticate = async () => {
      const response = await request(MCP_HOSTS[0])
      await Promise.all(background.splice(0))
      return response.status
    }

    expect(await Promise.all(Array.from({ length: 4 }, authenticate))).toEqual([200, 200, 200, 200])
    expect(writes).toBe(1)
    vi.setSystemTime(start + 59_999)
    expect(await authenticate()).toBe(200)
    expect(writes).toBe(1)
    vi.setSystemTime(start + 60_000)
    expect(await authenticate()).toBe(200)
    expect(writes).toBe(2)
    revokedAt = new Date().toISOString()
    expect(await authenticate()).toBe(401)
    expect(writes).toBe(2)
    expect(lookups).toBe(7)
  })

  it.each(
    MCP_HOSTS.flatMap((host) => ([503, 500, 429, 'network'] as const).map((failure) => [host, failure] as const)),
  )('on %s returns 503 for lookup failure %s, then permits retry', async (host, failure) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    accepted.mockClear()
    vi.stubGlobal('fetch', async () => {
      if (failure === 'network') throw new TypeError('test network failure')
      return json(failure as number, { message: 'test storage failure' })
    })
    const pending = request(host)
    await vi.runAllTimersAsync()
    const response = await pending
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' })
    expect(accepted).not.toHaveBeenCalled()

    const token_hash = await hashSecret('test-secret' as TokenSecret)
    vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => init?.method === 'PATCH'
      ? new Response(null, { status: 204 })
      : json(200, { id: tokenId, user_id: tokenId, name: 'Test', token_hash, revoked_at: null }))
    expect((await request(host)).status).toBe(200)
    expect(accepted).toHaveBeenCalledOnce()
  })

  it.each(
    MCP_HOSTS.flatMap((host) => (['missing', 'revoked', 'wrong-secret'] as const).map((kind) => [host, kind] as const)),
  )('on %s still rejects a %s token', async (host, kind) => {
    vi.stubGlobal('fetch', async () => json(200, kind === 'missing' ? null : {
      id: tokenId, user_id: tokenId, name: 'Test', token_hash: '00'.repeat(32),
      revoked_at: kind === 'revoked' ? '2026-01-01T00:00:00Z' : null,
    }))
    expect((await request(host)).status).toBe(401)
  })
})
