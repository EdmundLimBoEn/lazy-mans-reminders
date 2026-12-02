import { afterEach, expect, it, vi } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import { AgentAccess } from './Board'

const hooks = vi.hoisted(() => ({
  states: [] as unknown[], cursor: 0,
  effect: undefined as undefined | (() => void | (() => void)),
}))
const db = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }))
vi.mock('./supabase', () => ({ supabase: db }))
vi.mock('react', async original => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = initial
    return [hooks.states[index], (value: unknown) => {
      hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value
    }]
  },
  useRef: (current: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = { current }
    return hooks.states[index]
  },
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: typeof hooks.effect) => { hooks.effect = effect },
}))

type Props = {
  children?: ReactNode
  className?: string
  id?: string
  role?: string
  disabled?: boolean
  value?: string
  'aria-label'?: string
  onChange?: (event: { target: { value: string } }) => void
  onSubmit?: (event: { preventDefault(): void }) => Promise<void>
  onClick?: () => void
}
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as ReactElement<Props>
  return [element, ...nodes(element.props.children)]
}
function render() {
  hooks.cursor = 0
  return nodes(AgentAccess({ userId: 'user', accessToken: 'token' }))
}
function names() {
  return render().filter(node => node.type === 'strong').map(node => node.props.children)
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
type ListResult = { data: { id: string; name: string; created_at: string; last_used_at: null; revoked_at: null }[]; error: null }
const key = { id: 'k1', name: 'Cursor', created_at: '2026-01-01T00:00:00.000Z', last_used_at: null, revoked_at: null }
let lists: ReturnType<typeof deferred<ListResult>>[]

function mockFrom() {
  lists = []
  db.from.mockImplementation(() => {
    const pending = lists.shift()
    const result = pending?.promise ?? Promise.resolve({ data: [], error: null })
    const query = {
      select: () => query,
      eq: () => query,
      is: () => query,
      order: () => result,
    }
    return query
  })
}

afterEach(() => {
  db.rpc.mockReset()
  db.from.mockReset()
  hooks.states = []
  hooks.effect = undefined
})

it('ignores a stale list read after mint', async () => {
  mockFrom()
  const stale = deferred<ListResult>()
  lists.push(stale)
  render()
  hooks.effect!()

  render().find(node => node.props.id === 'agent-key-name')!.props.onChange!({ target: { value: 'Cursor' } })
  const minted = deferred<{ data: string; error: null }>()
  db.rpc.mockReturnValueOnce(minted.promise)
  render().find(node => node.props.className?.includes('agent-key-form'))!.props.onSubmit!({ preventDefault() {} })

  const refresh = deferred<ListResult>()
  lists.push(refresh)
  minted.resolve({ data: 'lmr_secret', error: null })
  refresh.resolve({ data: [key], error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor']))

  stale.resolve({ data: [], error: null })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(names()).toEqual(['Cursor'])
})

it.each([false, true])('restores existing keys after a failed mint supersedes the initial list (rejects: %s)', async rejects => {
  mockFrom()
  const initial = deferred<ListResult>()
  const refresh = deferred<ListResult>()
  lists.push(initial, refresh)
  render()
  hooks.effect!()

  render().find(node => node.props.id === 'agent-key-name')!.props.onChange!({ target: { value: 'Desktop' } })
  const response = deferred<{ data: null; error: { message: string } }>()
  db.rpc.mockReturnValueOnce(response.promise)
  const pending = render().find(node => node.props.className?.includes('agent-key-form'))!.props.onSubmit!({ preventDefault() {} })
  if (rejects) response.reject(new Error('mint failed'))
  else response.resolve({ data: null, error: { message: 'mint failed' } })
  await Promise.resolve()
  initial.resolve({ data: [key], error: null })
  refresh.resolve({ data: [key], error: null })
  await pending

  expect(db.from).toHaveBeenCalledTimes(2)
  expect(names()).toEqual([key.name])
  const tree = render()
  expect(tree.find(node => node.props.children === 'Revoke')?.props.disabled).toBe(false)
  expect(tree.find(node => node.props['aria-label'] === 'New agent token')).toBeUndefined()
  expect(alert()).toBe('mint failed')
  expect(db.rpc).toHaveBeenCalledExactlyOnceWith('mint_agent_token', { p_name: 'Desktop' })
})

it('preserves the mint error when the recovery list read fails', async () => {
  mockFrom()
  const initial = deferred<ListResult>()
  const refresh = deferred<ListResult>()
  lists.push(initial, refresh)
  render()
  hooks.effect!()
  db.rpc.mockResolvedValueOnce({ data: null, error: { message: 'mint failed' } })
  const pending = keyHandlers().mint()
  await Promise.resolve()
  initial.resolve({ data: [key], error: null })
  refresh.reject(new Error('refresh failed'))
  await pending

  expect(db.from).toHaveBeenCalledTimes(2)
  expect(alert()).toBe('mint failed')
  expect(render().some(node => node.props.children === 'refresh failed')).toBe(true)
  expect(createButton().disabled).toBe(true)
  expect(db.rpc).toHaveBeenCalledTimes(1)
})

function keyHandlers() {
  render().find(node => node.props.id === 'agent-key-name')!.props.onChange!({ target: { value: 'Cursor' } })
  const tree = render()
  const submit = tree.find(node => node.props.className?.includes('agent-key-form'))!.props.onSubmit!
  const revoke = tree.find(node => node.props.children === 'Revoke')?.props.onClick
  return { mint: () => submit({ preventDefault() {} }), revoke }
}

it('preserves the next key name and blocks mint until the previous key is acknowledged', async () => {
  mockFrom()
  const response = deferred<{ data: string; error: null }>()
  db.rpc.mockReturnValueOnce(response.promise)

  render().find(node => node.props.id === 'agent-key-name')!.props.onChange!({ target: { value: 'Laptop' } })
  const pending = render().find(node => node.props.className?.includes('agent-key-form'))!.props.onSubmit!({ preventDefault() {} })
  expect(db.rpc).toHaveBeenCalledWith('mint_agent_token', { p_name: 'Laptop' })

  const input = render().find(node => node.props.id === 'agent-key-name')!
  expect(input.props.disabled).not.toBe(true)
  input.props.onChange!({ target: { value: 'Desktop' } })
  response.resolve({ data: 'placeholder', error: null })
  await pending

  const tree = render()
  expect(tree.some(node => node.props.role === 'status')).toBe(true)
  expect(tree.find(node => node.props['aria-label'] === 'New agent token')!.props.value).toBe('placeholder')
  expect(tree.find(node => node.props.id === 'agent-key-name')!.props.value).toBe('Desktop')
  expect(tree.find(node => node.props.id === 'agent-key-name')!.props.disabled).not.toBe(true)
  expect(createButton().disabled).toBe(true)

  await tree.find(node => node.props.className?.includes('agent-key-form'))!.props.onSubmit!({ preventDefault() {} })
  expect(db.rpc).toHaveBeenCalledTimes(1)
  expect(render().find(node => node.props['aria-label'] === 'New agent token')!.props.value).toBe('placeholder')
  expect(render().find(node => node.props.id === 'agent-key-name')!.props.value).toBe('Desktop')

  render().find(node => node.props.children === 'I saved it')!.props.onClick!()
  expect(createButton().disabled).toBe(false)
  db.rpc.mockResolvedValueOnce({ data: 'second-placeholder', error: null })
  await render().find(node => node.props.className?.includes('agent-key-form'))!.props.onSubmit!({ preventDefault() {} })
  expect(db.rpc).toHaveBeenCalledTimes(2)
  expect(db.rpc).toHaveBeenLastCalledWith('mint_agent_token', { p_name: 'Desktop' })
  expect(render().find(node => node.props['aria-label'] === 'New agent token')!.props.value).toBe('second-placeholder')
})

it('serializes mutation RPCs and blocks mint through the list refresh', async () => {
  mockFrom()
  const initial = deferred<ListResult>()
  lists.push(initial)
  render()
  hooks.effect!()
  initial.resolve({ data: [key], error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor']))

  const { mint, revoke } = keyHandlers()
  const response = deferred<{ data: string; error: null }>()
  const refresh = deferred<ListResult>()
  lists.push(refresh)
  db.rpc.mockReturnValueOnce(response.promise)
  const pending = mint()
  await mint()
  revoke!()
  expect(db.rpc).toHaveBeenCalledTimes(1)
  expect(db.rpc).toHaveBeenCalledWith('mint_agent_token', { p_name: 'Cursor' })

  response.resolve({ data: 'placeholder', error: null })
  await Promise.resolve()
  await mint()
  expect(db.rpc).toHaveBeenCalledTimes(1)
  refresh.resolve({ data: [key], error: null })
  await pending

  render().find(node => node.props.children === 'I saved it')!.props.onClick!()

  const revokeResponse = deferred<{ error: { message: string } }>()
  db.rpc.mockReturnValueOnce(revokeResponse.promise)
  const next = keyHandlers()
  next.revoke!()
  next.revoke!()
  await next.mint()
  expect(db.rpc).toHaveBeenCalledTimes(2)
  expect(db.rpc).toHaveBeenLastCalledWith('revoke_agent_token', { p_id: key.id })
  revokeResponse.resolve({ error: { message: 'failed' } })
  await vi.waitFor(() => expect(createButton().disabled).toBe(false))

  db.rpc.mockResolvedValueOnce({ data: 'placeholder', error: null })
  await next.mint()
  expect(db.rpc).toHaveBeenCalledTimes(3)
})

it('recovers a committed key through list retry when the mint response and recovery read are lost', async () => {
  const committed: ListResult['data'] = []
  db.from.mockImplementation(() => {
    const query = {
      select: () => query,
      eq: () => query,
      is: () => query,
      order: async () => {
        if (db.from.mock.calls.length === 2) throw new Error('refresh failed')
        return { data: [...committed], error: null }
      },
    }
    return query
  })
  render()
  hooks.effect!()
  await Promise.resolve()
  expect(names()).toEqual([])
  expect(db.from).toHaveBeenCalledTimes(1)

  db.rpc.mockImplementationOnce(async () => {
    committed.push(key)
    throw new Error('mint response lost')
  })
  await keyHandlers().mint()

  expect(names()).toEqual([])
  expect(alert()).toBe('mint response lost')
  expect(render().some(node => node.props.children === 'refresh failed')).toBe(true)
  expect(createButton().disabled).toBe(true)
  await keyHandlers().mint()
  const retry = render().find(node => node.props.children === 'Retry key list')!
  expect(retry.props.disabled).toBe(false)
  retry.props.onClick!()
  await vi.waitFor(() => expect(names()).toEqual([key.name]))
  expect(render().some(node => node.props.children === 'Retry key list')).toBe(false)
  expect(render().some(node => node.props.children === 'refresh failed')).toBe(false)
  const revoke = render().find(node => node.props.children === 'Revoke')
  expect(revoke?.props.onClick).toBeDefined()
  expect(revoke?.props.disabled).toBe(false)
  expect(alert()).toBe('mint response lost')
  expect(render().find(node => node.props.id === 'agent-key-name')?.props.value).toBe(key.name)
  expect(render().find(node => node.props['aria-label'] === 'New agent token')).toBeUndefined()
  expect(db.from).toHaveBeenCalledTimes(3)
  expect(db.rpc).toHaveBeenCalledExactlyOnceWith('mint_agent_token', { p_name: key.name })
})

it('allows mint retry after a rejected request', async () => {
  mockFrom()
  const { mint } = keyHandlers()
  db.rpc.mockRejectedValueOnce(new Error('failed'))
  await expect(mint()).resolves.toBeUndefined()
  expect(alert()).toBe('failed')
  expect(db.from).toHaveBeenCalledTimes(1)
  expect(createButton().disabled).toBe(false)
  db.rpc.mockResolvedValueOnce({ data: 'placeholder', error: null })
  await mint()
  expect(db.rpc).toHaveBeenCalledTimes(2)
})


function alert() {
  return render().find(node => node.props.role === 'alert')?.props.children
}

function createButton() {
  return render().find(node => node.props.children === 'Create key')!.props
}

it('shows the selected key revoking without labeling the create action as pending', async () => {
  mockFrom()
  const initial = deferred<ListResult>()
  const otherKey = { ...key, id: 'k2', name: 'Codex' }
  lists.push(initial)
  render()
  hooks.effect!()
  initial.resolve({ data: [key, otherKey], error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor', 'Codex']))

  const response = deferred<{ error: null }>()
  const refresh = deferred<ListResult>()
  lists.push(refresh)
  db.rpc.mockReturnValueOnce(response.promise)
  keyHandlers()
  const rows = () => render().filter(node => node.type === 'li')
  nodes(rows()[1]).find(node => node.props.children === 'Revoke')!.props.onClick!()

  expect(createButton().disabled).toBe(true)
  expect(render().some(node => node.props.children === 'Creating…')).toBe(false)
  expect(nodes(rows()[0]).find(node => node.props.children === 'Revoke')!.props.disabled).toBe(true)
  expect(nodes(rows()[1]).find(node => node.props.children === 'Revoking…')!.props.disabled).toBe(true)
  expect(db.rpc).toHaveBeenCalledWith('revoke_agent_token', { p_id: otherKey.id })

  response.resolve({ error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor']))
  expect(createButton().disabled).toBe(true)
  expect(render().some(node => node.props.children === 'Creating…')).toBe(false)
  expect(nodes(rows()[0]).find(node => node.props.children === 'Revoke')!.props.disabled).toBe(false)

  refresh.resolve({ data: [key], error: null })
  await vi.waitFor(() => expect(createButton().disabled).toBe(false))
  expect(nodes(rows()[0]).find(node => node.props.children === 'Revoke')!.props.disabled).toBe(false)
})

it('surfaces a rejected revoke and allows retry', async () => {
  mockFrom()
  const initial = deferred<ListResult>()
  lists.push(initial)
  render()
  hooks.effect!()
  initial.resolve({ data: [key], error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor']))

  const refresh = deferred<ListResult>()
  lists.push(refresh)
  refresh.resolve({ data: [key], error: null })
  db.rpc.mockRejectedValueOnce(new Error('revoke failed'))
  keyHandlers().revoke!()
  await vi.waitFor(() => expect(render().find(node => node.props.children === 'Revoke')?.props.disabled).toBe(false))
  expect(alert()).toBe('revoke failed')
  expect(render().find(node => node.props.children === 'Revoke')!.props.disabled).toBe(false)
  expect(names()).toEqual(['Cursor'])

  db.rpc.mockResolvedValueOnce({ error: null })
  keyHandlers().revoke!()
  await vi.waitFor(() => expect(names()).toEqual([]))
  expect(db.rpc).toHaveBeenCalledTimes(2)
  expect(alert()).toBeUndefined()
})

it('removes an acknowledged revoked key even when the list refresh fails', async () => {
  mockFrom()
  const initial = deferred<ListResult>()
  const otherKey = { ...key, id: 'k2', name: 'Codex' }
  lists.push(initial)
  render()
  hooks.effect!()
  initial.resolve({ data: [key, otherKey], error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor', 'Codex']))

  const refresh = deferred<ListResult>()
  lists.push(refresh)
  db.rpc.mockResolvedValueOnce({ error: null })
  keyHandlers().revoke!()
  await vi.waitFor(() => expect(db.from).toHaveBeenCalledTimes(2))
  refresh.reject(new Error('refresh failed'))
  await vi.waitFor(() => expect(alert()).toBe('refresh failed'))

  expect(db.rpc).toHaveBeenCalledWith('revoke_agent_token', { p_id: key.id })
  expect(names()).toEqual(['Codex'])
  const revokeButtons = render().filter(node => node.props.children === 'Revoke')
  expect(revokeButtons).toHaveLength(1)
  expect(revokeButtons[0].props.disabled).toBe(false)
})

it('keeps a minted value available when refresh rejects, without minting again on reload', async () => {
  mockFrom()
  const { mint } = keyHandlers()
  const refresh = deferred<ListResult>()
  lists.push(refresh)
  db.rpc.mockResolvedValueOnce({ data: 'placeholder', error: null })
  const pending = mint()
  refresh.reject(new Error('refresh failed'))
  await expect(pending).resolves.toBeUndefined()

  expect(alert()).toBe('refresh failed')
  expect(render().find(node => node.props['aria-label'] === 'New agent token')!.props.value).toBe('placeholder')
  expect(render().find(node => node.props.id === 'agent-key-name')!.props.value).toBe('')
  expect(createButton().disabled).toBe(true)

  const retry = deferred<ListResult>()
  lists.push(retry)
  hooks.effect!()
  retry.resolve({ data: [key], error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor']))
  expect(db.rpc).toHaveBeenCalledTimes(1)
  expect(render().find(node => node.props['aria-label'] === 'New agent token')!.props.value).toBe('placeholder')
})

it('surfaces a rejected initial list read', async () => {
  mockFrom()
  const initial = deferred<ListResult>()
  lists.push(initial)
  render()
  hooks.effect!()
  initial.reject(new Error('list failed'))
  await vi.waitFor(() => expect(alert()).toBe('list failed'))
  expect(db.rpc).not.toHaveBeenCalled()
})

it('ignores a rejected stale list read after mint', async () => {
  mockFrom()
  const stale = deferred<ListResult>()
  lists.push(stale)
  render()
  hooks.effect!()
  db.rpc.mockResolvedValueOnce({ data: 'placeholder', error: null })
  await keyHandlers().mint()
  stale.reject(new Error('stale list failed'))
  await Promise.resolve()
  expect(alert()).toBeUndefined()
})

it.each([false, true])('ignores an initial list failure during mint (refresh fails: %s)', async refreshFails => {
  mockFrom()
  const initial = deferred<ListResult>()
  lists.push(initial)
  render()
  hooks.effect!()

  const minted = deferred<{ data: string; error: null }>()
  db.rpc.mockReturnValueOnce(minted.promise)
  const pending = keyHandlers().mint()
  initial.reject(new Error('stale list failed'))
  await Promise.resolve()
  expect(alert()).toBeUndefined()

  const refresh = deferred<ListResult>()
  lists.push(refresh)
  minted.resolve({ data: 'placeholder', error: null })
  await vi.waitFor(() => expect(db.from).toHaveBeenCalledTimes(2))
  if (refreshFails) refresh.reject(new Error('refresh failed'))
  else refresh.resolve({ data: [key], error: null })
  await pending

  expect(render().find(node => node.props['aria-label'] === 'New agent token')!.props.value).toBe('placeholder')
  expect(names()).toEqual(refreshFails ? [] : ['Cursor'])
  expect(alert()).toBe(refreshFails ? 'refresh failed' : undefined)
})


it.each([true, false])('dismisses the copy panel only for the revoked minted key (same key: %s)', async sameKey => {
  mockFrom()
  const otherKey = { ...key, id: 'k2', name: 'Codex' }
  const mintedValue = `lmr_${key.id}_placeholder`
  const mintedList = deferred<ListResult>()
  lists.push(mintedList)
  db.rpc.mockResolvedValueOnce({ data: mintedValue, error: null })
  const pending = keyHandlers().mint()
  mintedList.resolve({ data: [key, otherKey], error: null })
  await pending
  expect(render().find(node => node.props['aria-label'] === 'New agent token')?.props.value).toBe(mintedValue)

  const refresh = deferred<ListResult>()
  lists.push(refresh)
  db.rpc.mockResolvedValueOnce({ error: null })
  render().filter(node => node.props.children === 'Revoke')[sameKey ? 0 : 1].props.onClick!()
  await vi.waitFor(() => expect(names()).toEqual([sameKey ? 'Codex' : 'Cursor']))
  expect(render().some(node => node.props.role === 'status')).toBe(!sameKey)
  refresh.reject(new Error('refresh failed'))
  await vi.waitFor(() => expect(alert()).toBe('refresh failed'))
  expect(render().find(node => node.props['aria-label'] === 'New agent token')?.props.value).toBe(sameKey ? undefined : mintedValue)
})


it.each([false, true])('refreshes after a lost revoke response and removes the revoked key and copy panel (rejects: %s)', async rejects => {
  mockFrom()
  const mintedList = deferred<ListResult>()
  lists.push(mintedList)
  db.rpc.mockResolvedValueOnce({ data: `lmr_${key.id}_placeholder`, error: null })
  const pending = keyHandlers().mint()
  mintedList.resolve({ data: [key], error: null })
  await pending
  expect(names()).toEqual([key.name])
  expect(render().some(node => node.props['aria-label'] === 'New agent token')).toBe(true)

  const refresh = deferred<ListResult>()
  lists.push(refresh)
  if (rejects) db.rpc.mockRejectedValueOnce(new Error('revoke response lost'))
  else db.rpc.mockResolvedValueOnce({ error: { message: 'revoke response lost' } })
  render().find(node => node.props.children === 'Revoke')!.props.onClick!()
  await vi.waitFor(() => expect(db.from).toHaveBeenCalledTimes(2))
  refresh.resolve({ data: [], error: null })
  await vi.waitFor(() => {
    expect(names()).toEqual([])
    expect(render().some(node => node.props['aria-label'] === 'New agent token')).toBe(false)
    expect(render().some(node => node.props.role === 'status')).toBe(false)
  })
  expect(db.rpc.mock.calls.filter(([method]) => method === 'revoke_agent_token')).toEqual([['revoke_agent_token', { p_id: key.id }]])
  expect(alert()).toBe('revoke response lost')
})

it.each([false, true])('reconciles the copy panel after retrying a failed revoke refresh (key still active: %s)', async stillActive => {
  mockFrom()
  const mintedList = deferred<ListResult>()
  lists.push(mintedList)
  db.rpc.mockResolvedValueOnce({ data: `lmr_${key.id}_placeholder`, error: null })
  const pending = keyHandlers().mint()
  mintedList.resolve({ data: [key], error: null })
  await pending

  const refresh = deferred<ListResult>()
  lists.push(refresh)
  db.rpc.mockRejectedValueOnce(new Error('revoke response lost'))
  render().find(node => node.props.children === 'Revoke')!.props.onClick!()
  refresh.reject(new Error('refresh failed'))
  const retryButton = () => render().find(node => node.props.children === 'Retry key list')
  await vi.waitFor(() => expect(retryButton()?.props.disabled).toBe(false))

  const retry = deferred<ListResult>()
  lists.push(retry)
  retryButton()!.props.onClick!()
  retry.resolve({ data: stillActive ? [key] : [], error: null })
  await vi.waitFor(() => expect(retryButton()).toBeUndefined())
  expect(names()).toEqual(stillActive ? [key.name] : [])
  expect(render().some(node => node.props['aria-label'] === 'New agent token')).toBe(stillActive)
  expect(db.rpc).toHaveBeenCalledTimes(2)
})

it.each(['mint', 'revoke'] as const)('allows another revoke during a successful %s refresh without accepting stale results', async action => {
  mockFrom()
  const otherKey = { ...key, id: 'k2', name: 'Codex' }
  const initial = deferred<ListResult>()
  lists.push(initial)
  render()
  hooks.effect!()
  initial.resolve({ data: [key, otherKey], error: null })
  await vi.waitFor(() => expect(names()).toEqual(['Cursor', 'Codex']))

  const stale = deferred<ListResult>()
  const latest = deferred<ListResult>()
  lists.push(stale, latest)
  if (action === 'mint') {
    db.rpc.mockResolvedValueOnce({ data: 'lmr_k3_placeholder', error: null })
    void keyHandlers().mint()
  } else {
    db.rpc.mockResolvedValueOnce({ error: null })
    keyHandlers().revoke!()
  }
  await vi.waitFor(() => expect(db.from).toHaveBeenCalledTimes(2))

  const revoke = render().filter(node => node.props.children === 'Revoke').at(-1)!
  expect(revoke.props.disabled).toBe(false)
  expect(createButton().disabled).toBe(true)
  const response = deferred<{ error: null }>()
  db.rpc.mockReturnValueOnce(response.promise)
  revoke.props.onClick!()
  expect(db.rpc).toHaveBeenLastCalledWith('revoke_agent_token', { p_id: otherKey.id })
  expect(render().some(node => node.props.children === 'Revoking…')).toBe(true)

  stale.resolve({ data: [key, otherKey], error: null })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(render().find(node => node.props.children === 'Revoking…')?.props.disabled).toBe(true)
  expect(names()).toEqual(action === 'mint' ? ['Cursor', 'Codex'] : ['Codex'])
  revoke.props.onClick!()
  expect(db.rpc).toHaveBeenCalledTimes(2)

  response.resolve({ error: null })
  await vi.waitFor(() => expect(db.from).toHaveBeenCalledTimes(3))
  latest.resolve({ data: action === 'mint' ? [key] : [], error: null })
  await vi.waitFor(() => expect(names()).toEqual(action === 'mint' ? ['Cursor'] : []))
  expect(db.rpc).toHaveBeenCalledTimes(2)
})
