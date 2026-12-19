import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import { ConnectedAgents } from './ConnectedAgents'

// Retain hook state while exercising the component's real handlers and rendered output.
const hooks = vi.hoisted(() => ({
  states: [] as unknown[], cursor: 0,
  effect: undefined as undefined | (() => void | (() => void)),
}))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = initial
    return [hooks.states[index], (value: unknown) => { hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value }]
  },
  useRef: (current: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = { current }
    return hooks.states[index]
  },
  useCallback: (callback: unknown) => callback,
  useLayoutEffect: (effect: () => void) => { effect() },
  useEffect: (effect: typeof hooks.effect) => { hooks.effect = effect },
}))

type Props = { children?: ReactNode; onClick?: () => void; disabled?: boolean; role?: string; 'aria-busy'?: boolean; 'aria-label'?: string }
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as ReactElement<Props>
  return [element, ...nodes(element.props.children)]
}
function render(token = 'token') {
  hooks.cursor = 0
  return nodes(ConnectedAgents({ accessToken: token }))
}
function names() {
  return render().filter(node => node.type === 'strong').map(node => node.props.children)
}
function error() {
  return render().find(node => node.props.role === 'alert')?.props.children
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
const agent = { id: 'grant-123', clientName: 'Test agent' }
const response = (grants: unknown[], status = 200) => new Response(JSON.stringify({ grants }), { status })
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(async () => {
  hooks.states = []
  fetchMock = vi.fn().mockResolvedValue(response([agent]))
  vi.stubGlobal('fetch', fetchMock)
  render()
  hooks.effect!()
  await vi.waitFor(() => expect(names()).toEqual(['Test agent']))
})
afterEach(() => vi.unstubAllGlobals())

it.each(['populated', 'empty', 'http error', 'invalid body', 'rejection'])('gates the initial empty state for a %s response', async outcome => {
  hooks.states = []
  const pending = deferred<Response>()
  fetchMock.mockReturnValueOnce(pending.promise)
  const hasEmptyMessage = () => render().some(node => node.props.children === 'No connected agents.')

  expect(hasEmptyMessage()).toBe(false)
  expect(render()[0].props['aria-busy']).toBe(true)
  hooks.effect!()
  expect(hasEmptyMessage()).toBe(false)
  expect(render()[0].props['aria-busy']).toBe(true)

  if (outcome === 'rejection') pending.reject(new Error('Offline'))
  else if (outcome === 'invalid body') pending.resolve(new Response('{}'))
  else pending.resolve(response(outcome === 'populated' ? [agent] : [], outcome === 'http error' ? 500 : 200))

  await vi.waitFor(() => expect(render()[0].props['aria-busy']).toBe(false))
  expect(hasEmptyMessage()).toBe(outcome === 'empty')
  expect(names()).toEqual(outcome === 'populated' ? ['Test agent'] : [])
  expect(error()).toBe(['http error', 'invalid body', 'rejection'].includes(outcome)
    ? 'Could not load connected agents.' : undefined)
})

it.each(['offline', 'stalled error body'])('retries a failed initial list request without revoking any agent (%s)', async failure => {
  hooks.states = []
  fetchMock.mockClear()
  let cancelled = false
  if (failure === 'offline') fetchMock.mockRejectedValueOnce(new Error('Offline'))
  else fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
    cancel() { cancelled = true },
  }), { status: 502 }))
  render()
  hooks.effect!()

  await vi.waitFor(() => expect(error()).toBe('Could not load connected agents.'))
  if (failure === 'stalled error body') expect(cancelled).toBe(true)
  expect(names()).toEqual([])
  const retry = render().find(node => node.props.children === 'Retry')
  expect(retry?.props.onClick).toBeDefined()

  fetchMock.mockResolvedValueOnce(response([agent]))
  retry!.props.onClick!()

  await vi.waitFor(() => {
    expect(error()).toBeUndefined()
    expect(names()).toEqual(['Test agent'])
    const revoke = render().find(node => node.props.children === 'Revoke')
    expect(revoke?.props.onClick).toBeDefined()
    expect(revoke?.props.disabled).toBe(false)
  })
  expect(fetchMock).toHaveBeenCalledTimes(2)
  expect(fetchMock.mock.calls).toEqual(Array.from({ length: 2 }, () => [
    expect.stringMatching(/\/grants$/),
    { headers: { Authorization: 'Bearer token' }, signal: expect.any(AbortSignal) },
  ]))
})

it.each(['success', 'http error', 'rejection'])('ignores a token-refresh read returning %s after revocation reconciliation', async outcome => {
  const stale = deferred<Response>()
  fetchMock.mockReturnValueOnce(stale.promise)
  render('refreshed-token')
  hooks.effect!()
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fetchMock.mockResolvedValueOnce(response([]))
  render('refreshed-token').find(node => node.props.onClick)!.props.onClick!()
  await vi.waitFor(() => expect(names()).toEqual([]))
  if (outcome === 'rejection') stale.reject(new Error('Offline'))
  else stale.resolve(response([agent], outcome === 'http error' ? 500 : 200))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(names()).toEqual([])
  expect(error()).toBeUndefined()
  expect(fetchMock).toHaveBeenCalledTimes(4)
})

it('reloads with the refreshed token when revocation finishes after token rotation', async () => {
  const revoke = deferred<Response>()
  const refreshRead = deferred<Response>()
  fetchMock.mockReturnValueOnce(revoke.promise)
  render().find(node => node.props.onClick)!.props.onClick!()

  fetchMock.mockReturnValueOnce(refreshRead.promise)
  render('refreshed-token')
  hooks.effect!()
  fetchMock.mockImplementationOnce((_url, init: RequestInit) => {
    const authorized = new Headers(init.headers).get('Authorization') === 'Bearer refreshed-token'
    return Promise.resolve(response([], authorized ? 200 : 401))
  })
  revoke.resolve(new Response(null, { status: 204 }))
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
  expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/grants$/), {
    headers: { Authorization: 'Bearer refreshed-token' },
    signal: expect.any(AbortSignal),
  })

  refreshRead.resolve(response([agent]))
  await new Promise(resolve => setTimeout(resolve, 0))
  const view = render('refreshed-token')
  expect(view.some(node => node.props.children === 'No connected agents.')).toBe(true)
  expect(view.some(node => node.type === 'strong' || node.props.role === 'alert')).toBe(false)
})

it('keeps a newer token-refresh read when the revoke follow-up read rejects', async () => {
  const followUp = deferred<Response>()
  const fresh = deferred<Response>()
  const newlyConnected = { id: 'grant-456', clientName: 'New agent' }
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fetchMock.mockReturnValueOnce(followUp.promise)
  render().find(node => node.props.onClick)!.props.onClick!()
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))

  fetchMock.mockReturnValueOnce(fresh.promise)
  render('refreshed-token')
  hooks.effect!()
  expect(fetchMock).toHaveBeenCalledTimes(4)

  followUp.reject(new Error('Offline'))
  await new Promise(resolve => setTimeout(resolve, 0))
  fresh.resolve(response([newlyConnected]))
  await vi.waitFor(() => {
    const view = render('refreshed-token')
    expect(view.filter(node => node.type === 'strong').map(node => node.props.children)).toEqual(['New agent'])
    expect(view.find(node => node.props.role === 'alert')).toBeUndefined()
  })
})

it('allows another revoke while the previous follow-up list is pending', async () => {
  const other = { id: 'grant-456', clientName: 'Other agent' }
  fetchMock.mockResolvedValueOnce(response([agent, other]))
  render()
  hooks.effect!()
  await vi.waitFor(() => expect(names()).toEqual(['Test agent', 'Other agent']))

  const firstRefresh = deferred<Response>()
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fetchMock.mockReturnValueOnce(firstRefresh.promise)
  render().find(node => node.props.children === 'Revoke')!.props.onClick!()
  await vi.waitFor(() => expect(names()).toEqual(['Other agent']))

  const secondRevoke = render().find(node => node.props.children === 'Revoke')!
  expect(secondRevoke.props.disabled).toBe(false)
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fetchMock.mockResolvedValueOnce(response([]))
  secondRevoke.props.onClick!()
  await vi.waitFor(() => expect(names()).toEqual([]))
  expect(fetchMock).toHaveBeenCalledTimes(6)
  expect(fetchMock).toHaveBeenNthCalledWith(5, expect.stringMatching(/\/grants\/revoke$/), expect.objectContaining({
    method: 'POST', body: JSON.stringify({ grantId: other.id }),
  }))

  firstRefresh.resolve(response([other]))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(names()).toEqual([])
  expect(error()).toBeUndefined()
})

it('keeps pending reads while revocation is in progress', async () => {
  const stale = deferred<Response>()
  const revoke = deferred<Response>()
  fetchMock.mockReturnValueOnce(stale.promise)
  render('refreshed-token')
  hooks.effect!()
  fetchMock.mockReturnValueOnce(revoke.promise)
  render().find(node => node.props.onClick)!.props.onClick!()
  stale.resolve(response([{ ...agent, clientName: 'Updated name' }]))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(names()).toEqual(['Updated name'])
  revoke.resolve(new Response(null, { status: 500 }))
  await vi.waitFor(() => expect(error()).toBe('Could not revoke that agent.'))
  expect(render().find(node => node.props.onClick)!.props.disabled).toBe(false)
})

it('keeps the latest token-refresh result when reads finish out of order', async () => {
  const stale = deferred<Response>()
  fetchMock.mockReturnValueOnce(stale.promise)
  render('token-2')
  hooks.effect!()
  fetchMock.mockResolvedValueOnce(response([]))
  render('token-3')
  hooks.effect!()
  await vi.waitFor(() => expect(names()).toEqual([]))
  stale.resolve(response([agent]))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(names()).toEqual([])
})

it.each([204, 503])('reconciles the displayed agents after revoke returns %i', async status => {
  const other = { id: 'grant-456', clientName: 'Other agent' }
  fetchMock.mockResolvedValueOnce(response([agent, other]))
  render()
  hooks.effect!()
  await vi.waitFor(() => expect(names()).toEqual(['Test agent', 'Other agent']))

  fetchMock.mockResolvedValueOnce(new Response(null, { status }))
  if (status === 204) fetchMock.mockResolvedValueOnce(response([], 503))
  render().find(node => node.props.onClick)!.props.onClick!()

  await vi.waitFor(() => expect(error()).toBe(status === 204
    ? 'Could not load connected agents.' : 'Could not revoke that agent.'))
  expect(names()).toEqual(status === 204 ? ['Other agent'] : ['Test agent', 'Other agent'])
  expect(fetchMock).toHaveBeenCalledTimes(status === 204 ? 4 : 3)
})

it.each(['http error', 'rejection'])('keeps the refreshed agent list alongside a revoke %s', async outcome => {
  const revoke = deferred<Response>()
  const fresh = deferred<Response>()
  const newlyConnected = { id: 'grant-456', clientName: 'New agent' }
  fetchMock.mockReturnValueOnce(revoke.promise)
  render().find(node => node.props.onClick)!.props.onClick!()

  fetchMock.mockReturnValueOnce(fresh.promise)
  render('refreshed-token')
  hooks.effect!()

  const revokeError = outcome === 'http error'
    ? 'Could not revoke that agent.' : 'Could not reach the agent connector.'
  if (outcome === 'http error') revoke.resolve(new Response(null, { status: 503 }))
  else {
    fetchMock.mockResolvedValueOnce(response([agent, newlyConnected]))
    revoke.reject(new Error('Offline'))
  }
  await vi.waitFor(() => expect(render('refreshed-token').find(node => node.props.role === 'alert')?.props.children).toBe(revokeError))

  fresh.resolve(response(outcome === 'rejection' ? [agent] : [agent, newlyConnected]))
  if (outcome === 'rejection') {
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/grants$/), {
      headers: { Authorization: 'Bearer refreshed-token' },
      signal: expect.any(AbortSignal),
    })
  }
  await vi.waitFor(() => {
    const view = render('refreshed-token')
    expect(view.filter(node => node.type === 'strong').map(node => node.props.children)).toEqual(['Test agent', 'New agent'])
    expect(view.find(node => node.props.role === 'alert')?.props.children).toBe(revokeError)
    expect(view.filter(node => node.props.onClick).every(node => !node.props.disabled)).toBe(true)
  })
  expect(fetchMock).toHaveBeenCalledTimes(outcome === 'rejection' ? 4 : 3)
})

it.each([502, 504])('reconciles a revoke after gateway response %i', async status => {
  const other = { id: 'grant-456', clientName: 'Other agent' }
  fetchMock.mockResolvedValueOnce(response([agent, other]))
  render()
  hooks.effect!()
  await vi.waitFor(() => expect(names()).toEqual(['Test agent', 'Other agent']))
  fetchMock.mockClear()

  const followUp = deferred<Response>()
  fetchMock.mockResolvedValueOnce(new Response(null, { status }))
  fetchMock.mockReturnValueOnce(followUp.promise)
  render().find(node => node.props.children === 'Revoke')!.props.onClick!()

  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  expect(error()).toBe('Could not revoke that agent.')
  expect(fetchMock.mock.calls).toEqual([
    [expect.stringMatching(/\/grants\/revoke$/), expect.objectContaining({
      method: 'POST', body: JSON.stringify({ grantId: agent.id }),
    })],
    [expect.stringMatching(/\/grants$/), { headers: { Authorization: 'Bearer token' }, signal: expect.any(AbortSignal) }],
  ])

  followUp.resolve(response([other]))
  await vi.waitFor(() => {
    expect(names()).toEqual(['Other agent'])
    expect(error()).toBeUndefined()
  })
  expect(fetchMock).toHaveBeenCalledTimes(2)
})

it.each(['absent', 'present', 'failed'])('reconciles a lost revoke response without token rotation (%s)', async outcome => {
  const other = { id: 'grant-456', clientName: 'Other agent' }
  fetchMock.mockResolvedValueOnce(response([agent, other]))
  render()
  hooks.effect!()
  await vi.waitFor(() => expect(names()).toEqual(['Test agent', 'Other agent']))

  const followUp = deferred<Response>()
  fetchMock.mockRejectedValueOnce(new Error('Response lost'))
  fetchMock.mockReturnValueOnce(followUp.promise)
  render().find(node => node.props.children === 'Revoke')!.props.onClick!()
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4))
  expect(names()).toEqual(['Test agent', 'Other agent'])
  expect(error()).toBe('Could not reach the agent connector.')
  expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/grants$/), {
    headers: { Authorization: 'Bearer token' },
    signal: expect.any(AbortSignal),
  })

  if (outcome === 'failed') followUp.reject(new Error('Offline'))
  else followUp.resolve(response(outcome === 'absent' ? [other] : [agent, other]))
  await new Promise(resolve => setTimeout(resolve, 0))
  const view = render()
  expect(names()).toEqual(outcome === 'absent' ? ['Other agent'] : ['Test agent', 'Other agent'])
  expect(view.filter(node => node.props.children === 'Revoke').map(node => node.props['aria-label']))
    .toEqual(outcome === 'absent' ? [expect.stringContaining('Other agent')] : [expect.stringContaining('Test agent'), expect.stringContaining('Other agent')])
  expect(view.filter(node => node.props.role === 'alert').map(node => node.props.children)).toEqual(
    outcome === 'absent' ? [] : outcome === 'failed'
      ? ['Could not load connected agents.', 'Could not reach the agent connector.']
      : ['Could not reach the agent connector.'],
  )
  expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'POST')).toEqual([
    [expect.stringMatching(/\/grants\/revoke$/), expect.objectContaining({ body: JSON.stringify({ grantId: agent.id }) })],
  ])
})

it.each([
  { grants: [] },
  { grants: [agent] },
  { grants: [{ id: 'grant-456', clientName: 'Other agent' }] },
])('reconciles a lost revoke response against a successful token-refresh list (%j)', async ({ grants }) => {
  fetchMock.mockRejectedValueOnce(new Error('Response lost'))
  fetchMock.mockResolvedValueOnce(response([agent]))
  render().find(node => node.props.onClick)!.props.onClick!()
  await vi.waitFor(() => expect(error()).toBe('Could not reach the agent connector.'))

  fetchMock.mockResolvedValueOnce(response(grants))
  render('refreshed-token')
  hooks.effect!()

  await vi.waitFor(() => {
    const view = render('refreshed-token')
    expect(view.filter(node => node.type === 'strong').map(node => node.props.children))
      .toEqual(grants.map(grant => grant.clientName))
    expect(view.some(node => node.props.children === 'No connected agents.')).toBe(grants.length === 0)
    expect(view.find(node => node.props.role === 'alert')?.props.children)
      .toBe(grants.some(grant => grant.id === agent.id) ? 'Could not reach the agent connector.' : undefined)
  })
})

it.each(['http error', 'rejection'])('suppresses a late revoke %s after refresh confirms the grant is gone', async outcome => {
  const revoke = deferred<Response>()
  const other = { id: 'grant-456', clientName: 'Other agent' }
  fetchMock.mockReturnValueOnce(revoke.promise)
  render().find(node => node.props.onClick)!.props.onClick!()

  fetchMock.mockResolvedValueOnce(response([other]))
  render('refreshed-token')
  hooks.effect!()
  await vi.waitFor(() => expect(names()).toEqual(['Other agent']))
  expect(render().find(node => node.props.onClick)!.props.disabled).toBe(true)

  if (outcome === 'http error') revoke.resolve(new Response(null, { status: 503 }))
  else revoke.reject(new Error('Offline'))

  await vi.waitFor(() => expect(render().find(node => node.props.onClick)!.props.disabled).toBe(false))
  expect(names()).toEqual(['Other agent'])
  expect(error()).toBeUndefined()
  expect(fetchMock).toHaveBeenCalledTimes(3)
})

it('distinguishes same-name connections by approval time and revokes the selected older grant', async () => {
  const older = { ...agent, redirectOrigin: 'https://example.com', createdAt: Date.parse('2026-11-20T10:15:00Z') / 1000 }
  const newer = { ...older, id: 'grant-456', createdAt: Date.parse('2026-11-21T12:30:00Z') / 1000 }
  const connection = (grant: typeof older) => `Connected ${new Date(grant.createdAt * 1000).toLocaleString()}`
  const label = (grant: typeof older) => `Revoke Test agent, returns to https://example.com, ${connection(grant)}`

  fetchMock.mockResolvedValueOnce(response([newer, older]))
  render()
  hooks.effect!()
  await vi.waitFor(() => {
    expect(render().filter(node => node.type === 'span').map(node => node.props.children))
      .toEqual(expect.arrayContaining([connection(newer), connection(older)]))
    expect(render().filter(node => node.props.children === 'Revoke').map(node => node.props['aria-label']))
      .toEqual([label(newer), label(older)])
  })

  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fetchMock.mockResolvedValueOnce(response([newer]))
  render().find(node => node.props['aria-label'] === label(older))!.props.onClick!()
  await vi.waitFor(() => {
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/grants\/revoke$/), expect.objectContaining({
      method: 'POST', body: JSON.stringify({ grantId: older.id }),
    }))
    expect(render().filter(node => node.props.children === 'Revoke').map(node => node.props['aria-label']))
      .toEqual([label(newer)])
  })
})

it('distinguishes otherwise identical approvals and revokes the selected second grant', async () => {
  const first = { ...agent, redirectOrigin: 'https://example.com', createdAt: Date.parse('2026-11-20T10:15:00Z') / 1000 }
  const second = { ...first, id: 'grant-456' }
  const connection = `Connected ${new Date(first.createdAt * 1000).toLocaleString()}`
  const label = `Revoke Test agent, returns to https://example.com, ${connection}`
  const revokeLabels = () => render().filter(node => node.props.children === 'Revoke').map(node => node.props['aria-label'])

  fetchMock.mockResolvedValueOnce(response([first, second]))
  render()
  hooks.effect!()
  await vi.waitFor(() => {
    expect(revokeLabels()).toEqual([`${label}, Approval 1`, `${label}, Approval 2`])
    expect(render().filter(node => node.type === 'span').map(node => node.props.children))
      .toEqual(expect.arrayContaining([`${connection} · Approval 1`, `${connection} · Approval 2`]))
  })

  fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }))
  fetchMock.mockResolvedValueOnce(response([first]))
  render().find(node => node.props['aria-label'] === `${label}, Approval 2`)!.props.onClick!()
  await vi.waitFor(() => {
    expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/grants\/revoke$/), expect.objectContaining({
      method: 'POST', body: JSON.stringify({ grantId: second.id }),
    }))
    expect(revokeLabels()).toEqual([label])
  })
})

it('renders distinct approval labels with linear grant ID reads', () => {
  const count = 256
  let idReads = 0
  hooks.states[0] = Array.from({ length: count }, (_, index) => ({
    ...agent,
    get id() {
      idReads++
      return `grant-${index}`
    },
    clientName: `Agent ${index}`,
    createdAt: 0,
  }))

  const labels = render().filter(node => node.props.children === 'Revoke').map(node => node.props['aria-label'])
  expect(labels).toEqual(Array.from({ length: count }, (_, index) =>
    `Revoke Agent ${index}, Connection date unknown`))
  expect(idReads).toBeLessThanOrEqual(count * 3)
})
