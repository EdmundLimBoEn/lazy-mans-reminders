import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PostgrestClient } from '@supabase/postgrest-js'
import type { ReactElement, ReactNode } from 'react'
import { RoutineReminders } from './RoutineReminders'

// Exercise the component's real handlers with state retained between renders,
// without requiring a browser or replacing the async save/change logic.
const hooks = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0, effects: [] as Array<() => void | (() => void)>, load: undefined as undefined | (() => Promise<void>) }))
const db = vi.hoisted(() => ({ channel: vi.fn(), removeChannel: vi.fn(), from: vi.fn(), rpc: vi.fn() }))
vi.mock('./supabase', () => ({ supabase: db }))
vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = typeof initial === 'function' ? initial() : initial
    return [hooks.states[index], (value: unknown) => { hooks.states[index] = typeof value === 'function' ? value(hooks.states[index]) : value }]
  },
  useCallback: (callback: () => Promise<void>) => { hooks.load = callback; return callback },
  useRef: (initial: unknown) => {
    const index = hooks.cursor++
    if (!(index in hooks.states)) hooks.states[index] = { current: initial }
    return hooks.states[index]
  },
  useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect) },
  useMemo: (calculate: () => unknown, dependencies: unknown[]) => {
    const index = hooks.cursor++
    const previous = hooks.states[index] as { dependencies: unknown[]; value: unknown } | undefined
    if (!previous || dependencies.some((value, i) => !Object.is(value, previous.dependencies[i]))) {
      hooks.states[index] = { dependencies, value: calculate() }
    }
    return (hooks.states[index] as { value: unknown }).value
  },
}))

const routine = {
  id: 'routine-1', text: 'Original', interval_days: 7, start_date: '2026-10-19',
  local_time: '19:00', timezone: 'Asia/Singapore', enabled: true, next_run_at: '2026-10-26T11:00:00Z',
}

type Props = {
  children?: ReactNode; id?: string; type?: string; disabled?: boolean; value?: string; role?: string
  onSubmit: (event: { preventDefault: () => void }) => Promise<void>
  onClick: () => void
  onChange: (event: { target: { value: string } }) => void
}
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as ReactElement<Props>
  return [element, ...nodes(element.props.children)]
}
function render() {
  hooks.cursor = 0
  hooks.effects = []
  const tree = nodes(RoutineReminders({ userId: 'user-1' }))
  return {
    tree,
    form: tree.find(node => node.type === 'form')!.props,
    text: tree.find(node => node.props.id === 'routine-text')!.props,
    change: (id: string, value: string) => {
      const event = { target: { value } }
      tree.find(node => node.props.id === id)!.props.onChange(event)
      // React change events bubble from the input/select to the form.
      tree.find(node => node.type === 'form')!.props.onChange?.(event)
    },
    button: (label: string) => tree.find(node => node.props.children === label && node.props.onClick)!.props,
    submit: tree.find(node => node.props.type === 'submit')!.props,
    alert: tree.find(node => node.props.role === 'alert')?.props.children,
  }
}

// Support both plain mutations and edit saves that request a single returned row.
function mutationResult<T>(result: T | Promise<T>) {
  const promise = Promise.resolve(result)
  return Object.assign(promise, { select: () => ({ single: () => promise }) })
}

beforeEach(async () => {
  hooks.states = []
  db.from.mockReset()
  db.rpc.mockReset()
  db.from.mockReturnValue({ select: () => ({ eq: () => ({ order: async () => ({ data: [routine], error: null }) }) }) })
  render()
  await hooks.load!()
  render().button('Edit').onClick()
  render().text.onChange({ target: { value: 'Keep my draft' } })
})

it('renders the stored timestamp and timezone when the formatter rejects a saved timezone', async () => {
  mockRead(Promise.resolve({ data: [{ ...routine, timezone: 'Factory' }], error: null }))
  await hooks.load!()

  const view = render()
  const paragraphs = view.tree.filter(node => node.type === 'p').map(node => node.props.children)
  expect(paragraphs).toContain(routine.text)
  expect(paragraphs).toContain('Every Monday at 19:00 · Factory')
  expect(paragraphs).toContain(`Next: ${routine.next_run_at} · Factory`)
  expect(view.button('Edit').disabled).toBe(false)
  expect(view.button('Pause').disabled).toBe(false)
  expect(view.alert).toBeUndefined()
})

it('reuses saved routine content while typing and refreshes it when routine data changes', async () => {
  const routines = Array.from({ length: 50 }, (_, index) => ({ ...routine, id: `routine-${index}` }))
  const refresh = async (data: typeof routines) => {
    db.from.mockReturnValue({ select: () => ({ eq: () => ({ order: async () => ({ data, error: null }) }) }) })
    await hooks.load!()
    return render()
  }
  const format = vi.spyOn(Date.prototype, 'toLocaleString')
  try {
    const initial = await refresh(routines)
    expect(format).toHaveBeenCalledTimes(50)
    const rowContent = (view: ReturnType<typeof render>) => view.tree
      .filter(node => node.type === 'li').map(node => (node.props.children as ReactNode[])[0])
    const initialContent = rowContent(initial)
    format.mockClear()
    for (let index = 0; index < 20; index++) {
      render().change('routine-text', `Draft ${index}`)
      render().change('routine-zone', `Draft timezone ${index}`)
      const content = rowContent(render())
      content.forEach((row, i) => expect(row).toBe(initialContent[i]))
    }
    expect(format).not.toHaveBeenCalled()

    const updated = {
      ...routine, text: 'Updated routine', interval_days: 2, local_time: '08:30',
      next_run_at: '2026-11-01T08:30:00Z', timezone: 'Europe/London',
    }
    const view = await refresh([updated])
    expect(format).toHaveBeenCalledTimes(1)
    expect(format).toHaveBeenLastCalledWith(undefined, { timeZone: 'Europe/London' })
    expect(format.mock.contexts[0]).toEqual(new Date(updated.next_run_at))
    const paragraphs = view.tree.filter(node => node.type === 'p').map(node => node.props.children)
    expect(paragraphs).toContain('Updated routine')
    expect(paragraphs).toContain('Every 2 days at 08:30 · Europe/London')
    expect(paragraphs).toContain(`Next: ${format.mock.results[0].value} · Europe/London`)
    const paused = await refresh([{ ...updated, enabled: false }])
    expect(paused.tree.some(node => node.props.children === 'Paused')).toBe(true)
    expect(format).toHaveBeenCalledTimes(1)
    const empty = await refresh([])
    expect(rowContent(empty)).toEqual([])
    expect(empty.tree.some(node => node.props.children === 'No routines yet.')).toBe(true)
  } finally {
    format.mockRestore()
  }
})

it.each(['empty', 'error', 'populated'] as const)('gates the empty routine copy on a %s first load', async outcome => {
  hooks.states = []
  db.from.mockReturnValue({
    select: () => ({
      eq: () => ({
        order: async () => outcome === 'error'
          ? { data: null, error: { message: 'offline' } }
          : { data: outcome === 'populated' ? [routine] : [], error: null },
      }),
    }),
  })
  expect(render().tree.some(node => node.props.children === 'No routines yet.')).toBe(false)
  expect(render().tree.some(node => node.props.children === 'Loading routines…')).toBe(true)
  await hooks.load!()
  const view = render()
  expect(view.tree.some(node => node.props.children === 'Loading routines…')).toBe(false)
  expect(view.tree.some(node => node.props.children === 'No routines yet.')).toBe(outcome === 'empty')
  expect(view.alert).toBe(outcome === 'error' ? 'offline' : undefined)
})

it('clears initial loading when the query rejects', async () => {
  hooks.states = []
  const read = deferred<ReadResult>()
  mockRead(read.promise)
  expect(render().submit.disabled).toBe(true)
  const loading = hooks.load!()
  read.reject(new Error('Connection lost'))
  await loading

  const view = render()
  expect(view.alert).toBe('Connection lost')
  expect(view.tree.some(node => node.props.children === 'Loading routines…')).toBe(false)
  expect(view.submit.disabled).toBe(false)
})

it('only clears initial loading for the current read generation', async () => {
  hooks.states = []
  const oldest = deferred<ReadResult>()
  const older = deferred<ReadResult>()
  const newer = deferred<ReadResult>()
  mockRead(oldest.promise)
  render()
  const oldestLoad = hooks.load!()
  mockRead(older.promise)
  const olderLoad = hooks.load!()
  mockRead(newer.promise)
  const newerLoad = hooks.load!()

  oldest.resolve({ data: [routine], error: null })
  await oldestLoad
  expect(render().submit.disabled).toBe(true)
  expect(render().tree.some(node => node.props.children === 'Loading routines…')).toBe(true)

  newer.reject(new Error('Current read failed'))
  await newerLoad
  older.resolve({ data: [routine], error: null })
  await olderLoad

  const view = render()
  expect(view.alert).toBe('Current read failed')
  expect(view.tree.some(node => node.props.children === routine.text)).toBe(false)
  expect(view.tree.some(node => node.props.children === 'Loading routines…')).toBe(false)
  expect(view.submit.disabled).toBe(false)
})

it('shows the empty routine copy after a failed load recovers', async () => {
  hooks.states = []
  db.from.mockReturnValue({
    select: () => ({
      eq: () => ({
        order: async () => ({ data: null, error: { message: 'offline' } }),
      }),
    }),
  })
  await hooks.load!()
  expect(render().tree.some(node => node.props.children === 'No routines yet.')).toBe(false)
  expect(render().alert).toBe('offline')
  db.from.mockReturnValue({
    select: () => ({
      eq: () => ({
        order: async () => ({ data: [], error: null }),
      }),
    }),
  })
  await hooks.load!()
  const view = render()
  expect(view.alert).toBeUndefined()
  expect(view.tree.some(node => node.props.children === 'No routines yet.')).toBe(true)
})

it('retries a committed create with a lost response and still allows a later identical routine', async () => {
  const rows = new Map<string, typeof routine>()
  let loseResponse = true
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'GET') return Response.json([...rows.values()])

    const body = JSON.parse(String(init?.body))
    const id = body.p_id ?? body.id ?? crypto.randomUUID()
    if (!rows.has(id)) rows.set(id, { ...routine, id, text: body.p_text ?? body.text })
    if (loseResponse) {
      loseResponse = false
      throw new Error('Connection lost after commit')
    }
    return new URL(String(input)).pathname.includes('/rpc/')
      ? Response.json(rows.get(id))
      : new Response(null, { status: 201 })
  }
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))
  db.rpc.mockImplementation((name, args) => client.rpc(name, args))
  render().button('Cancel edit').onClick()
  render().change('routine-text', 'Tuesday uniform')

  await render().form.onSubmit({ preventDefault() {} })
  expect(rows.size).toBe(1)
  expect(render().alert).toContain('Connection lost after commit')
  expect(render().text.value).toBe('Tuesday uniform')
  expect(render().submit.disabled).toBe(false)

  await render().form.onSubmit({ preventDefault() {} })
  expect(rows.size).toBe(1)
  expect(render().alert).toBeUndefined()
  expect(render().text.value).toBe('')
  expect(render().tree.filter(node => node.type === 'li')).toHaveLength(1)

  render().change('routine-text', 'Tuesday uniform')
  await render().form.onSubmit({ preventDefault() {} })
  expect(rows.size).toBe(2)
})

it('reconciles a legacy UUID create acknowledgment without rendering it as a row', async () => {
  render().button('Cancel edit').onClick()
  const refresh = deferred<Response>()
  let created = { ...routine, text: 'Water plants' }
  const fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'GET') return refresh.promise
    created = { ...created, id: JSON.parse(String(init?.body)).p_id }
    return Response.json(created.id)
  })
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))
  db.rpc.mockImplementation((name, args) => client.rpc(name, args))
  render().change('routine-text', created.text)

  const saving = render().form.onSubmit({ preventDefault() {} })
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(fetch.mock.calls[1][1]?.method).toBe('GET')
  const pending = render()
  expect(pending.alert).toBeUndefined()
  expect(pending.tree.filter(node => node.type === 'li').map(row => row.key)).toEqual([routine.id])
  expect(pending.text.value).toBe('')
  expect(pending.submit.disabled).toBe(true)
  pending.change('routine-text', 'Next draft')
  expect(render().text.value).toBe('Next draft')
  await render().form.onSubmit({ preventDefault() {} })
  expect(db.rpc).toHaveBeenCalledTimes(1)

  refresh.resolve(Response.json([routine, created]))
  await saving
  const view = render()
  expect(view.tree.filter(node => node.type === 'li').map(row => row.key)).toEqual([routine.id, created.id])
  expect(view.tree.some(node => node.props.children === created.text)).toBe(true)
  expect(view.text.value).toBe('Next draft')
  expect(view.submit.disabled).toBe(false)
  expect(view.button('Edit').disabled).toBe(false)
  expect(view.alert).toBeUndefined()
  expect(db.rpc).toHaveBeenCalledTimes(1)
})

it('keeps a successful create visible when its refresh rejects', async () => {
  render().button('Cancel edit').onClick()
  mockRead(Promise.resolve({ data: [], error: null }))
  await hooks.load!()
  const created = { ...routine, text: 'Water plants', next_run_at: '2026-12-14T11:00:00Z' }
  render().change('routine-text', created.text)
  db.rpc.mockImplementationOnce((_name, args) => {
    created.id = args.p_id
    return Promise.resolve({ data: created, error: null })
  })
  const refresh = deferred<ReadResult>()
  mockRead(refresh.promise)
  const saving = render().form.onSubmit({ preventDefault() {} })
  const expectCreatedRow = () => {
    const rows = render().tree.filter(node => node.type === 'li')
    expect(rows.map(row => row.key)).toEqual([created.id])
    const paragraphs = nodes(rows[0]).filter(node => node.type === 'p').map(node => node.props.children)
    expect(paragraphs).toContain(created.text)
    expect(paragraphs).toContain(`Next: ${new Date(created.next_run_at).toLocaleString(undefined, { timeZone: created.timezone })} · ${created.timezone}`)
  }
  await vi.waitFor(expectCreatedRow)
  refresh.reject(new Error('Routine read failed'))
  await saving
  expectCreatedRow()
  expect(render().text.value).toBe('')
  expect(render().alert).toBe('Routine read failed')
  expect(render().submit.disabled).toBe(false)

  mockRead(Promise.resolve({ data: [created], error: null }))
  await hooks.load!()
  expectCreatedRow()
  expect(render().alert).toBeUndefined()
  expect(db.rpc).toHaveBeenCalledTimes(1)
})

it.each(['create', 'update'] as const)('uses the selected timezone for weekly %s start dates', async (operation) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-26T01:00:00Z'))
  try {
    if (operation === 'create') {
      render().button('Cancel edit').onClick()
      render().change('routine-text', 'Sunday reminder')
    }
    render().change('routine-weekday', '0')
    render().change('routine-time', '22:00')
    render().change('routine-zone', 'America/New_York')
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ error: null }))
    const update = vi.fn(() => query)
    if (operation === 'create') db.rpc.mockResolvedValueOnce({ error: null })
    else db.from.mockReturnValueOnce({ update })
    await render().form.onSubmit({ preventDefault() {} })
    if (operation === 'create') {
      expect(db.rpc).toHaveBeenCalledWith('create_routine_reminder', expect.objectContaining({
        p_start_date: '2026-10-25', p_local_time: '22:00', p_timezone: 'America/New_York',
      }))
    } else {
      expect(update).toHaveBeenCalledWith(expect.objectContaining({
        start_date: '2026-10-25', local_time: '22:00', timezone: 'America/New_York',
      }))
    }
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['text', 'routine-text', 'Updated text', '2026-12-07', 7],
  ['time', 'routine-time', '20:30', '2026-12-07', 7],
  ['timezone', 'routine-zone', 'America/New_York', '2026-12-07', 7],
  ['weekday', 'routine-weekday', '2', '2026-11-03', 7],
  ['cadence to days', 'routine-repeat', 'days', '2026-12-07', 7],
  ['interval', 'routine-days', '3', '2026-12-07', 3],
  ['cadence back to weekly', 'routine-repeat', 'weekly', '2026-11-02', 7],
] as const)('preserves a future seven-day start unless rescheduled via %s', async (_field, id, value, start, interval) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  try {
    const future = { ...routine, start_date: '2026-12-07', timezone: 'UTC', next_run_at: '2026-12-07T19:00:00Z' }
    db.from.mockReturnValue({ select: () => ({ eq: () => ({ order: async () => ({ data: [future], error: null }) }) }) })
    await hooks.load!()
    render().button('Edit').onClick()
    if (id === 'routine-days' || (id === 'routine-repeat' && value === 'weekly')) render().change('routine-repeat', 'days')
    render().change(id, value)
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ error: null }))
    const update = vi.fn(() => query)
    db.from.mockReturnValueOnce({ update })
    await render().form.onSubmit({ preventDefault() {} })
    if (id === 'routine-text') expect(update).toHaveBeenCalledWith({ text: value })
    else if (id === 'routine-repeat' && value === 'days') expect(update).not.toHaveBeenCalled()
    else if (id === 'routine-time') expect(update).toHaveBeenCalledWith({ local_time: value })
    else if (id === 'routine-zone') expect(update).toHaveBeenCalledWith({ timezone: value })
    else if (id === 'routine-days') expect(update).toHaveBeenCalledWith({ interval_days: interval })
    else expect(update).toHaveBeenCalledWith({ start_date: start })
  } finally {
    vi.useRealTimers()
  }
})

it.each(['start date first', 'interval first'] as const)('preserves both stale editor changes (%s)', async order => {
  let persisted = { ...routine, interval_days: 2 }
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      persisted = { ...persisted, ...JSON.parse(String(init.body)) }
      return Response.json(persisted)
    }
    return Response.json([persisted])
  })
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))

  async function openEditor(id: string, value: string) {
    hooks.states = []
    render()
    await hooks.load!()
    render().button('Edit').onClick()
    render().change(id, value)
    return hooks.states
  }

  const dateEditor = await openEditor('routine-start', '2026-12-01')
  const intervalEditor = await openEditor('routine-days', '3')
  const editors = order === 'start date first'
    ? [dateEditor, intervalEditor] : [intervalEditor, dateEditor]
  for (const editor of editors) {
    hooks.states = editor
    await render().form.onSubmit({ preventDefault() {} })
    expect(render().alert).toBeUndefined()
  }

  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(2)
  expect(persisted).toMatchObject({ interval_days: 3, start_date: '2026-12-01' })
})

it.each([
  ['text only', false, '2026-12-07'],
  ['changed weekday', true, '2026-11-03'],
] as const)('keeps the draft schedule after remote deletion (%s)', async (_case, reschedule, start) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-01T12:00:00Z'))
  try {
    const future = { ...routine, start_date: '2026-12-07', timezone: 'UTC', next_run_at: '2026-12-07T19:00:00Z' }
    mockRead(Promise.resolve({ data: [future], error: null }))
    await hooks.load!()
    render().button('Edit').onClick()
    render().change('routine-text', 'Updated text')
    mockRead(Promise.resolve({ data: [], error: null }))
    await hooks.load!()
    expect(render().submit.children).toBe('Add routine')
    expect(render().text.value).toBe('Updated text')
    if (reschedule) render().change('routine-weekday', '2')
    db.rpc.mockResolvedValueOnce({ error: null })
    mockRead(Promise.resolve({ data: [], error: null }))
    await render().form.onSubmit({ preventDefault() {} })
    expect(db.rpc).toHaveBeenCalledWith('create_routine_reminder', expect.objectContaining({
      p_text: 'Updated text', p_interval_days: 7, p_start_date: start,
    }))
  } finally {
    vi.useRealTimers()
  }
})

it.each(['create', 'update', 'pause', 'delete'] as const)('releases busy controls and preserves the draft when %s throws', async (operation) => {
  if (operation === 'create') {
    render().button('Cancel edit').onClick()
    render().text.onChange({ target: { value: 'Keep my draft' } })
  }
  let reject!: (error: Error) => void
  const pending = new Promise((_, fail) => { reject = fail })
  const query = { eq: vi.fn(), update: vi.fn(), delete: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult(pending))
  query.update.mockReturnValue(query)
  query.delete.mockReturnValue(query)
  db.from.mockReturnValue(query)
  db.rpc.mockReturnValue(pending)
  const view = render()
  const saving = operation === 'create' || operation === 'update'
    ? view.form.onSubmit({ preventDefault() {} })
    : view.button(operation === 'pause' ? 'Pause' : 'Delete routine').onClick()
  expect(render().submit.disabled).toBe(true)
  reject(new Error('Offline'))
  await saving
  // change() is invoked by a void event handler, so drain its catch/finally.
  await Promise.resolve()
  const result = render()
  expect(result.submit.disabled).toBe(false)
  expect(result.text.value).toBe('Keep my draft')
  expect(result.alert).toBe('Offline')
  if (operation !== 'create') expect(result.submit.children).toBe('Save routine')
})

it('keeps the failed save alert and draft through a background refresh until retry', async () => {
  render().button('Cancel edit').onClick()
  render().change('routine-text', 'New routine')
  db.rpc.mockResolvedValueOnce({ error: { message: 'Save failed' } })
  await render().form.onSubmit({ preventDefault() {} })
  expect(render().alert).toBe('Save failed')

  mockRead(Promise.resolve({ data: [{ ...routine, text: 'Updated elsewhere' }], error: null }))
  await hooks.load!()
  const refreshed = render()
  expect(refreshed.tree.some(node => node.props.children === 'Updated elsewhere')).toBe(true)
  expect(refreshed.text.value).toBe('New routine')
  expect(refreshed.alert).toBe('Save failed')

  db.rpc.mockResolvedValueOnce({ error: null })
  await refreshed.form.onSubmit({ preventDefault() {} })
  expect(render().text.value).toBe('')
  expect(render().alert).toBeUndefined()
})

it('releases controls and clears the saved draft if refresh throws after a save', async () => {
  const query = { eq: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ error: null }))
  db.from.mockReturnValueOnce({ update: () => query }).mockImplementationOnce(() => { throw new Error('Refresh failed') })
  await render().form.onSubmit({ preventDefault() {} })
  expect(render().submit.disabled).toBe(false)
  // The write succeeded, so keeping the draft would invite a duplicate insert.
  expect(render().text.value).toBe('')
  expect(render().alert).toBe('Refresh failed')
  await hooks.load!()
  expect(render().alert).toBeUndefined()
})

it('preserves an acknowledged rename when refresh fails and the next edit changes only the time', async () => {
  let stored = { ...routine }
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      stored = { ...stored, ...JSON.parse(String(init.body)), next_run_at: '2026-12-07T12:30:00Z' }
      return Response.json(stored)
    }
    return Response.json({ message: 'Routine read failed' }, { status: 400 })
  })
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))
  render().change('routine-text', 'Renamed routine')
  await render().form.onSubmit({ preventDefault() {} })

  const view = render()
  expect(view.text.value).toBe('')
  expect(view.submit.children).toBe('Add routine')
  expect(view.alert).toBe('Routine read failed')
  const row = view.tree.find(node => node.type === 'li')!
  const paragraphs = nodes(row).filter(node => node.type === 'p').map(node => node.props.children)
  expect(paragraphs).toContain('Renamed routine')
  expect(paragraphs).not.toContain(routine.text)
  expect(paragraphs).toContain(`Next: ${new Date(stored.next_run_at).toLocaleString(undefined, { timeZone: stored.timezone })} · ${stored.timezone}`)

  view.button('Edit').onClick()
  expect(render().text.value).toBe('Renamed routine')
  render().change('routine-time', '20:30')
  await render().form.onSubmit({ preventDefault() {} })
  expect(stored.text).toBe('Renamed routine')
  expect(stored.local_time).toBe('20:30')
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(new URL(String(fetch.mock.calls[0][0])).searchParams.get('select')).toBe('id,text,interval_days,start_date,local_time,timezone,enabled,next_run_at')
})

it.each(['completed', 'pending', 'failed'] as const)('saves a revert after a committed rename loses its response (reconciliation %s)', async reconciliation => {
  let stored = { ...routine }
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      stored = { ...stored, ...JSON.parse(String(init.body)) }
      if (stored.text === 'Renamed routine') throw new Error('Connection lost')
      return Response.json(stored)
    }
    return Response.json([stored])
  })
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))
  render().change('routine-text', 'Renamed routine')
  await render().form.onSubmit({ preventDefault() {} })
  expect(stored.text).toBe('Renamed routine')
  expect(render().submit.children).toBe('Save routine')

  stored.timezone = 'Europe/London'
  const held = deferred<ReadResult>()
  if (reconciliation === 'pending') mockRead(held.promise)
  if (reconciliation === 'failed') mockRead(Promise.resolve({ data: null, error: { message: 'Read failed' } }))
  const reading = hooks.load!()
  if (reconciliation !== 'pending') await reading
  expect(render().tree.some(node => node.props.children === 'Renamed routine')).toBe(reconciliation === 'completed')
  render().change('routine-text', routine.text)
  await render().form.onSubmit({ preventDefault() {} })

  const patches = fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')
  expect(patches.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { text: 'Renamed routine' }, { text: routine.text },
  ])
  expect(stored).toMatchObject({ text: routine.text, timezone: 'Europe/London' })
  expect(render().submit.children).toBe('Add routine')
  if (reconciliation === 'pending') {
    held.resolve({ data: [{ ...stored, text: 'Renamed routine' }], error: null })
    await reading
    expect(render().tree.some(node => node.props.children === routine.text)).toBe(true)
  }
})

it('keeps a remote rename when saving only the time in an open editor', async () => {
  let stored = { ...routine, local_time: '19:00:00' }
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      stored = { ...stored, ...JSON.parse(String(init.body)) }
      return Response.json(stored)
    }
    return Response.json([stored])
  })
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))
  await hooks.load!()
  render().button('Edit').onClick()

  stored = { ...stored, text: 'Remote rename' }
  await hooks.load!()
  expect(render().text.value).toBe(routine.text)
  expect(render().tree.some(node => node.props.children === 'Remote rename')).toBe(true)

  render().change('routine-time', '20:30')
  await render().form.onSubmit({ preventDefault() {} })

  const patches = fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')
  expect(patches).toHaveLength(1)
  expect(JSON.parse(String(patches[0][1]?.body))).toEqual({ local_time: '20:30' })
  expect(stored).toMatchObject({ text: 'Remote rename', local_time: '20:30' })
  expect(render().tree.some(node => node.props.children === 'Remote rename')).toBe(true)
  expect(render().tree.some(node => node.props.children === 'Every Monday at 20:30 · Asia/Singapore')).toBe(true)
})

it('keeps a timezone saved in another tab when a stale editor saves only the time', async () => {
  let stored = { ...routine, local_time: '19:00:00' }
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PATCH') {
      stored = { ...stored, ...JSON.parse(String(init.body)) }
      return Response.json(stored)
    }
    return Response.json([stored])
  })
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))
  await hooks.load!()
  render().button('Edit').onClick()
  const tabB = hooks.states

  hooks.states = []
  render()
  await hooks.load!()
  render().button('Edit').onClick()
  render().change('routine-zone', 'America/New_York')
  await render().form.onSubmit({ preventDefault() {} })

  hooks.states = tabB
  expect(render().tree.find(node => node.props.id === 'routine-zone')?.props.value).toBe(routine.timezone)
  render().change('routine-time', '20:30')
  await render().form.onSubmit({ preventDefault() {} })

  const patches = fetch.mock.calls.filter(([, init]) => init?.method === 'PATCH')
  expect(patches.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { timezone: 'America/New_York' }, { local_time: '20:30' },
  ])
  expect(stored).toMatchObject({ timezone: 'America/New_York', local_time: '20:30' })
})

it('clears the draft after a successful save and refresh', async () => {
  const query = { eq: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ error: null }))
  db.from.mockReturnValueOnce({ update: () => query })
  await render().form.onSubmit({ preventDefault() {} })
  expect(render().submit.disabled).toBe(false)
  expect(render().text.value).toBe('')
  expect(render().submit.children).toBe('Add routine')
})

it.each(['Pause', 'Resume'] as const)('reflects acknowledged %s even when the follow-up read fails', async action => {
  const enabled = action === 'Pause'
  mockRead(Promise.resolve({ data: [{ ...routine, enabled }], error: null }))
  await hooks.load!()

  const updated = { id: routine.id, enabled: !enabled, next_run_at: '2026-12-07T11:00:00Z' }
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
    init?.method === 'PATCH'
      ? Response.json(updated)
      : Response.json({ message: 'Routine read failed' }, { status: 400 }))
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))
  render().button(action).onClick()
  await vi.waitFor(() => expect(render().submit.disabled).toBe(false))

  const view = render()
  expect(view.alert).toBe('Routine read failed')
  expect(view.button(enabled ? 'Resume' : 'Pause').disabled).toBe(false)
  expect(view.tree.some(node => node.props.children === action && node.props.onClick)).toBe(false)
  const row = view.tree.find(node => node.type === 'li')!
  const paragraphs = nodes(row).filter(node => node.type === 'p').map(node => node.props.children)
  expect(paragraphs).toContain(routine.text)
  expect(paragraphs).toContain(enabled ? 'Paused' : `Next: ${new Date(updated.next_run_at).toLocaleString(undefined, { timeZone: routine.timezone })} · ${routine.timezone}`)
  expect(paragraphs.some(text => enabled ? String(text).startsWith('Next:') : text === 'Paused')).toBe(false)
  expect(fetch).toHaveBeenCalledTimes(2)
  const [url, init] = fetch.mock.calls[0]
  expect(new URL(String(url)).searchParams.get('select')).toBe('id,enabled,next_run_at')
  expect(JSON.parse(String(init?.body))).toEqual({ enabled: !enabled })
})

it.each(['Pause', 'Resume'])('preserves the edit draft through %s and saves it to the same routine', async action => {
  const enabled = action === 'Pause'
  mockRead(Promise.resolve({ data: [{ ...routine, enabled }], error: null }))
  await hooks.load!()
  render().change('routine-time', '20:30')

  const filter = { eq: vi.fn() }
  const update = vi.fn(() => filter)
  filter.eq.mockReturnValueOnce(filter).mockReturnValueOnce(mutationResult({ data: { ...routine, enabled: !enabled }, error: null }))
  db.from.mockReturnValueOnce({ update })
  mockRead(Promise.resolve({ data: [{ ...routine, enabled: !enabled }], error: null }))
  render().button(action).onClick()
  await vi.waitFor(() => expect(render().submit.disabled).toBe(false))

  const view = render()
  expect(update).toHaveBeenCalledWith({ enabled: !enabled })
  expect(view.button(enabled ? 'Resume' : 'Pause').disabled).toBe(false)
  expect(view.text.value).toBe('Keep my draft')
  expect(view.submit.children).toBe('Save routine')

  filter.eq.mockClear().mockReturnValueOnce(filter).mockReturnValueOnce(mutationResult({ error: null }))
  db.from.mockReturnValueOnce({ update })
  await view.form.onSubmit({ preventDefault() {} })
  expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Keep my draft', local_time: '20:30' }))
  expect(filter.eq).toHaveBeenCalledWith('id', routine.id)
  expect(render().alert).toBeUndefined()
})

it('offers to create the preserved edit draft after a refresh confirms deletion', async () => {
  const read = deferred<ReadResult>()
  mockRead(read.promise)
  const loading = hooks.load!()
  render().change('routine-text', 'Draft typed during refresh')
  read.resolve({ data: [], error: null })
  await loading

  const view = render()
  expect(view.text.value).toBe('Draft typed during refresh')
  expect(view.tree.filter(node => node.type === 'li')).toHaveLength(0)
  expect(view.submit.children).toBe('Add routine')
  expect(view.tree.some(node => node.props.children === 'Cancel edit')).toBe(false)

  db.rpc.mockResolvedValueOnce({ error: null })
  await view.form.onSubmit({ preventDefault() {} })
  expect(db.rpc).toHaveBeenCalledTimes(1)
  expect(db.rpc).toHaveBeenCalledWith('create_routine_reminder', expect.objectContaining({
    p_text: 'Draft typed during refresh',
  }))
})

it.each(['database error', 'rejection'])('preserves edit mode when refresh fails with %s', async outcome => {
  const read = deferred<ReadResult>()
  mockRead(read.promise)
  const loading = hooks.load!()
  if (outcome === 'rejection') read.reject(new Error('Offline'))
  else read.resolve({ data: null, error: { message: 'Offline' } })
  await loading

  const view = render()
  expect(view.text.value).toBe('Keep my draft')
  expect(view.submit.children).toBe('Save routine')
  expect(view.button('Cancel edit').disabled).toBe(false)
  expect(view.alert).toBe('Offline')
})

it('keeps a deleted routine draft when saving before deletion is refreshed', async () => {
  render().change('routine-repeat', 'days')
  render().change('routine-days', '3')
  render().change('routine-start', '2026-12-01')
  render().change('routine-time', '20:30')
  const message = 'Cannot coerce the result to a single JSON object'
  // Exercise the real client: a zero-row PATCH succeeds unless a single
  // returned row is requested, in which case PostgREST responds with PGRST116.
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    if (headers.get('Accept') === 'application/vnd.pgrst.object+json') {
      return new Response(JSON.stringify({ code: 'PGRST116', message, details: 'The result contains 0 rows', hint: null }), { status: 406 })
    }
    return new Response(null, { status: 204 })
  })
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockReturnValueOnce(client.from('routine_reminders'))
  await render().form.onSubmit({ preventDefault() {} })

  const view = render()
  expect(view.text.value).toBe('Keep my draft')
  expect(view.submit.children).toBe('Save routine')
  expect(view.submit.disabled).toBe(false)
  expect(view.button('Cancel edit').disabled).toBe(false)
  expect(view.alert).toBe(message)
  for (const [id, value] of [['routine-days', '3'], ['routine-start', '2026-12-01'], ['routine-time', '20:30']]) {
    expect(view.tree.find(node => node.props.id === id)!.props.value).toBe(value)
  }
  expect(fetch).toHaveBeenCalledTimes(1)
  const [url, init] = fetch.mock.calls[0]
  expect(init?.method).toBe('PATCH')
  expect(new URL(String(url)).searchParams.get('id')).toBe('eq.routine-1')
  expect(new URL(String(url)).searchParams.get('user_id')).toBe('eq.user-1')
  expect(new URL(String(url)).searchParams.get('select')).toBe('id,text,interval_days,start_date,local_time,timezone,enabled,next_run_at')
  expect(new Headers(init?.headers).get('Prefer')).toContain('return=representation')
})

it.each(['create', 'update'] as const)('preserves edits made during a pending %s', async (operation) => {
  if (operation === 'create') {
    render().button('Cancel edit').onClick()
    render().change('routine-text', 'Submitted draft')
  }
  let resolve!: (result: { error: null }) => void
  const pending = new Promise<{ error: null }>(done => { resolve = done })
  const query = { eq: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult(pending))
  const update = vi.fn(() => query)
  if (operation === 'create') db.rpc.mockReturnValueOnce(pending)
  else db.from.mockReturnValueOnce({ update })
  const saving = render().form.onSubmit({ preventDefault() {} })
  expect(render().submit.disabled).toBe(true)
  render().change('routine-text', 'New draft while saving')
  render().change('routine-time', '20:30')
  if (operation === 'create') {
    expect(db.rpc).toHaveBeenCalledWith('create_routine_reminder', expect.objectContaining({
      p_text: 'Submitted draft', p_local_time: '19:00',
    }))
  } else {
    expect(update).toHaveBeenCalledWith({ text: 'Keep my draft' })
  }
  resolve({ error: null })
  await saving
  expect(render().text.value).toBe('New draft while saving')
  expect(render().submit.disabled).toBe(false)
  expect(render().submit.children).toBe(operation === 'create' ? 'Add routine' : 'Save routine')

  // The preserved draft remains saveable, including its schedule changes.
  const nextQuery = { eq: vi.fn() }
  nextQuery.eq.mockReturnValueOnce(nextQuery).mockReturnValueOnce(mutationResult({ error: null }))
  const nextUpdate = vi.fn(() => nextQuery)
  if (operation === 'create') db.rpc.mockResolvedValueOnce({ error: null })
  else db.from.mockReturnValueOnce({ update: nextUpdate })
  await render().form.onSubmit({ preventDefault() {} })
  if (operation === 'create') {
    expect(db.rpc).toHaveBeenLastCalledWith('create_routine_reminder', expect.objectContaining({
      p_text: 'New draft while saving', p_local_time: '20:30',
    }))
    expect(db.rpc.mock.calls[1][1].p_id).not.toBe(db.rpc.mock.calls[0][1].p_id)
  } else {
    expect(nextUpdate).toHaveBeenCalledWith(expect.objectContaining({ text: 'New draft while saving', local_time: '20:30' }))
  }
  expect(render().text.value).toBe('')
})

it('preserves the draft when only its schedule changes during a save', async () => {
  let resolve!: (result: { error: null }) => void
  const pending = new Promise<{ error: null }>(done => { resolve = done })
  const query = { eq: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult(pending))
  db.from.mockReturnValueOnce({ update: () => query })
  const saving = render().form.onSubmit({ preventDefault() {} })
  render().change('routine-weekday', '3')
  resolve({ error: null })
  await saving
  expect(render().text.value).toBe('Keep my draft')
  expect(render().submit.children).toBe('Save routine')
})

it.each(['save'])('keeps the draft when %s returns a database error', async (stage) => {
  const query = { eq: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ error: stage === 'save' ? { message: 'Failed' } : null }))
  db.from.mockReturnValueOnce({ update: () => query })
  if (stage === 'refresh') {
    db.from.mockReturnValueOnce({ select: () => ({ eq: () => ({ order: async () => ({ data: null, error: { message: 'Failed' } }) }) }) })
  }
  await render().form.onSubmit({ preventDefault() {} })
  expect(render().submit.disabled).toBe(false)
  expect(render().text.value).toBe('Keep my draft')
  expect(render().alert).toBe('Failed')
})

it.each([false, true])('clears a failed edit when cancelling or switching routines (list error: %s)', async readFailed => {
  const other = { ...routine, id: 'routine-2', text: 'Other routine' }
  mockRead(Promise.resolve({ data: [routine, other], error: null }))
  await hooks.load!()
  if (readFailed) {
    mockRead(Promise.resolve({ data: null, error: { message: 'List read failed' } }))
    await hooks.load!()
  }

  async function failEdit() {
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ error: { message: 'Edit failed' } }))
    db.from.mockReturnValueOnce({ update: () => query })
    await render().form.onSubmit({ preventDefault() {} })
    expect(render().alert).toBe('Edit failed')
  }

  function expectListError() {
    const view = render()
    expect(view.alert).toBe(readFailed ? 'List read failed' : undefined)
    expect(view.tree.some(node => node.props.children === 'Retry loading routines')).toBe(readFailed)
  }

  function openOther() {
    const row = render().tree.find(node => node.type === 'li' && node.key === other.id)!
    nodes(row).find(node => node.props.children === 'Edit')!.props.onClick()
    expect(render().text.value).toBe(other.text)
    expect(render().submit.children).toBe('Save routine')
    expectListError()
  }

  await failEdit()
  render().button('Cancel edit').onClick()
  expect(render().submit.children).toBe('Add routine')
  expectListError()
  openOther()

  render().button('Edit').onClick()
  render().change('routine-text', 'Changed original')
  await failEdit()
  openOther()
})

// Start the real subscription effect and drive recovery without row notifications.
afterEach(() => { vi.unstubAllGlobals() })
it('retries failed initial and subscription reads while online without changing the draft', async () => {
  hooks.states = []
  vi.stubGlobal('window', new EventTarget())
  let status: ((value: string) => void) | undefined
  const channel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn((callback: (value: string) => void) => { status = callback; return channel }),
  }
  db.channel.mockReturnValue(channel)
  db.removeChannel.mockResolvedValue(undefined)
  let recovered = false
  const fetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>(async () =>
    recovered ? Response.json([routine]) : Response.json({ message: 'Read failed' }, { status: 400 }))
  const client = new PostgrestClient('https://example.test', { fetch })
  db.from.mockImplementation(table => client.from(table))

  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.waitFor(() => expect(render().alert).toBe('Read failed'))
    status?.('SUBSCRIBED')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(render().alert).toBe('Read failed')
    expect(render().tree.filter(node => node.type === 'li')).toHaveLength(0)
    render().change('routine-text', 'Keep my draft')
    render().change('routine-time', '20:30')

    recovered = true
    const retry = render().button('Retry loading routines')
    expect(retry.type).toBe('button')
    retry.onClick()
    await vi.waitFor(() => expect(render().alert).toBeUndefined())

    const view = render()
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'GET', 'GET'])
    expect(view.tree.filter(node => node.type === 'li').map(row => row.key)).toEqual([routine.id])
    expect(view.tree.some(node => node.props.children === routine.text)).toBe(true)
    expect(view.tree.some(node => node.props.children === 'Retry loading routines')).toBe(false)
    expect(view.text.value).toBe('Keep my draft')
    expect(view.tree.find(node => node.props.id === 'routine-time')?.props.value).toBe('20:30')
  } finally {
    if (typeof cleanup === 'function') cleanup()
  }
})

it('refreshes the owner list after a primary-key-only deletion in another tab', async () => {
  vi.stubGlobal('window', new EventTarget())
  const channel = { on: vi.fn().mockReturnThis(), subscribe: vi.fn().mockReturnThis() }
  db.channel.mockReturnValue(channel)
  const otherRoutine = { ...routine, id: 'routine-2', text: 'Remaining routine' }
  let rows = [routine, otherRoutine]
  const eq = vi.fn(() => ({ order: async () => ({ data: rows, error: null }) }))
  db.from.mockReturnValue({ select: () => ({ eq }) })

  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    const visibleIds = () => render().tree.filter(node => node.type === 'li').map(row => row.key)
    await vi.waitFor(() => expect(visibleIds()).toEqual([routine.id, otherRoutine.id]))
    const ownerFilter = { schema: 'public', table: 'routine_reminders', filter: 'user_id=eq.user-1' }
    for (const event of ['INSERT', 'UPDATE']) {
      expect(channel.on).toHaveBeenCalledWith('postgres_changes', { ...ownerFilter, event }, expect.any(Function))
    }
    const deletion = channel.on.mock.calls.find(([, filter]) =>
      filter.event === 'DELETE' && filter.table === 'routine_reminders' && !filter.filter)
    expect(deletion).toBeDefined()

    rows = [otherRoutine]
    deletion![2]({ eventType: 'DELETE', old: { id: routine.id }, new: {} })
    await vi.waitFor(() => expect(visibleIds()).toEqual([otherRoutine.id]))
    expect(eq).toHaveBeenLastCalledWith('user_id', 'user-1')
    expect(render().text.value).toBe('Keep my draft')
  } finally {
    if (typeof cleanup === 'function') cleanup()
  }
})

it.each(['SUBSCRIBED', 'online', 'pageshow'])('recovers a failed read on %s and removes recovery listeners on cleanup', async trigger => {
  const browser = new EventTarget()
  vi.stubGlobal('window', browser)
  let status: ((value: string) => void) | undefined
  const channel = {
    on: vi.fn().mockReturnThis(),
    subscribe: vi.fn((callback?: (value: string) => void) => { status = callback; return channel }),
  }
  db.channel.mockReturnValue(channel)
  db.removeChannel.mockResolvedValue(undefined)
  db.from.mockImplementation(() => {
    const query = {
      select: () => query, eq: () => query, order: () => query,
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
  db.from.mockReturnValue({ select: () => ({ eq: () => ({ order: async () => ({ data: [{ ...routine, text: 'Recovered routine' }], error: null }) }) }) })
  if (trigger === 'online') browser.dispatchEvent(new Event('online'))
  else if (trigger === 'pageshow') browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  else status?.('SUBSCRIBED')
  await vi.waitFor(() => expect(db.from.mock.calls.length).toBeGreaterThan(failedCalls))
  await new Promise(resolve => setTimeout(resolve, 0))
  hooks.cursor = 0
  expect(nodes(RoutineReminders({ userId: 'user-1' })).some(node => node.props.children === 'Recovered routine')).toBe(true)
  expect(render().text.value).toBe('Keep my draft')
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
  browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  status?.('SUBSCRIBED')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(db.from.mock.calls.length).toBe(finalCalls)
  expect(db.removeChannel).toHaveBeenCalledWith(channel)
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

type ReadResult = { data: typeof routine[] | null; error: { message: string } | null }
function mockRead(promise: Promise<ReadResult>) {
  db.from.mockReturnValueOnce({ select: () => ({ eq: () => ({ order: () => promise }) }) })
}

it.each([false, true])('clears or preserves the editor after deletion (typed during delete: %s)', async typed => {
  const deletion = deferred<{ error: null }>()
  const query = { eq: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(deletion.promise)
  db.from.mockReturnValueOnce({ delete: () => query })
  mockRead(Promise.resolve({ data: [], error: null }))

  render().button('Delete routine').onClick()
  expect(render().submit.disabled).toBe(true)
  if (typed) render().change('routine-text', 'New draft')
  deletion.resolve({ error: null })

  await vi.waitFor(() => expect(render().submit.disabled).toBe(false))
  expect(render().text.value).toBe(typed ? 'New draft' : '')
  expect(render().submit.children).toBe('Add routine')
  expect(render().tree.some(node => node.props.children === 'No routines yet.')).toBe(true)
})

it('keeps an acknowledged deletion out of the list when reconciliation rejects', async () => {
  const remaining = { ...routine, id: 'routine-2', text: 'Other routine' }
  mockRead(Promise.resolve({ data: [routine, remaining], error: null }))
  await hooks.load!()
  const rows = () => render().tree.filter(node => node.type === 'li')
  expect(rows().map(row => row.key)).toEqual([routine.id, remaining.id])

  const deletion = deferred<{ error: null }>()
  const query = { eq: vi.fn() }
  query.eq.mockReturnValueOnce(query).mockReturnValueOnce(deletion.promise)
  db.from.mockReturnValueOnce({ delete: () => query })
  const refresh = deferred<ReadResult>()
  mockRead(refresh.promise)

  render().button('Delete routine').onClick()
  render().change('routine-text', 'New draft')
  deletion.resolve({ error: null })
  await vi.waitFor(() => expect(db.from).toHaveBeenCalledTimes(4))
  expect(rows().map(row => row.key)).toEqual([remaining.id])
  refresh.reject(new Error('Routine read failed'))

  await vi.waitFor(() => expect(render().submit.disabled).toBe(false))
  expect(rows().map(row => row.key)).toEqual([remaining.id])
  expect(render().tree.some(node => node.props.children === remaining.text)).toBe(true)
  expect(render().alert).toBe('Routine read failed')
  expect(render().text.value).toBe('New draft')
  expect(render().submit.children).toBe('Add routine')
})

it('allows another routine to be edited while an acknowledged pause refresh is pending', async () => {
  const other = { ...routine, id: 'routine-2', text: 'Other routine' }
  const paused = { ...routine, enabled: false }
  const edited = { ...other, text: 'Edited other routine' }
  mockRead(Promise.resolve({ data: [routine, other], error: null }))
  await hooks.load!()
  const row = (id: string) => render().tree.find(node => node.type === 'li' && node.key === id)!
  const button = (id: string, label: string) => nodes(row(id)).find(node => node.props.children === label && node.props.onClick)!.props
  const pause = { eq: vi.fn() }
  pause.eq.mockReturnValueOnce(pause).mockReturnValueOnce(mutationResult({ data: paused, error: null }))
  db.from.mockReturnValueOnce({ update: () => pause })
  const older = deferred<ReadResult>()
  mockRead(older.promise)

  button(routine.id, 'Pause').onClick()
  await vi.waitFor(() => expect(button(routine.id, 'Resume')).toBeDefined())
  for (const label of ['Edit', 'Pause', 'Delete routine']) {
    expect(button(other.id, label).disabled).toBe(false)
  }

  button(other.id, 'Edit').onClick()
  expect(render().text.value).toBe(other.text)
  render().change('routine-text', edited.text)
  const save = { eq: vi.fn() }
  save.eq.mockReturnValueOnce(save).mockReturnValueOnce(mutationResult({ data: edited, error: null }))
  const update = vi.fn(() => save)
  db.from.mockReturnValueOnce({ update })
  mockRead(Promise.resolve({ data: [paused, edited], error: null }))
  await render().form.onSubmit({ preventDefault() {} })
  expect(update).toHaveBeenCalledExactlyOnceWith({ text: edited.text })

  older.resolve({ data: [paused, other], error: null })
  await older.promise
  await Promise.resolve()
  expect(button(routine.id, 'Resume').disabled).toBe(false)
  expect(nodes(row(other.id)).some(node => node.props.children === edited.text)).toBe(true)
})

it.each(['create', 'update', 'pause', 'resume', 'delete'])(
  '%s reconciliation survives an older read completing afterward', async operation => {
    if (operation === 'create') {
      render().button('Cancel edit').onClick()
      render().change('routine-text', 'New routine')
    }
    if (operation === 'resume') {
      mockRead(Promise.resolve({ data: [{ ...routine, enabled: false }], error: null }))
      await hooks.load!()
    }
    const stale = deferred<ReadResult>()
    mockRead(stale.promise)
    const loading = hooks.load!()
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ data: { ...routine, enabled: operation !== 'pause' }, error: null }))
    if (operation === 'create') db.rpc.mockResolvedValueOnce({ error: null })
    else db.from.mockReturnValueOnce({ update: () => query, delete: () => query })
    const saved = operation === 'delete' ? [] : [{ ...routine, text: 'Saved routine', enabled: operation !== 'pause' }]
    mockRead(Promise.resolve({ data: saved, error: null }))
    if (operation === 'create' || operation === 'update') await render().form.onSubmit({ preventDefault() {} })
    else render().button(operation === 'delete' ? 'Delete routine' : operation === 'pause' ? 'Pause' : 'Resume').onClick()
    await vi.waitFor(() => expect(render().submit.disabled).toBe(false))
    const displayed = () => render().tree.filter(node => node.type === 'li').map(node => nodes(node).filter(child => child.type === 'p').map(child => child.props.children))
    const reconciled = displayed()
    expect(reconciled).toHaveLength(saved.length)
    if (saved.length) expect(reconciled[0]).toContain('Saved routine')
    stale.resolve({ data: [routine], error: null })
    await loading
    expect(displayed()).toEqual(reconciled)
  },
)

it.each(['data', 'database error', 'rejection'])(
  'ignores stale %s at both mutation boundaries', async outcome => {
    const before = deferred<ReadResult>()
    mockRead(before.promise)
    const beforeLoad = hooks.load!()
    const write = deferred<{ error: { message: string } }>()
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult(write.promise))
    db.from.mockReturnValueOnce({ update: () => query })
    const saving = render().form.onSubmit({ preventDefault() {} })
    const settle = (read: ReturnType<typeof deferred<ReadResult>>) => {
      if (outcome === 'rejection') read.reject(new Error('Stale error'))
      else read.resolve({ data: [], error: outcome === 'database error' ? { message: 'Stale error' } : null })
    }
    settle(before)
    await beforeLoad
    expect(render().alert).toBeUndefined()
    expect(render().tree.filter(node => node.type === 'li')).toHaveLength(1)
    const during = deferred<ReadResult>()
    mockRead(during.promise)
    const duringLoad = hooks.load!()
    write.resolve({ error: { message: 'Write failed' } })
    await saving
    settle(during)
    await duringLoad
    expect(render().alert).toBe('Write failed')
    expect(render().tree.filter(node => node.type === 'li')).toHaveLength(1)
  },
)

it('keeps the newest snapshot when routine reads finish out of order', async () => {
  const older = deferred<ReadResult>()
  mockRead(older.promise)
  const loading = hooks.load!()
  mockRead(Promise.resolve({ data: [{ ...routine, enabled: false }], error: null }))
  await hooks.load!()
  expect(render().button('Resume')).toBeDefined()
  older.resolve({ data: [routine], error: null })
  await loading
  expect(render().button('Resume')).toBeDefined()
})

it.each(['create', 'update', 'pause', 'resume', 'delete'].flatMap(operation =>
  ['reconciliation first', 'realtime first'].map(order => ({ operation, order })),
))('$operation preserves overlapping successful reads ($order)', async ({ operation, order }) => {
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  let notify!: () => void
  const channel = {
    on: vi.fn((_event, _filter, callback: () => void) => { notify = callback; return channel }),
    subscribe: vi.fn(() => channel),
  }
  db.channel.mockReturnValue(channel)
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.advanceTimersByTimeAsync(0)
    if (operation === 'create') {
      render().button('Cancel edit').onClick()
      render().change('routine-text', 'New routine')
    }
    if (operation === 'resume') {
      mockRead(Promise.resolve({ data: [{ ...routine, enabled: false }], error: null }))
      await hooks.load!()
    }
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ data: { ...routine, enabled: operation !== 'pause' }, error: null }))
    if (operation === 'create') db.rpc.mockResolvedValueOnce({ error: null })
    else db.from.mockReturnValueOnce({ update: () => query, delete: () => query })
    const reconciliation = deferred<ReadResult>()
    mockRead(reconciliation.promise)
    const saving = operation === 'create' || operation === 'update'
      ? render().form.onSubmit({ preventDefault() {} })
      : render().button(operation === 'delete' ? 'Delete routine' : operation === 'pause' ? 'Pause' : 'Resume').onClick()
    await vi.advanceTimersByTimeAsync(0)
    const realtime = deferred<ReadResult>()
    mockRead(realtime.promise)
    notify()
    await vi.advanceTimersByTimeAsync(100)
    const saved = operation === 'delete' ? [] : [{ ...routine, text: 'Saved routine', enabled: operation !== 'pause' }]
    const result = { data: saved, error: null }
    const [first, second] = order === 'reconciliation first' ? [reconciliation, realtime] : [realtime, reconciliation]
    first.resolve(result)
    await vi.advanceTimersByTimeAsync(0)
    second.resolve(result)
    await vi.advanceTimersByTimeAsync(0)
    await saving
    const view = render()
    expect(view.submit.disabled).toBe(false)
    expect(view.alert).toBeUndefined()
    expect(view.tree.filter(node => node.type === 'li')).toHaveLength(saved.length)
    if (saved.length) {
      expect(view.tree.some(node => node.props.children === 'Saved routine')).toBe(true)
      expect(view.button(operation === 'pause' ? 'Resume' : 'Pause').disabled).toBe(false)
    }
  } finally {
    if (typeof cleanup === 'function') cleanup()
    vi.useRealTimers()
  }
})

it.each(['before', 'during', 'without overlap'] as const)('reconciles a failed edit with a subscription read: %s', async timing => {
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  let notify!: () => void
  const channel = {
    on: vi.fn((_event, _filter, callback: () => void) => { notify = callback; return channel }),
    subscribe: vi.fn(() => channel),
  }
  db.channel.mockReturnValue(channel)
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.advanceTimersByTimeAsync(0)
    const other = { ...routine, id: 'routine-2', text: 'Created in another tab' }
    const held = deferred<ReadResult>()
    const write = deferred<{ error: { message: string } }>()
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult(write.promise))
    const update = vi.fn(() => query)
    async function startRead() {
      mockRead(held.promise)
      notify()
      await vi.advanceTimersByTimeAsync(100)
    }
    if (timing === 'before') await startRead()
    db.from.mockReturnValueOnce({ update })
    const saving = render().form.onSubmit({ preventDefault() {} })
    if (timing === 'during') await startRead()
    const snapshot = { data: [routine, other], error: null }
    mockRead(Promise.resolve(snapshot))
    const callsBeforeFailure = db.from.mock.calls.length
    write.resolve({ error: { message: 'Validation failed' } })
    await saving
    expect(render().alert).toBe('Validation failed')
    held.resolve(snapshot)
    await vi.advanceTimersByTimeAsync(100)
    const view = render()
    expect(view.tree.filter(node => node.type === 'li').map(row => row.key)).toEqual([routine.id, other.id])
    expect(view.text.value).toBe('Keep my draft')
    expect(view.submit.children).toBe('Save routine')
    expect(view.alert).toBe('Validation failed')
    expect(update).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(db.from).toHaveBeenCalledTimes(callsBeforeFailure + 1)
  } finally {
    if (typeof cleanup === 'function') cleanup()
    vi.useRealTimers()
  }
})

it('reconciles a committed pause after its response rejects without a realtime event', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', new EventTarget())
  const channel = { on: vi.fn(() => channel), subscribe: vi.fn(() => channel) }
  db.channel.mockReturnValue(channel)
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.advanceTimersByTimeAsync(0)
    const write = deferred<never>()
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult(write.promise))
    const update = vi.fn(() => query)
    db.from.mockReturnValueOnce({ update })
    render().button('Pause').onClick()
    const callsBeforeFailure = db.from.mock.calls.length
    mockRead(Promise.resolve({ data: [{ ...routine, enabled: false }], error: null }))
    write.reject(new Error('Connection lost'))
    await vi.advanceTimersByTimeAsync(0)
    expect(render().alert).toBe('Connection lost')
    await vi.advanceTimersByTimeAsync(100)
    const view = render()
    expect(view.button('Resume').disabled).toBe(false)
    expect(view.text.value).toBe('Keep my draft')
    expect(view.submit.children).toBe('Save routine')
    expect(view.alert).toBe('Connection lost')
    expect(update).toHaveBeenCalledExactlyOnceWith({ enabled: false })
    await vi.advanceTimersByTimeAsync(1000)
    expect(db.from).toHaveBeenCalledTimes(callsBeforeFailure + 1)
  } finally {
    if (typeof cleanup === 'function') cleanup()
    vi.useRealTimers()
  }
})


it('retries a failed online read without clearing the edit error or resubmitting the draft', async () => {
  vi.useFakeTimers()
  const browser = new EventTarget()
  vi.stubGlobal('window', browser)
  const channel = { on: vi.fn(() => channel), subscribe: vi.fn(() => channel) }
  db.channel.mockReturnValue(channel)
  render()
  const cleanup = hooks.effects.at(-1)!()
  try {
    await vi.advanceTimersByTimeAsync(0)
    const query = { eq: vi.fn() }
    query.eq.mockReturnValueOnce(query).mockReturnValueOnce(mutationResult({ error: { message: 'Edit failed' } }))
    const update = vi.fn(() => query)
    db.from.mockReturnValueOnce({ update })
    await render().form.onSubmit({ preventDefault() {} })
    expect(render().alert).toBe('Edit failed')

    mockRead(Promise.resolve({ data: null, error: { message: 'Online refresh failed' } }))
    browser.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    const alerts = () => render().tree.filter(node => node.props.role === 'alert').map(node => node.props.children)
    expect(alerts()).toEqual(['Edit failed', 'Online refresh failed'])

    const callsBeforeRetry = db.from.mock.calls.length
    render().button('Retry loading routines').onClick()
    await vi.advanceTimersByTimeAsync(1000)
    const view = render()
    expect(alerts()).toEqual(['Edit failed'])
    expect(view.tree.some(node => node.props.children === 'Retry loading routines')).toBe(false)
    expect(view.text.value).toBe('Keep my draft')
    expect(view.submit.children).toBe('Save routine')
    expect(db.from).toHaveBeenCalledTimes(callsBeforeRetry + 1)
    expect(update).toHaveBeenCalledExactlyOnceWith({ text: 'Keep my draft' })
    expect(db.rpc).not.toHaveBeenCalled()
  } finally {
    if (typeof cleanup === 'function') cleanup()
    vi.useRealTimers()
  }
})
