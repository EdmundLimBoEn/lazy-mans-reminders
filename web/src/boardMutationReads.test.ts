import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import type { Session } from '@supabase/supabase-js'
import { PostgrestClient } from '@supabase/postgrest-js'
import App from './App'
import Board from './Board'
import { POST_IT_HINT, reminderErrorMessage } from './lib/reminders'
import { Alert } from './components/ui/alert'

// Run the real Board handlers with retained hooks and controllable database reads.
const hooks = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[], states: [] as unknown[], cursor: 0, load: undefined as undefined | (() => Promise<void>) }))
const db = vi.hoisted(() => ({ auth: { signOut: vi.fn(), onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }) }, from: vi.fn(), rpc: vi.fn(), update: vi.fn(), delete: vi.fn(), insert: vi.fn(), channel: vi.fn(), removeChannel: vi.fn() }))
vi.mock('./supabase', () => ({ supabase: db }))
vi.mock('@dnd-kit/core', async (original) => ({
  ...await original<typeof import('@dnd-kit/core')>(),
  useSensor: () => null, useSensors: () => [],
}))
vi.mock('react', async (original) => ({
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
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: () => Promise<void>) => { hooks.load = callback; return callback },
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect) },
}))

type Props = {
  variant?: string; maxLength?: number; placeholder?: string; disabled?: boolean; value?: string; children?: ReactNode; session?: Session; 'aria-label'?: string; text?: string; id?: string
  ref?: (button: HTMLButtonElement | null) => void
  onKeyDown?: (event: { key: string; nativeEvent: Pick<KeyboardEvent, 'isComposing' | 'keyCode'> }) => void
  onClick?: () => void
  onChange?: (event: { target: { value: string } }) => void
  onSubmit?: (event: { preventDefault(): void }) => void
}
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as ReactElement<Props>
  return [element, ...nodes(element.props.children)]
}
let board: ReactElement<Props>
function render() {
  hooks.cursor = 0
  hooks.effects = []
  return nodes(Board(board.props as Parameters<typeof Board>[0]))
}
function control(label: string) {
  return render().find(node => node.props['aria-label'] === label)!.props
}
function displayed() {
  return render().filter(node => node.props.id && node.props.text).map(node => node.props.text)
}
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
const original = { id: 'note', user_id: 'user', text: 'Original', sort_order: 0, is_done: false, created_at: '2026-01-01' }
type Row = typeof original
type Result = { data: Row[]; error: null } | { data: null; error: { message: string } }
const readScope = vi.fn()
let stored: Row[]
let rowCap: number
let reads: ReturnType<typeof deferred<Result>>[]
type PrefsResult = { data: { max_lines: number } | null; error: null } | { data: null; error: { message: string } }
let prefsReads: ReturnType<typeof deferred<PrefsResult>>[]
let write: ReturnType<typeof deferred<{ data?: Row; error: { message: string; details?: string } | null }>>

beforeEach(async () => {
  vi.clearAllMocks()
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location: { pathname: '/' }, clearTimeout, setTimeout }))
  hooks.states = ['/', { user: { id: 'user' } }, true, '', false]
  hooks.cursor = 0
  board = nodes(App()).find(node => node.props.session)!
  hooks.states = []
  rowCap = Infinity
  stored = [{ ...original }]
  reads = []
  prefsReads = []
  write = deferred()
  db.rpc.mockResolvedValue({ error: null })
  db.from.mockImplementation((table: string) => {
    let after: string | undefined
    const query = {
      limit: () => query, gt: (_column: string, value: string) => { after = value; return query },
      select: () => query, eq: (column: string, value: string) => { readScope(table, column, value); return query }, order: () => query,
      maybeSingle: async () => prefsReads.shift()?.promise ?? { data: { max_lines: 6 }, error: null },
      then: (resolve: (result: Result) => void, reject: (reason: unknown) => void) => {
        const pending = reads.shift()
        return (pending ? pending.promise : Promise.resolve({ data: stored.filter(row => after === undefined || row.id > after).sort((a, b) => a.id.localeCompare(b.id)).slice(0, rowCap).map(row => ({ ...row })), error: null })).then(resolve, reject)
      },
      update: (changes: unknown) => { db.update(changes); return mutation },
      delete: () => { db.delete(); return mutation },
      insert: (row: unknown) => { db.insert(row); return mutation },
    }
    const mutation = { eq: () => mutation, select: () => mutation, single: () => write.promise, then: write.promise.then.bind(write.promise) }
    expect(['reminders', 'lock_screen_prefs']).toContain(table)
    return query
  })
  render()
  await hooks.load!()
})

it.each(['add', 'edit'])('%s composer limits Unicode code points rather than UTF-16 code units', operation => {
  if (operation === 'edit') control('Edit "Original"').onClick!()
  const label = operation === 'add' ? 'New reminder' : 'Edit reminder: Original'
  expect(control(label).maxLength).toBeUndefined()
  for (const text of ['a'.repeat(500), '😀'.repeat(500), 'e\u0301'.repeat(250), 'a'.repeat(499) + '😀']) {
    control(label).onChange!({ target: { value: text } })
    expect(control(label).value).toBe(text)
    control(label).onChange!({ target: { value: text + '😀' } })
    expect(control(label).value).toBe(text)
    control(label).onChange!({ target: { value: '😀' + text } })
    expect(control(label).value).toBe(text)
  }
})

function mutate(operation: string) {
  if (operation === 'edit') {
    control('Edit "Original"').onClick!()
    control('Edit reminder: Original').onChange!({ target: { value: 'Updated' } })
    render().find(node => node.type === 'form' && nodes(node).some(child => child.props['aria-label'] === 'Save reminder'))!.props.onSubmit!({ preventDefault() {} })
    return [{ ...original, text: 'Updated' }]
  }
  if (operation === 'add') {
    control('New reminder').onChange!({ target: { value: 'New' } })
    render().find(node => node.type === 'form')!.props.onSubmit!({ preventDefault() {} })
    return [original, { ...original, id: 'new', text: 'New', sort_order: 1 }]
  }
  control(`${operation === 'delete' ? 'Delete' : 'Complete'} "Original"`).onClick!()
  return operation === 'delete' ? [] : [{ ...original, is_done: true }]
}

it.each(['edit', 'complete', 'delete', 'add'])('%s invalidates pre-write reads and reconciles without realtime', async operation => {
  const stale = deferred<Result>()
  reads.push(stale)
  const loading = hooks.load!()
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  const acknowledged = mutate(operation)
  stale.resolve({ data: [original], error: null })
  await loading
  if (operation === 'edit') expect(displayed()).toEqual(['Updated'])
  if (operation === 'delete') expect(displayed()).toEqual([])
  if (operation === 'complete') expect(control('Mark "Original" active')).toBeDefined()
  stored = acknowledged
  write.resolve({ error: null, data: operation === 'add' ? stored.at(-1) : undefined })
  await vi.waitFor(() => expect(db.from.mock.calls.filter(([table]) => table === 'lock_screen_prefs')).toHaveLength(3))
  await vi.waitFor(() => expect(displayed()).toEqual(acknowledged.map(row => row.text)))
})

it.each(['before', 'after'])('reconciles a read started during an edit that returns %s acknowledgment', async timing => {
  const acknowledged = mutate('edit')
  const stale = deferred<Result>()
  reads.push(stale)
  const loading = hooks.load!()
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  if (timing === 'before') {
    stale.resolve({ data: [original], error: null })
    await loading
  }
  stored = acknowledged
  write.resolve({ error: null })
  await vi.waitFor(() => expect(db.from.mock.calls.filter(([table]) => table === 'lock_screen_prefs')).toHaveLength(3))
  await vi.waitFor(() => expect(displayed()).toEqual(['Updated']))
  stale.resolve({ data: [original], error: null })
  await loading
  expect(displayed()).toEqual(['Updated'])
})

it.each(['complete', 'delete'])('preserves acknowledged %s after a stale realtime refresh and failed follow-up read', async operation => {
  stored.push({ ...original, id: 'other', text: 'Other', sort_order: 1 })
  let notify!: () => void
  const channel = {
    on: vi.fn((_event, filter, callback) => {
      if (filter.table === 'reminders') notify = callback
      return channel
    }),
    subscribe: vi.fn().mockReturnThis(),
  }
  db.channel.mockReturnValue(channel)
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.waitFor(() => expect(displayed()).toEqual(['Original', 'Other']))
    mutate(operation)
    const stale = deferred<Result>()
    reads.push(stale)
    notify()
    await vi.waitFor(() => expect(reads).toHaveLength(0))
    stale.resolve({ data: [{ ...original, text: 'Refreshed' }, stored[1]], error: null })
    await vi.waitFor(() => expect(control('Complete "Refreshed"').disabled).toBe(true))

    const recovery = deferred<Result>()
    reads.push(recovery)
    write.resolve({ error: null })
    await vi.waitFor(() => expect(reads).toHaveLength(0))
    recovery.resolve({ data: null, error: { message: 'Offline read' } })
    await vi.waitFor(() => expect(hasCopy('Offline read')).toBe(true))
    if (operation === 'complete') {
      expect(control('Mark "Refreshed" active').disabled).toBe(false)
      expect(displayed()).toEqual(['Other', 'Refreshed'])
    } else {
      expect(displayed()).toEqual(['Other'])
    }
  } finally {
    if (typeof cleanup === 'function') cleanup()
  }
})

it('reloads persisted state when an optimistic deletion fails', async () => {
  mutate('delete')
  expect(displayed()).toEqual([])
  write.resolve({ error: { message: 'Write failed' } })
  await vi.waitFor(() => expect(displayed()).toEqual(['Original']))
})

it.each([
  ['edit', false], ['delete', false], ['edit', true], ['delete', true],
] as const)('reconciles a rejected %s with committed=%s', async (operation, committed) => {
  const acknowledged = mutate(operation)
  const recovery = deferred<Result>()
  reads.push(recovery)
  readScope.mockClear()
  stored = committed ? acknowledged : [{ ...original, text: 'Authoritative' }]
  write.reject(new Error('Lost acknowledgement'))
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  expect(readScope).toHaveBeenCalledWith('reminders', 'user_id', 'user')
  expect(control('Complete "Original"').disabled).toBe(true)
  recovery.resolve({ data: stored, error: null })
  await vi.waitFor(() => expect(displayed()).toEqual(stored.map(row => row.text)))
  if (stored.length) {
    const label = stored[0].text
    await vi.waitFor(() => expect(control(`Complete "${label}"`).disabled).toBe(false))
    if (operation === 'edit') control('Cancel editing').onClick!()
    write = deferred()
    control(`Complete "${label}"`).onClick!()
    stored = [{ ...stored[0], is_done: true }]
    write.resolve({ error: null })
    await vi.waitFor(() => expect(control(`Mark "${label}" active`).disabled).toBe(false))
  }
})

it.each(['edit', 'complete', 'delete'])('rolls back a failed %s before an unavailable recovery read', async operation => {
  const recovery = deferred<Result>()
  reads.push(recovery)
  mutate(operation)
  write.resolve({ error: { message: 'Offline write' } })
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  // Rollback must not wait for reconciliation to finish (or succeed).
  expect(displayed()).toEqual(['Original'])
  expect(control('Complete "Original"')).toBeDefined()
  recovery.resolve({ data: null, error: { message: 'Offline read' } })
  await vi.waitFor(() => expect(control('Complete "Original"').disabled).toBe(false))
  expect(displayed()).toEqual(['Original'])
  if (operation === 'edit') expect(control('Edit reminder: Original').value).toBe('Updated')

  // A subsequent mutation still works after the failed attempt releases its guard.
  write = deferred()
  control('Complete "Original"').onClick!()
  stored = [{ ...original, is_done: true }]
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Mark "Original" active').disabled).toBe(false))
})

it.each(['complete', 'delete'])('failed %s rollback preserves another row’s later mutation', async operation => {
  stored.push({ ...original, id: 'other', text: 'Other', sort_order: 1 })
  await hooks.load!()
  const firstWrite = write
  mutate(operation)
  write = deferred()
  control('Complete "Other"').onClick!()
  const recovery = deferred<Result>()
  reads.push(recovery)
  firstWrite.resolve({ error: { message: 'Offline write' } })
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  expect(control('Complete "Original"')).toBeDefined()
  expect(control('Mark "Other" active')).toBeDefined()
  recovery.resolve({ data: null, error: { message: 'Offline read' } })
  await vi.waitFor(() => expect(control('Complete "Original"').disabled).toBe(false))
  stored[1].is_done = true
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Mark "Other" active').disabled).toBe(false))
})

it.each(['complete', 'delete'])('failed %s rollback preserves a newer fetched row', async operation => {
  mutate(operation)
  stored = [{ ...original, text: 'Newer' }]
  await hooks.load!()
  const recovery = deferred<Result>()
  reads.push(recovery)
  write.resolve({ error: { message: 'Write failed' } })
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  recovery.resolve({ data: null, error: { message: 'Offline read' } })
  await vi.waitFor(() => expect(control('Complete "Newer"').disabled).toBe(false))
  expect(displayed()).toEqual(['Newer'])
})

it.each(['edit', 'delete'] as const)('rejected %s preserves a newer fetched row during recovery', async operation => {
  mutate(operation)
  stored = [{ ...original, text: 'Newer' }]
  await hooks.load!()
  const recovery = deferred<Result>()
  reads.push(recovery)
  write.reject(new Error('Lost acknowledgement'))
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  expect(displayed()).toEqual(['Newer'])
  recovery.resolve({ data: null, error: { message: 'Offline read' } })
  await vi.waitFor(() => expect(control('Complete "Newer"').disabled).toBe(false))
  expect(displayed()).toEqual(['Newer'])
})

it('does not resurrect a deleted row after a newer read confirms its absence', async () => {
  mutate('delete')
  stored = []
  await hooks.load!()
  const recovery = deferred<Result>()
  reads.push(recovery)
  write.reject(new Error('Lost acknowledgement'))
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  expect(displayed()).toEqual([])
  recovery.resolve({ data: null, error: { message: 'Offline read' } })
  await vi.waitFor(() => expect(hasCopy('Offline read')).toBe(true))
  expect(displayed()).toEqual([])
})

function editForm() {
  return render().find(node => node.type === 'form' && nodes(node).some(child => child.props['aria-label'] === 'Save reminder'))!.props
}

it('disables Move controls while editing and allows reordering after Cancel', async () => {
  stored.push({ ...original, id: 'second', text: 'Second', sort_order: 1 })
  await hooks.load!()
  expect(control('Move "Second" up').disabled).toBe(false)
  control('Edit "Original"').onClick!()

  const moveUp = control('Move "Second" up')
  expect(moveUp.disabled).toBe(true)
  expect(control('Move "Second" down').disabled).toBe(true)
  moveUp.onClick!()
  expect(db.rpc.mock.calls.filter(([name]) => name === 'reorder_reminders')).toEqual([])
  expect(displayed()).toEqual(['Original', 'Second'])

  control('Cancel editing').onClick!()
  expect(control('Move "Original" down').disabled).toBe(false)
  expect(control('Move "Second" up').disabled).toBe(false)
  control('Move "Second" up').onClick!()
  expect(db.rpc.mock.calls.filter(([name]) => name === 'reorder_reminders')).toEqual([['reorder_reminders', { p_ids: ['second', 'note'] }]])
  expect(displayed()).toEqual(['Second', 'Original'])
  stored = stored.map(row => ({ ...row, sort_order: row.id === 'second' ? 0 : 1 }))
  await vi.waitFor(() => expect(control('Move "Original" up').disabled).toBe(false))
  expect(displayed()).toEqual(['Second', 'Original'])
})

it('disables Move controls while adding a third reminder', async () => {
  stored.push({ ...original, id: 'second', text: 'Second', sort_order: 1 })
  await hooks.load!()
  const labels = ['Move "Original" down', 'Move "Second" up']
  for (const label of labels) expect(control(label).disabled).toBe(false)

  mutate('add')
  expect(db.insert).toHaveBeenCalledTimes(1)
  for (const label of labels) {
    const move = control(label)
    expect(move.disabled).toBe(true)
    move.onClick!()
  }
  expect(db.rpc.mock.calls.filter(([name]) => name === 'reorder_reminders')).toEqual([])
  expect(displayed()).toEqual(['Original', 'Second'])

  stored.push({ ...original, id: 'new', text: 'New', sort_order: 2 })
  write.resolve({ error: null, data: stored.at(-1) })
  await vi.waitFor(() => {
    for (const label of labels) expect(control(label).disabled).toBe(false)
  })
  expect(displayed()).toEqual(['Original', 'Second', 'New'])
})

it('unlocks drag handles and Move actions after refresh removes the edited reminder', async () => {
  stored.push(
    { ...original, id: 'second', text: 'Second', sort_order: 1 },
    { ...original, id: 'third', text: 'Third', sort_order: 2 },
  )
  await hooks.load!()
  control('Edit "Original"').onClick!()
  control('Edit reminder: Original').onChange!({ target: { value: 'Draft' } })
  expect(render().find(node => node.props.id === 'second')!.props.disabled).toBe(true)

  stored = stored.filter(row => row.id !== original.id)
  await hooks.load!()
  expect(displayed()).toEqual(['Second', 'Third'])
  expect(render().some(node => node.props['aria-label'] === 'Save reminder')).toBe(false)
  expect(render().find(node => node.props.id === 'second')!.props.disabled).toBe(false)
  expect(render().find(node => node.props.id === 'third')!.props.disabled).toBe(false)

  control('Move "Second" down').onClick!()
  expect(displayed()).toEqual(['Third', 'Second'])
  expect(db.rpc).toHaveBeenCalledWith('reorder_reminders', { p_ids: ['third', 'second'] })
  stored = stored.map(row => ({ ...row, sort_order: row.id === 'third' ? 0 : 1 }))
  await vi.waitFor(() => expect(control('Move "Second" up').disabled).toBe(false))
  expect(displayed()).toEqual(['Third', 'Second'])
})

it.each(['present', 'failed', 'stale'])('preserves the edit draft when a refresh is %s', async scenario => {
  control('Edit "Original"').onClick!()
  control('Edit reminder: Original').onChange!({ target: { value: 'Draft' } })
  const pending = deferred<Result>()
  reads.push(pending)
  const loading = hooks.load!()
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  if (scenario === 'stale') await hooks.load!()
  pending.resolve(scenario === 'failed'
    ? { data: null, error: { message: 'Offline read' } }
    : { data: scenario === 'present' ? stored : [], error: null })
  await loading
  expect(control('Edit reminder: Original').value).toBe('Draft')
})

it('reconciles the current editor when it changes during a refresh', async () => {
  stored.push({ ...original, id: 'second', text: 'Second', sort_order: 1 })
  await hooks.load!()
  control('Edit "Original"').onClick!()
  const pending = deferred<Result>()
  reads.push(pending)
  const loading = hooks.load!()
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  control('Edit "Second"').onClick!()
  control('Edit reminder: Second').onChange!({ target: { value: 'New draft' } })
  pending.resolve({ data: stored.filter(row => row.id === 'second'), error: null })
  await loading
  expect(control('Edit reminder: Second').value).toBe('New draft')
})

it('blocks overlapping saves synchronously and allows a newer edit only after acknowledgment', async () => {
  const complete = control('Complete "Original"').onClick!
  const remove = control('Delete "Original"').onClick!
  control('Edit "Original"').onClick!()
  control('Edit reminder: Original').onChange!({ target: { value: 'A' } })
  const submit = editForm().onSubmit!
  submit({ preventDefault() {} })
  // Reuse the pre-render handler: disabled state alone cannot guard this race.
  submit({ preventDefault() {} })
  complete()
  remove()
  expect(db.update).toHaveBeenCalledTimes(1)
  expect(db.delete).not.toHaveBeenCalled()
  expect(control('Edit reminder: A').disabled).toBe(true)
  expect(control('Edit reminder: A').value).toBe('A')
  expect(control('Save reminder').disabled).toBe(true)
  expect(control('Cancel editing').disabled).toBe(true)
  expect(control('Complete "A"').disabled).toBe(true)

  stored = [{ ...original, text: 'A' }]
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Edit "A"')).toBeDefined())
  expect(control('Edit "A"').disabled).toBe(false)
  write = deferred()
  control('Edit "A"').onClick!()
  control('Edit reminder: A').onChange!({ target: { value: 'B' } })
  editForm().onSubmit!({ preventDefault() {} })
  expect(db.update.mock.calls).toEqual([[{ text: 'A' }], [{ text: 'B' }]])
  stored = [{ ...original, text: 'B' }]
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Edit "B"')).toBeDefined())
  expect(displayed()).toEqual(['B'])
})

it('retains a failed edit draft and releases the guard for retry', async () => {
  mutate('edit')
  write.resolve({ error: { message: 'Write failed' } })
  await vi.waitFor(() => expect(control('Save reminder').disabled).toBe(false))
  expect(control('Edit reminder: Original').value).toBe('Updated')
  write = deferred()
  editForm().onSubmit!({ preventDefault() {} })
  expect(db.update).toHaveBeenCalledTimes(2)
  stored = [{ ...original, text: 'Updated' }]
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Edit "Updated"')).toBeDefined())
})

function subscribeToCapacity() {
  const subscriptions: { filter: { table: string; filter: string }; callback: (payload: { eventType?: string; new: Record<string, unknown> }) => void }[] = []
  let status: ((value: string) => void) | undefined
  const channel = {
    on: (_event: string, filter: typeof subscriptions[number]['filter'], callback: typeof subscriptions[number]['callback']) => {
      subscriptions.push({ filter, callback })
      return channel
    },
    subscribe: (callback: (value: string) => void) => { status = callback; return channel },
  }
  db.channel.mockReturnValue(channel)
  render()
  const cleanups = hooks.effects.map(effect => effect())
  const prefs = subscriptions.find(item => item.filter.table === 'lock_screen_prefs')
  expect(prefs?.filter.filter).toBe('user_id=eq.user')
  return { emit: (max_lines: number, user_id = 'user') => prefs!.callback({ new: { user_id, max_lines } }),
    emitDelete: () => prefs!.callback({ eventType: 'DELETE', new: {} }),
    recover: () => status?.('SUBSCRIBED'),
    cleanup: () => cleanups.forEach(cleanup => cleanup?.()), channel }
}

it('updates input and Add capacity after phone preference inserts/updates without a reminder change', async () => {
  stored = Array.from({ length: 6 }, (_, index) => ({ ...original, id: String(index) }))
  await hooks.load!()
  expect(control('New reminder').disabled).toBe(true)
  const subscription = subscribeToCapacity()
  await vi.waitFor(() => expect(db.from.mock.calls.filter(([table]) => table === 'lock_screen_prefs')).toHaveLength(3))
  const readsBefore = db.from.mock.calls.length
  subscription.emit(8)
  expect(control('New reminder').disabled).toBe(false)
  control('New reminder').onChange!({ target: { value: 'Next' } })
  expect(render().find(node => node.type !== 'form' && node.props.children === 'Add')!.props.disabled).toBe(false)
  subscription.emit(5)
  expect(control('New reminder').disabled).toBe(true)
  subscription.emit(8, 'another-user')
  expect(control('New reminder').disabled).toBe(true)
  expect(db.from).toHaveBeenCalledTimes(readsBefore)
  subscription.cleanup()
  expect(db.removeChannel).toHaveBeenCalledWith(subscription.channel)
})

it('restores default capacity when the phone preference is deleted', async () => {
  const previous = deferred<PrefsResult>()
  prefsReads.push(previous)
  const subscription = subscribeToCapacity()
  try {
    previous.resolve({ data: { max_lines: 1 }, error: null })
    await vi.waitFor(() => expect(control('New reminder').disabled).toBe(true))
    const missing = deferred<PrefsResult>()
    prefsReads.push(missing)
    subscription.emitDelete()
    missing.resolve({ data: null, error: null })
    await vi.waitFor(() => {
      expect(control('New reminder').disabled).toBe(false)
      expect(render().some(node => Array.isArray(node.props.children) && node.props.children.join('') === '1/6 thing on your mind')).toBe(true)
    })
  } finally {
    subscription.cleanup()
  }
})

it.each([false, true])('clears only the preference alert on a same-user update (action error: %s)', async actionError => {
  const prefs = deferred<PrefsResult>()
  prefsReads.push(prefs)
  const subscription = subscribeToCapacity()
  try {
    prefs.resolve({ data: null, error: { message: 'Preferences unavailable' } })
    await vi.waitFor(() => expect(hasCopy('Preferences unavailable')).toBe(true))
    if (actionError) {
      db.auth.signOut.mockRejectedValueOnce(new Error('storage unavailable'))
      control('Sign out').onClick!()
      await Promise.resolve()
    }

    subscription.emit(8, 'another-user')
    expect(hasCopy('Preferences unavailable')).toBe(true)
    expect(render().some(node => Array.isArray(node.props.children) && node.props.children.join('') === '1/6 thing on your mind')).toBe(true)

    subscription.emit(8)
    expect(render().some(node => Array.isArray(node.props.children) && node.props.children.join('') === '1/8 thing on your mind')).toBe(true)
    expect(hasCopy('Preferences unavailable')).toBe(false)
    expect(hasCopy('storage unavailable')).toBe(actionError)
    expect(render().some(node => node.type === Alert)).toBe(actionError)
  } finally {
    subscription.cleanup()
  }
})

it('does not let a pending board read overwrite newer phone capacity', async () => {
  stored = Array.from({ length: 6 }, (_, index) => ({ ...original, id: String(index) }))
  await hooks.load!()
  const stale = deferred<Result>()
  reads.push(stale)
  const subscription = subscribeToCapacity()
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  subscription.emit(8)
  stale.resolve({ data: stored, error: null })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(control('New reminder').disabled).toBe(false)
  subscription.cleanup()
})

it('loads and reopens a completed reminder beyond the API row cap', async () => {
  rowCap = 2
  stored = ['a', 'b', 'c'].map((id, sort_order) => ({
    ...original, id, text: id, sort_order, is_done: true,
  }))
  await hooks.load!()
  expect(displayed()).toEqual(['a', 'b', 'c'])
  db.rpc.mockImplementation((name: string) => {
    if (name === 'reopen_reminder') return { select: () => ({ single: () => write.promise }) }
    return Promise.resolve({ error: null })
  })
  control('Mark "c" active').onClick!()
  expect(db.rpc).toHaveBeenCalledWith('reopen_reminder', {
    p_user_id: 'user', p_reminder_id: 'c', p_text: null,
  })
  stored[2] = { ...stored[2], is_done: false }
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Complete "c"').disabled).toBe(false))
  expect(displayed()).toEqual(['c', 'a', 'b'])
})

it('keeps the previous board if a later reminder page fails', async () => {
  const first = deferred<Result>()
  const second = deferred<Result>()
  reads.push(first, second)
  first.resolve({ data: [{ ...original, text: 'Changed' }], error: null })
  second.resolve({ data: null, error: { message: 'Next page unavailable' } })
  await hooks.load!()
  expect(displayed()).toEqual(['Original'])
  expect(hasCopy('Next page unavailable')).toBe(true)
})

it('reopens through the owner-locked RPC and reconciles the board', async () => {
  stored = [{ ...original, is_done: true }]
  await hooks.load!()
  db.rpc.mockImplementation((name: string) => {
    if (name === 'reopen_reminder') return { select: () => ({ single: () => write.promise }) }
    return Promise.resolve({ error: null })
  })
  control('Mark "Original" active').onClick!()
  expect(db.rpc).toHaveBeenCalledWith('reopen_reminder', {
    p_user_id: 'user', p_reminder_id: 'note', p_text: null,
  })
  expect(db.update).not.toHaveBeenCalled()
  stored = [original]
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Complete "Original"').disabled).toBe(false))
})

it('rejects a zero-row reopen acknowledgement and restores the completed row', async () => {
  stored = [{ ...original, is_done: true }]
  await hooks.load!()
  const missingRow = 'Cannot coerce the result to a single JSON object'
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const singular = new Headers(init?.headers).get('Accept') === 'application/vnd.pgrst.object+json'
    return singular
      ? new Response(JSON.stringify({ code: 'PGRST116', message: missingRow, details: 'The result contains 0 rows', hint: null }), { status: 406 })
      : new Response('[]', { status: 200 })
  })
  const client = new PostgrestClient('https://example.invalid/rest/v1', { fetch })
  db.rpc.mockImplementation((name: string, args: object) => client.rpc(name, args))
  control('Mark "Original" active').onClick!()
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(control('Mark "Original" active').disabled).toBe(false))
  expect(render().some(node => node.props.children === missingRow)).toBe(true)
  expect(db.update).not.toHaveBeenCalled()
  const [url, init] = fetch.mock.calls[0]
  expect(new URL(String(url)).pathname).toBe('/rest/v1/rpc/reopen_reminder')
  expect(new URL(String(url)).searchParams.get('select')).toBe('id')
  expect(new Headers(init?.headers).get('Accept')).toBe('application/vnd.pgrst.object+json')
})

it.each(['empty', 'failed'])('reconciles a zero-row edit when the recovery read is %s', async recovery => {
  const missingRow = 'Cannot coerce the result to a single JSON object'
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const singular = new Headers(init?.headers).get('Accept') === 'application/vnd.pgrst.object+json'
    return singular
      ? new Response(JSON.stringify({ code: 'PGRST116', message: missingRow, details: 'The result contains 0 rows', hint: null }), { status: 406 })
      : new Response(null, { status: 204 })
  })
  const client = new PostgrestClient('https://example.invalid/rest/v1', { fetch })
  const from = db.from.getMockImplementation()!
  db.from.mockImplementation((table: string) => {
    const query = from(table)
    query.update = (changes: object) => client.from(table).update(changes)
    return query
  })
  stored = [] // Another client deleted the reminder before this save.
  if (recovery === 'failed') {
    const failedRead = deferred<Result>()
    failedRead.resolve({ data: null, error: { message: 'Offline read' } })
    reads.push(failedRead)
  }
  mutate('edit')
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  await vi.waitFor(() => expect(db.from.mock.calls.filter(([table]) => table === 'lock_screen_prefs')).toHaveLength(2))
  await vi.waitFor(() => expect(displayed()).toEqual(recovery === 'empty' ? [] : ['Original']))
  if (recovery === 'empty') {
    expect(render().some(node => node.props.children === missingRow)).toBe(true)
    // An authoritative deletion closes the editor, even if the row later reappears.
    stored = [{ ...original }]
    await hooks.load!()
    expect(render().some(node => node.props['aria-label'] === 'Save reminder')).toBe(false)
    expect(control('Edit "Original"').disabled).toBe(false)
  } else {
    await vi.waitFor(() => expect(control('Save reminder').disabled).toBe(false))
    expect(control('Edit reminder: Original').value).toBe('Updated')
  }
  const [url, init] = fetch.mock.calls[0]
  expect(new URL(String(url)).searchParams.get('select')).toBe('id')
  expect(new Headers(init?.headers).get('Accept')).toBe('application/vnd.pgrst.object+json')
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('loads reminders independently of a pending or rejected preference read', async () => {
  const prefs = deferred<{ data: { max_lines: number }; error: null }>()
  prefsReads.push(prefs)
  hooks.states = []
  render()
  let finished = false
  const loading = hooks.load!().then(() => { finished = true })
  try {
    await vi.waitFor(() => {
      expect(displayed()).toEqual(['Original'])
      expect(finished).toBe(true)
    })
    expect(hasCopy('Loading your board…')).toBe(false)
  } finally {
    prefs.reject(new Error('Preferences unavailable'))
    await loading
  }
  await vi.waitFor(() => expect(hasCopy('Preferences unavailable')).toBe(true))
  expect(displayed()).toEqual(['Original'])
})

it('shows refreshed reminders and a resolved preference error together', async () => {
  const prefs = deferred<PrefsResult>()
  prefsReads.push(prefs)
  stored = [{ ...original, text: 'Refreshed' }]
  const loading = hooks.load!()
  prefs.resolve({ data: null, error: { message: 'Preferences unavailable' } })
  await loading
  expect(displayed()).toEqual(['Refreshed'])
  expect(hasCopy('Preferences unavailable')).toBe(true)
  expect(render().some(node => Array.isArray(node.props.children) && node.props.children.join('') === '1/6 thing on your mind')).toBe(true)
})

it.each([
  { outcome: 'empty result', result: { data: null, error: null }, maximum: 6 },
  { outcome: 'read error', result: { data: null, error: { message: 'Preferences unavailable' } }, maximum: 1 },
])('refreshes a full board after a preference $outcome', async ({ result, maximum }) => {
  const initial = deferred<PrefsResult>()
  prefsReads.push(initial)
  initial.resolve({ data: { max_lines: 1 }, error: null })
  await hooks.load!()
  const showsCapacity = (limit: number) => render().some(node =>
    Array.isArray(node.props.children) && node.props.children.join('') === `1/${limit} thing on your mind`)
  await vi.waitFor(() => expect(showsCapacity(1)).toBe(true))
  expect(control('New reminder').disabled).toBe(true)

  const refresh = deferred<PrefsResult>()
  prefsReads.push(refresh)
  refresh.resolve(result)
  await hooks.load!()
  await vi.waitFor(() => expect(showsCapacity(maximum)).toBe(true))
  expect(control('New reminder').disabled).toBe(maximum === 1)
  control('New reminder').onChange!({ target: { value: 'Next' } })
  expect(render().find(node => node.props.children === 'Add')!.props.disabled).toBe(maximum === 1)
  expect(hasCopy('Preferences unavailable')).toBe(maximum === 1)
})

it.each(['resolve', 'reject'] as const)('coalesces ten board loads into one pending preference read and one follow-up (%s)', async outcome => {
  const pending = Array.from({ length: 10 }, () => deferred<{ data: { max_lines: number }; error: null }>())
  prefsReads.push(...pending)
  db.from.mockClear()

  for (let index = 0; index < 10; index++) {
    stored = [{ ...original, text: String(index) }]
    await hooks.load!()
    expect(displayed()).toEqual([String(index)])
  }

  const count = (table: string) => db.from.mock.calls.filter(([name]) => name === table).length
  expect(count('reminders')).toBe(20)
  expect(count('lock_screen_prefs')).toBe(1)
  if (outcome === 'resolve') pending[0].resolve({ data: { max_lines: 1 }, error: null })
  else pending[0].reject(new Error('Stale preferences'))
  await vi.waitFor(() => expect(count('lock_screen_prefs')).toBe(2))
  expect(hasCopy('Stale preferences')).toBe(false)
  pending[1].resolve({ data: { max_lines: 8 }, error: null })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(count('lock_screen_prefs')).toBe(2)
  expect(count('reminders')).toBe(20)
})

it('keeps a preference rejection visible when reminders arrive later', async () => {
  const prefs = deferred<{ data: { max_lines: number }; error: null }>()
  const rows = deferred<Result>()
  prefsReads.push(prefs)
  reads.push(rows)
  const loading = hooks.load!()
  prefs.reject(new Error('Preferences unavailable'))
  await vi.waitFor(() => expect(hasCopy('Preferences unavailable')).toBe(true))
  rows.resolve({ data: [{ ...original, text: 'Refreshed' }], error: null })
  await loading
  expect(displayed()).toEqual(['Refreshed'])
  expect(hasCopy('Preferences unavailable')).toBe(true)
})

it.each(['current', 'newer read', 'realtime'])('applies a late preference only if still current (%s)', async scenario => {
  stored = Array.from({ length: 6 }, (_, index) => ({ ...original, id: String(index) }))
  await hooks.load!()
  const subscription = subscribeToCapacity()
  await vi.waitFor(() => expect(db.from.mock.calls.filter(([table]) => table === 'lock_screen_prefs')).toHaveLength(3))
  const prefs = deferred<{ data: { max_lines: number }; error: null }>()
  prefsReads.push(prefs)
  await hooks.load!()
  expect(control('New reminder').disabled).toBe(true)
  if (scenario === 'newer read') await hooks.load!()
  if (scenario === 'realtime') subscription.emit(5)
  prefs.resolve({ data: { max_lines: 8 }, error: null })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(control('New reminder').disabled).toBe(scenario !== 'current')
  subscription.cleanup()
})

it('loads the initial board and finishes an edit while cleanup remains pending', async () => {
  const cleanup = deferred<{ error: null }>()
  db.rpc.mockReturnValue(cleanup.promise)
  db.rpc.mockClear()
  db.from.mockClear()
  hooks.states = []
  render()
  const loading = hooks.load!()
  await vi.waitFor(() => expect(displayed()).toEqual(['Original']))
  await loading
  expect(db.from).toHaveBeenCalledWith('reminders')
  expect(db.from).toHaveBeenCalledWith('lock_screen_prefs')
  stored = mutate('edit')
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Edit "Updated"').disabled).toBe(false))
  expect(db.rpc).toHaveBeenCalledTimes(1)
  cleanup.resolve({ error: null })
})

it.each(['success', 'error', 'rejection'])('throttles cleanup after %s and prevents overlapping attempts', async outcome => {
  let now = Date.now() + 5 * 60 * 1000
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const cleanup = deferred<{ error: null }>()
  db.rpc.mockReturnValueOnce(cleanup.promise)
  await hooks.load!()
  expect(db.rpc).toHaveBeenCalledTimes(2)
  now += 5 * 60 * 1000
  await hooks.load!()
  expect(db.rpc).toHaveBeenCalledTimes(2)
  cleanup.resolve({ error: null })
  await Promise.resolve()
  if (outcome === 'rejection') db.rpc.mockRejectedValueOnce(new Error('Offline'))
  else db.rpc.mockResolvedValueOnce({ error: outcome === 'error' ? { message: 'Failed' } : null })
  await hooks.load!()
  expect(db.rpc).toHaveBeenCalledTimes(3)
  await hooks.load!()
  now += 5 * 60 * 1000 - 1
  await hooks.load!()
  expect(db.rpc).toHaveBeenCalledTimes(3)
  now += 1
  await hooks.load!()
  expect(db.rpc).toHaveBeenCalledTimes(4)
  expect(displayed()).toEqual(['Original'])
})

// Start the real subscription effect and drive recovery without row notifications.
it.each(['SUBSCRIBED', 'online'])('recovers a failed read on %s and removes recovery listeners on cleanup', async trigger => {
  const browser = Object.assign(new EventTarget(), { clearTimeout, setTimeout })
  vi.stubGlobal('window', browser)
  let status: ((value: string) => void) | undefined
  const channel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn((callback?: (value: string) => void) => { status = callback; return channel }),
  }
  db.channel.mockReturnValue(channel)
  db.removeChannel.mockResolvedValue(undefined)
  const success = db.from.getMockImplementation()!
  db.from.mockImplementation(() => {
    const query = {
      select: () => query, eq: () => query, order: () => query, limit: () => query,
      maybeSingle: async () => ({ data: null, error: null }),
      then: (resolve: (value: unknown) => void) => Promise.resolve({ data: null, error: { message: 'Offline' } }).then(resolve),
    }
    return query
  })
  render()
  const cleanup = hooks.effects.at(-1)!()
  await vi.waitFor(() => expect(db.channel).toHaveBeenCalled())
  // Let the failed initial query settle before signalling recovery.
  await new Promise(resolve => setTimeout(resolve, 0))
  const failedCalls = db.from.mock.calls.length
  stored = [{ ...original, text: 'Recovered board' }]
  db.from.mockImplementation(success)
  if (trigger === 'online') browser.dispatchEvent(new Event('online'))
  else status?.('SUBSCRIBED')
  await vi.waitFor(() => expect(db.from.mock.calls.length).toBeGreaterThan(failedCalls))
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(displayed()).toEqual(['Recovered board'])
  const recoveredCalls = db.from.mock.calls.length
  status?.('CHANNEL_ERROR')
  status?.('TIMED_OUT')
  expect(db.from.mock.calls.length).toBe(recoveredCalls)
  // A later re-subscription also reloads an otherwise idle account.
  status?.('SUBSCRIBED')
  await vi.waitFor(() => expect(db.from.mock.calls.length).toBeGreaterThan(recoveredCalls))
  await new Promise(resolve => setTimeout(resolve, 0))
  if (typeof cleanup === 'function') cleanup()
  const finalCalls = db.from.mock.calls.length
  browser.dispatchEvent(new Event('online'))
  status?.('SUBSCRIBED')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(db.from.mock.calls.length).toBe(finalCalls)
  expect(db.removeChannel).toHaveBeenCalledWith(channel)
})

it('refreshes capacity after reconnection and keeps newer phone preferences over an in-flight recovery read', async () => {
  stored = Array.from({ length: 6 }, (_, index) => ({ ...original, id: String(index) }))
  await hooks.load!()
  const subscription = subscribeToCapacity()
  await vi.waitFor(() => expect(db.from.mock.calls.filter(([table]) => table === 'lock_screen_prefs')).toHaveLength(3))
  await new Promise(resolve => setTimeout(resolve, 0))
  subscription.emit(8)
  expect(control('New reminder').disabled).toBe(false)

  // Reconnection reads the persisted capacity even if its notification was missed.
  subscription.recover()
  await vi.waitFor(() => expect(control('New reminder').disabled).toBe(true))

  const stale = deferred<Result>()
  reads.push(stale)
  subscription.recover()
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  subscription.emit(8)
  stale.resolve({ data: stored, error: null })
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(control('New reminder').disabled).toBe(false)
  subscription.cleanup()
})

it('rolls back a failed reopen RPC before an unavailable recovery read', async () => {
  stored = [{ ...original, is_done: true }]
  await hooks.load!()
  db.rpc.mockImplementation((name: string) => {
    if (name === 'reopen_reminder') return { select: () => ({ single: () => write.promise }) }
    return Promise.resolve({ error: null })
  })
  const recovery = deferred<Result>()
  reads.push(recovery)
  control('Mark "Original" active').onClick!()
  expect(control('Complete "Original"').disabled).toBe(true)
  expect(db.update).not.toHaveBeenCalled()
  write.resolve({ error: { message: 'Reopen failed' } })
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  expect(control('Mark "Original" active').disabled).toBe(true)
  recovery.resolve({ data: null, error: { message: 'Offline read' } })
  await vi.waitFor(() => expect(control('Mark "Original" active').disabled).toBe(false))

  write = deferred()
  control('Mark "Original" active').onClick!()
  stored = [original]
  write.resolve({ error: null })
  await vi.waitFor(() => expect(control('Complete "Original"').disabled).toBe(false))
})

it('refreshes the board every 100 ms during sustained reminder notifications', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', Object.assign(new EventTarget(), { clearTimeout, setTimeout }))
  let notify!: () => void
  const channel = {
    on: vi.fn((_event, filter, callback) => {
      if (filter.table === 'reminders') notify = callback
      return channel
    }),
    subscribe: vi.fn().mockReturnThis(),
  }
  db.channel.mockReturnValue(channel)
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.advanceTimersByTimeAsync(0)
    for (let batch = 1; batch <= 3; batch++) {
      stored = [{ ...original, text: `Remote edit ${batch}` }]
      for (let i = 0; i < 10; i++) {
        notify()
        await vi.advanceTimersByTimeAsync(10)
      }
      expect(displayed()).toEqual([`Remote edit ${batch}`])
    }
    stored = [{ ...original, text: 'After cleanup' }]
    notify()
    cleanup?.()
    await vi.advanceTimersByTimeAsync(100)
    expect(displayed()).toEqual(['Remote edit 3'])
  } finally {
    cleanup?.()
    vi.useRealTimers()
  }
})

it.each(['notification', 'debounced notification', 'online', 'failed reorder'])('replays %s received during reorder reconciliation', async trigger => {
  stored.push({ ...original, id: 'other', text: 'Other', sort_order: 1 })
  await hooks.load!()
  let notify!: () => void
  const channel = {
    on: vi.fn((_event, filter, callback) => {
      if (filter.table === 'reminders') notify = callback
      return channel
    }),
    subscribe: vi.fn().mockReturnThis(),
  }
  db.channel.mockReturnValue(channel)
  render()
  const cleanup = hooks.effects.at(-1)!()
  await new Promise(resolve => setTimeout(resolve, 0))
  db.rpc.mockImplementation((name: string) => name === 'reorder_reminders' ? write.promise : Promise.resolve({ error: null }))
  const stale = deferred<Result>()
  reads.push(stale)
  // Exercise a notification whose debounce timer fires after reorder starts.
  if (trigger === 'debounced notification') notify()
  control('Move "Original" down').onClick!()
  write.resolve({ error: trigger === 'failed reorder' ? { message: 'Write failed' } : null })
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  const callsBeforeReplay = db.from.mock.calls.length
  stored = [{ ...original, text: 'Remote edit', is_done: true }, stored[1]]
  if (trigger === 'online') window.dispatchEvent(new Event('online'))
  else if (trigger !== 'debounced notification') {
    for (let i = 0; i < 10; i++) notify()
  }
  await new Promise(resolve => setTimeout(resolve, 150))
  expect(db.from.mock.calls.length).toBe(callsBeforeReplay)
  stale.resolve({ data: [original, stored[1]], error: null })
  try {
    await vi.waitFor(() => expect(displayed()).toEqual(['Other', 'Remote edit']))
    expect(control('Mark "Remote edit" active').disabled).toBe(false)
    // Finish the reconciliation with an empty page, then replay one board load (two pages and prefs).
    expect(db.from.mock.calls.length).toBe(callsBeforeReplay + 4)
  } finally {
    if (typeof cleanup === 'function') cleanup()
  }
})

// Model React attaching the rendered Edit controls after a commit. The old
// control is unmounted while editing, so restoration must use the new button.
function attachEditButtons() {
  const buttons = new Map<string, ReturnType<typeof vi.fn>>()
  for (const node of render()) {
    const label = node.props['aria-label']
    if (!label?.startsWith('Edit "')) continue
    const focus = vi.fn()
    buttons.set(label, focus)
    node.props.ref?.({ focus } as unknown as HTMLButtonElement)
  }
  return buttons
}

it.each([
  { isComposing: true, keyCode: 27 },
  { isComposing: false, keyCode: 229 },
])('keeps the edit draft when Escape belongs to the input method ($keyCode)', nativeEvent => {
  control('Edit "Original"').onClick!()
  const label = 'Edit reminder: Original'
  control(label).onChange!({ target: { value: '买牛奶' } })
  control(label).onKeyDown!({ key: 'Escape', nativeEvent })
  expect(render().find(node => node.props['aria-label'] === label)?.props.value).toBe('买牛奶')
  expect(control('Save reminder').disabled).toBe(false)
})

it.each(['Escape', 'Cancel', 'Save'])('restores the originating Edit control after %s', async action => {
  stored.push({ ...original, id: 'other', text: 'Other', sort_order: 1 })
  await hooks.load!()
  for (const focus of attachEditButtons().values()) expect(focus).not.toHaveBeenCalled()
  control('Edit "Other"').onClick!()
  expect(attachEditButtons().has('Edit "Other"')).toBe(false)
  if (action === 'Escape') control('Edit reminder: Other').onKeyDown!({ key: 'Escape', nativeEvent: { isComposing: false, keyCode: 27 } })
  else if (action === 'Cancel') control('Cancel editing').onClick!()
  else {
    control('Edit reminder: Other').onChange!({ target: { value: 'Updated' } })
    editForm().onSubmit!({ preventDefault() {} })
    expect(attachEditButtons().has('Edit "Updated"')).toBe(false)
    stored[1] = { ...stored[1], text: 'Updated' }
    write.resolve({ error: null })
    await vi.waitFor(() => expect(control('Edit "Updated"')).toBeDefined())
  }
  const buttons = attachEditButtons()
  expect(buttons.get(`Edit "${action === 'Save' ? 'Updated' : 'Other'}"`)).toHaveBeenCalledOnce()
  expect(buttons.get('Edit "Original"')).not.toHaveBeenCalled()
  // Later commits must not steal focus back from wherever the user moved it.
  for (const focus of attachEditButtons().values()) expect(focus).not.toHaveBeenCalled()
})

it('does not restore Edit focus when saving fails and the editor stays open', async () => {
  mutate('edit')
  write.resolve({ error: { message: 'Write failed' } })
  await vi.waitFor(() => expect(control('Save reminder').disabled).toBe(false))
  expect(control('Edit reminder: Original').value).toBe('Updated')
  expect(attachEditButtons().size).toBe(0)
})

function hasCopy(text: string) {
  return render().some(node => node.props.children === text)
}

it.each(['empty', 'error', 'populated'] as const)('gates the empty board copy on a %s first load', async outcome => {
  hooks.states = []
  stored = outcome === 'empty' ? [] : [{ ...original }]
  const pending = deferred<Result>()
  reads = [pending]
  expect(hasCopy('Nothing to remember.')).toBe(false)
  expect(hasCopy('Loading your board…')).toBe(true)
  const loading = hooks.load!()
  pending.resolve(
    outcome === 'error'
      ? { data: null, error: { message: 'offline' } }
      : { data: stored.map(row => ({ ...row })), error: null },
  )
  await loading
  expect(hasCopy('Loading your board…')).toBe(false)
  expect(hasCopy('Nothing to remember.')).toBe(outcome === 'empty')
  expect(hasCopy('offline')).toBe(outcome === 'error')
  expect(displayed()).toEqual(outcome === 'populated' ? ['Original'] : [])
  if (outcome === 'error') {
    control('Dismiss error').onClick!()
    expect(hasCopy('offline')).toBe(false)
    expect(hasCopy('Nothing to remember.')).toBe(false)
    expect(displayed()).toEqual([])

    stored = []
    await hooks.load!()
    expect(hasCopy('Nothing to remember.')).toBe(true)
  }
})

it.each(['reminders', 'lock_screen_prefs'] as const)('clears first-load loading when %s rejects', async table => {
  hooks.states = []
  const reminder = deferred<Result>()
  const prefs = deferred<{ data: { max_lines: number }; error: null }>()
  if (table === 'reminders') reads.push(reminder)
  else prefsReads.push(prefs)
  const pending = table === 'reminders' ? reminder : prefs
  db.channel.mockReturnValue({ on: vi.fn().mockReturnThis(), subscribe: vi.fn().mockReturnThis() })
  expect(hasCopy('Loading your board…')).toBe(true)
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.waitFor(() => expect(reads.length + prefsReads.length).toBe(0))
    pending.reject(new Error('Offline read'))
    await vi.waitFor(() => expect(hasCopy('Offline read')).toBe(true))
    expect(hasCopy('Loading your board…')).toBe(false)
  } finally {
    if (typeof cleanup === 'function') cleanup()
  }
})

it.each(['empty board', 'write error'])('clears a rejected read on reconnect with %s', async scenario => {
  stored = []
  await hooks.load!()
  if (scenario === 'write error') {
    mutate('add')
    write.resolve({ error: { message: 'Write failed' } })
    await vi.waitFor(() => expect(control('New reminder').disabled).toBe(false))
    expect(hasCopy('Write failed')).toBe(true)
  }

  const pending = deferred<Result>()
  reads.push(pending)
  db.channel.mockReturnValue({ on: vi.fn().mockReturnThis(), subscribe: vi.fn().mockReturnThis() })
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.waitFor(() => expect(reads).toHaveLength(0))
    pending.reject(new Error('offline'))
    await vi.waitFor(() => expect(hasCopy('offline')).toBe(true))
    expect(hasCopy('Nothing to remember.')).toBe(false)

    window.dispatchEvent(new Event('online'))
    await vi.waitFor(() => expect(hasCopy('offline')).toBe(false))
    if (scenario === 'empty board') {
      expect(hasCopy('Nothing to remember.')).toBe(true)
      expect(render().some(node => node.type === Alert)).toBe(false)
    } else {
      expect(hasCopy('Write failed')).toBe(true)
    }
  } finally {
    if (typeof cleanup === 'function') cleanup()
  }
})

it('preserves an unrelated write error when a read confirms a submitted draft', async () => {
  mutate('add')
  const draft = db.insert.mock.calls[0][0] as Row
  write.resolve({ error: { message: 'Lost insert acknowledgement' } })
  await vi.waitFor(() => expect(control('New reminder').disabled).toBe(false))
  expect(hasCopy('Lost insert acknowledgement')).toBe(true)

  write = deferred()
  mutate('complete')
  stored.push({ ...original, ...draft, sort_order: 1 })
  write.resolve({ error: { message: 'Completion failed' } })
  await vi.waitFor(() => expect(control('New reminder').value).toBe(''))
  expect(hasCopy('Completion failed')).toBe(true)
  expect(hasCopy('Lost insert acknowledgement')).toBe(false)
})

it('ignores an older background read rejection after a newer successful read', async () => {
  hooks.states = []
  const pending = deferred<Result>()
  reads.push(pending)
  db.channel.mockReturnValue({ on: vi.fn().mockReturnThis(), subscribe: vi.fn().mockReturnThis() })
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.waitFor(() => expect(reads).toHaveLength(0))
    stored = [{ ...original, text: 'Newer board' }]
    await hooks.load!()
    expect(displayed()).toEqual(['Newer board'])
    pending.reject(new Error('Stale read'))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(displayed()).toEqual(['Newer board'])
    expect(hasCopy('Loading your board…')).toBe(false)
    expect(hasCopy('Stale read')).toBe(false)
  } finally {
    if (typeof cleanup === 'function') cleanup()
  }
})

it('requests a server append at the integer position boundary', async () => {
  stored = [{ ...original, sort_order: 2147483647 }]
  await hooks.load!()
  mutate('add')
  expect(db.insert).toHaveBeenCalledWith({ id: expect.any(String), text: 'New', user_id: 'user', sort_order: null })
  stored = [original, { ...original, id: 'new', text: 'New', sort_order: 1 }]
  write.resolve({ error: null, data: stored.at(-1) })
  await vi.waitFor(() => expect(displayed()).toEqual(['Original', 'New']))
})

it('drops a second add while the first insert is in flight', async () => {
  control('New reminder').onChange!({ target: { value: 'New' } })
  const submit = render().find(node => node.type === 'form')!.props.onSubmit!
  submit({ preventDefault() {} })
  submit({ preventDefault() {} })
  expect(db.insert).toHaveBeenCalledTimes(1)
  expect(db.insert).toHaveBeenCalledWith({ id: expect.any(String), text: 'New', user_id: 'user', sort_order: null })
  stored = [original, { ...original, id: 'new', text: 'New', sort_order: 1 }]
  write.resolve({ error: null, data: stored.at(-1) })
  await vi.waitFor(() => expect(displayed()).toEqual(['Original', 'New']))
})

it('keeps an acknowledged add at capacity when reconciliation rejects', async () => {
  stored = Array.from({ length: 5 }, (_, index) => ({ ...original, id: String(index), sort_order: index }))
  await hooks.load!()
  const capacity = () => nodes(render().find(node => node.props.id === 'board-capacity')).find(node => node.type === 'span')?.props.children
  expect(capacity()).toEqual([5, '/', 6, ' ', 'things', ' on your mind'])
  expect(control('New reminder').disabled).toBe(false)

  const recovery = deferred<Result>()
  reads.push(recovery)
  mutate('add')
  const inserted = { ...original, id: db.insert.mock.calls[0][0].id, text: 'New', sort_order: 5 }
  stored.push(inserted)
  write.resolve({ data: inserted, error: null })
  await vi.waitFor(() => expect(reads).toHaveLength(0))
  expect(displayed().filter(text => text === 'New')).toEqual(['New'])
  recovery.reject(new Error('Offline read'))
  await vi.waitFor(() => expect(hasCopy('Offline read')).toBe(true))
  expect(displayed()).toHaveLength(6)
  expect(displayed().filter(text => text === 'New')).toEqual(['New'])
  expect(capacity()).toEqual([6, '/', 6, ' ', 'things', ' on your mind'])
  expect(control('New reminder').value).toBe('')
  expect(control('New reminder').disabled).toBe(true)
  expect(render().find(node => node.props.children === 'Add')?.props.disabled).toBe(true)
})

it('shows existing full-board copy and prevents inserts at the phone budget', async () => {
  stored = Array.from({ length: 6 }, (_, index) => ({ ...original, id: String(index) }))
  await hooks.load!()
  expect(control('New reminder').disabled).toBe(true)
  expect(control('New reminder').placeholder).toBe('Board full — combine lines instead')
  expect(hasCopy(POST_IT_HINT)).toBe(true)
  control('New reminder').onChange!({ target: { value: 'New' } })
  render().find(node => node.type === 'form')!.props.onSubmit!({ preventDefault() {} })
  expect(db.insert).not.toHaveBeenCalled()
  expect(hasCopy('Board full — combine lines instead')).toBe(true)
  expect(render().find(node => node.type === Alert)?.props.variant).toBe('default')
})

it.each(['add', 'reopen'])('shows a neutral hint for a server capacity rejection on %s', async operation => {
  if (operation === 'add') mutate('add')
  else {
    stored = [{ ...original, is_done: true }]
    await hooks.load!()
    db.rpc.mockImplementation(() => ({ select: () => ({ single: () => write.promise }) }))
    control('Mark "Original" active').onClick!()
  }
  write.resolve({ error: { message: 'Quota exceeded', details: '6 LMR_CAPACITY_REACHED' } })
  await vi.waitFor(() => expect(render().find(node => node.type === Alert)?.props.variant).toBe('default'))
  expect(hasCopy('Quota exceeded')).toBe(false)
  expect(hasCopy(POST_IT_HINT)).toBe(true)
  if (operation === 'add') expect(control('New reminder').value).toBe('New')
})

it('recognizes capacity markers in server fields and preserves unrelated errors', () => {
  for (const field of ['message', 'details', 'hint']) {
    expect(reminderErrorMessage({ message: 'Rejected', [field]: 'LMR_CAPACITY_REACHED' })).toBe(POST_IT_HINT)
  }
  expect(reminderErrorMessage({ message: 'Offline' })).toBe('Offline')
})

it('retries a committed add whose response and recovery read were lost without duplicating it', async () => {
  const submissions: string[] = []
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const row = JSON.parse(String(init?.body)) as Pick<Row, 'id' | 'text' | 'user_id' | 'sort_order'>
    const id = row.id ?? crypto.randomUUID()
    submissions.push(id)
    if (stored.some(item => item.id === id)) {
      return new Response(JSON.stringify({ code: '23505', message: 'duplicate key' }), { status: 409 })
    }
    stored.push({ ...original, ...row, id })
    if (submissions.length === 1) throw new Error('Lost acknowledgement')
    return new Response(JSON.stringify(stored.at(-1)), { status: 201 })
  })
  const client = new PostgrestClient('https://example.invalid/rest/v1', { fetch })
  const from = db.from.getMockImplementation()!
  db.from.mockImplementation(table => ({
    ...from(table),
    insert: (row: Row) => client.from('reminders').insert(row),
  }))
  const submit = () => render().find(node => node.type === 'form')!.props.onSubmit!({ preventDefault() {} })
  const recovery = deferred<Result>()
  reads.push(recovery)
  control('New reminder').onChange!({ target: { value: 'New' } })
  const first = submit()
  recovery.resolve({ data: null, error: { message: 'Offline read' } })
  await first
  expect(control('New reminder').value).toBe('New')
  await submit()
  expect(submissions).toHaveLength(2)
  expect(submissions[1]).toBe(submissions[0])
  expect(stored.filter(row => row.text === 'New').map(row => row.id)).toEqual([submissions[0]])
  expect(control('New reminder').value).toBe('')
  expect(render().some(node => node.type === Alert)).toBe(false)

  control('New reminder').onChange!({ target: { value: 'New' } })
  await submit()
  expect(submissions[2]).not.toBe(submissions[0])
  expect(stored.filter(row => row.text === 'New')).toHaveLength(2)
})

it('keeps a draft and its ID when the insert promise rejects outright', async () => {
  control('New reminder').onChange!({ target: { value: 'New' } })
  const submit = () => render().find(node => node.type === 'form')!.props.onSubmit!({ preventDefault() {} })
  const from = db.from.getMockImplementation()!
  const attempts: Row[] = []
  db.from.mockImplementation(table => ({
    ...from(table),
    insert: (row: Row) => ({ select: () => ({ single: async () => {
      attempts.push(row)
      if (attempts.length === 1) throw new Error('Offline')
      const inserted = { ...original, ...row }
      stored.push(inserted)
      return { data: inserted, error: null }
    } }) }),
  }))
  await submit()
  expect(control('New reminder').value).toBe('New')
  expect(control('New reminder').disabled).toBe(false)
  await submit()
  expect(attempts[1].id).toBe(attempts[0].id)
  expect(control('New reminder').value).toBe('')
})

it('reports a rejected sign-out and allows a successful retry', async () => {
  db.auth.signOut.mockRejectedValueOnce(new Error('storage unavailable'))
    .mockResolvedValueOnce({ error: null })
  control('Sign out').onClick!()
  await vi.waitFor(() => {
    const alert = render().find(node => node.type === Alert)
    expect(alert?.props.variant).toBe('destructive')
    expect(nodes(alert).some(node => node.props.children === 'storage unavailable')).toBe(true)
  })
  control('Sign out').onClick!()
  await vi.waitFor(() => expect(db.auth.signOut).toHaveBeenCalledTimes(2))
  expect(render().some(node => node.type === Alert)).toBe(false)
})
