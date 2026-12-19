import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { supabase } from './supabase'
import { localDate, routineSummary, weeklyStartDate, WEEKDAYS, type Routine } from './lib/routines'
import { isReminderTextWithinLimit } from './lib/reminderText'

type EditValues = Pick<Routine, 'text' | 'interval_days' | 'start_date' | 'local_time' | 'timezone'>

const routineColumns = 'id,text,interval_days,start_date,local_time,timezone,enabled,next_run_at'

function isRoutineRow(data: unknown): data is Routine {
  return typeof data === 'object' && data !== null &&
    'id' in data && typeof data.id === 'string' &&
    'text' in data && typeof data.text === 'string' &&
    'interval_days' in data && typeof data.interval_days === 'number' &&
    'start_date' in data && typeof data.start_date === 'string' &&
    'local_time' in data && typeof data.local_time === 'string' &&
    'timezone' in data && typeof data.timezone === 'string' &&
    'enabled' in data && typeof data.enabled === 'boolean' &&
    'next_run_at' in data && typeof data.next_run_at === 'string'
}

function formatNextRun(routine: Routine) {
  try {
    return new Date(routine.next_run_at).toLocaleString(undefined, { timeZone: routine.timezone })
  } catch {
    return routine.next_run_at
  }
}

export function RoutineReminders({ userId }: { userId: string }) {
  const [routines, setRoutines] = useState<Routine[]>([])
  const [text, setText] = useState('')
  const [cadence, setCadence] = useState<'weekly' | 'days'>('weekly')
  const [weekday, setWeekday] = useState(1)
  const [days, setDays] = useState('2')
  const [startDate, setStartDate] = useState(localDate)
  const [time, setTime] = useState('19:00')
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [readError, setReadError] = useState('')
  const [mutationError, setMutationError] = useState('')
  const [retainWeeklyStart, setRetainWeeklyStart] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const reminderInputRef = useRef<HTMLInputElement>(null)
  const editStart = useRef<EditValues | null>(null)
  const attemptedEdits = useRef(new Set<keyof EditValues>())
  const reconciledRows = useRef<Routine[] | null>(null)
  const draftRevision = useRef(0)
  const createId = useRef<string | null>(null)
  const readGeneration = useRef(0)
  const scheduleRefresh = useRef<(() => void) | null>(null)
  const routineRows = useMemo(() => routines.map(routine => ({
    routine,
    content: <>
      <p className="font-medium break-words">{routine.text}</p>
      <p className="text-sm text-muted-foreground">{routineSummary(routine)}</p>
      <p className="text-sm">{routine.enabled ? `Next: ${formatNextRun(routine)} · ${routine.timezone}` : 'Paused'}</p>
    </>,
  })), [routines])

  const load = useCallback(async (fallbackMessage?: string) => {
    const generation = ++readGeneration.current
    try {
      const { data, error } = await supabase.from('routine_reminders')
        .select(routineColumns)
        .eq('user_id', userId).order('created_at')
      if (generation !== readGeneration.current) return
      if (error) setReadError(error.message)
      else {
        setReadError('')
        const refreshed = data ?? []
        reconciledRows.current = refreshed
        setRoutines(refreshed)
        setEditingId(id => id && refreshed.some(routine => routine.id === id) ? id : null)
      }
    } catch (error) {
      if (generation === readGeneration.current) {
        setReadError(error instanceof Error ? error.message : fallbackMessage ?? String(error))
      }
    } finally {
      if (generation === readGeneration.current) setLoading(false)
    }
  }, [userId])

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let inFlight = false
    let pending = false
    let stopped = false

    function schedule() {
      if (stopped) return
      pending = true
      if (inFlight || timer !== undefined) return
      timer = setTimeout(() => void refresh(), 100)
    }

    async function refresh() {
      if (stopped) return
      clearTimeout(timer)
      timer = undefined
      if (inFlight) {
        pending = true
        return
      }
      pending = false
      inFlight = true
      try {
        await load()
      } finally {
        inFlight = false
        // Events received during this read need one fresh snapshot afterward.
        if (pending) schedule()
      }
    }

    scheduleRefresh.current = schedule
    window.addEventListener('online', refresh)
    void refresh()
    const ownerChanges = { schema: 'public', table: 'routine_reminders', filter: `user_id=eq.${userId}` }
    const channel = supabase.channel(`routines:${userId}`)
      .on('postgres_changes', { ...ownerChanges, event: 'INSERT' }, schedule)
      .on('postgres_changes', { ...ownerChanges, event: 'UPDATE' }, schedule)
      // DELETE can contain only the primary key. Always reconcile via the owner-scoped read.
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'routine_reminders' }, schedule)
      .subscribe(status => {
        if (status === 'SUBSCRIBED') void refresh()
      })
    return () => {
      stopped = true
      scheduleRefresh.current = null
      readGeneration.current += 1
      window.removeEventListener('online', refresh)
      clearTimeout(timer)
      void supabase.removeChannel(channel)
    }
  }, [load, userId])

  function invalidateRead() {
    reconciledRows.current = null
    readGeneration.current += 1
  }

  function reset() {
    editStart.current = null
    attemptedEdits.current.clear()
    createId.current = null
    setText('')
    setEditingId(null)
    setRetainWeeklyStart(false)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy || !text.trim()) return
    try { new Intl.DateTimeFormat('en', { timeZone: timezone }) } catch {
      setMutationError('Enter a valid timezone, such as Asia/Singapore.')
      return
    }
    setBusy(true)
    setMutationError('')
    const submittedRevision = draftRevision.current
    let attemptedWrite = false
    let succeeded = false
    try {
      const schedule = {
        interval_days: cadence === 'weekly' ? 7 : Number(days),
        // A draft may still retain its first firing after the original routine is deleted.
        start_date: cadence === 'weekly' && !retainWeeklyStart ? weeklyStartDate(weekday, timezone) : startDate,
        local_time: time, timezone,
      }
      const values = { text: text.trim(), ...schedule }
      const patch: Partial<EditValues> = {}
      if (editingId) {
        const original = editStart.current!
        const current = reconciledRows.current?.find(row => row.id === editingId)
        // Previously attempted fields may have committed despite a lost response.
        // Untouched fields still use the opening snapshot to preserve remote edits.
        function include<K extends keyof EditValues>(key: K, currentValue: EditValues[K] | undefined) {
          // Without a post-write snapshot, retry attempted fields even if the draft matches the old row.
          const baseline = attemptedEdits.current.has(key) ? currentValue : original[key]
          if (values[key] !== baseline) patch[key] = values[key]
        }
        include('text', current?.text.trim())
        include('interval_days', current?.interval_days)
        include('start_date', current?.start_date)
        include('local_time', current?.local_time.slice(0, 5))
        include('timezone', current?.timezone)
        if (Object.keys(patch).length === 0) {
          reset()
          return
        }
      }
      // Reads started before this write must not restore an older snapshot.
      attemptedWrite = true
      invalidateRead()
      let result
      try {
        if (editingId) {
          for (const key of Object.keys(patch) as (keyof EditValues)[]) attemptedEdits.current.add(key)
          result = await supabase.from('routine_reminders').update(patch).eq('id', editingId).eq('user_id', userId).select(routineColumns).single()
        } else {
          createId.current ??= crypto.randomUUID()
          result = await supabase.rpc('create_routine_reminder', {
            p_id: createId.current, p_user_id: userId, p_text: values.text, p_interval_days: values.interval_days,
            p_start_date: values.start_date, p_local_time: values.local_time, p_timezone: values.timezone,
          })
        }
      } finally {
        // Invalidate reads started during the write, before reconciliation begins.
        invalidateRead()
      }
      const { data, error } = result
      if (error) setMutationError(error.message)
      else {
        succeeded = true
        if (editingId) {
          editStart.current = values
          attemptedEdits.current.clear()
        }
        // Older create RPCs return only the ID; the list read supplies the row.
        if (isRoutineRow(data)) setRoutines(current => {
          if (editingId || current.some(row => row.id === data.id)) {
            return current.map(row => row.id === data.id ? data : row)
          }
          return [...current, data]
        })
        if (draftRevision.current === submittedRevision) reset()
        if (!editingId && !isRoutineRow(data)) {
          await load('Could not save routine')
          return
        }
      }
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Could not save routine')
    } finally {
      if (attemptedWrite && !succeeded) scheduleRefresh.current?.()
      setBusy(false)
    }
    if (succeeded) await load('Could not save routine')
  }

  async function change(routine: Routine, remove: boolean) {
    // Reads started before this write must not restore an older snapshot.
    invalidateRead()
    let succeeded = false
    setBusy(true)
    setMutationError('')
    const submittedRevision = draftRevision.current
    try {
      let result
      try {
        const query = supabase.from('routine_reminders')
        result = remove
          ? await query.delete().eq('id', routine.id).eq('user_id', userId)
          : await query.update({ enabled: !routine.enabled }).eq('id', routine.id).eq('user_id', userId)
            .select('id,enabled,next_run_at').single()
      } finally {
        // Invalidate reads started during the write, before reconciliation begins.
        invalidateRead()
      }
      const { data, error } = result
      if (error) setMutationError(error.message)
      else {
        succeeded = true
        if (remove) setRoutines(current => current.filter(row => row.id !== routine.id))
        else if (data) setRoutines(current => current.map(row => row.id === data.id
          ? { ...row, enabled: data.enabled, next_run_at: data.next_run_at } : row))
        if (remove && editingId === routine.id) {
          if (draftRevision.current === submittedRevision) reset()
          else setEditingId(null)
        }
      }
    } catch (error) {
      setMutationError(error instanceof Error ? error.message : 'Could not update routine')
    } finally {
      if (!succeeded) scheduleRefresh.current?.()
      setBusy(false)
    }
    if (succeeded) await load('Could not update routine')
  }

  function edit(routine: Routine) {
    setMutationError('')
    attemptedEdits.current.clear()
    editStart.current = {
      text: routine.text.trim(), interval_days: routine.interval_days, start_date: routine.start_date,
      local_time: routine.local_time.slice(0, 5), timezone: routine.timezone,
    }
    createId.current = null
    setEditingId(routine.id)
    setRetainWeeklyStart(true)
    setText(routine.text)
    setCadence(routine.interval_days === 7 ? 'weekly' : 'days')
    setWeekday(new Date(`${routine.start_date}T12:00:00`).getDay())
    setDays(String(routine.interval_days))
    setStartDate(routine.start_date)
    setTime(routine.local_time.slice(0, 5))
    setTimezone(routine.timezone)
    reminderInputRef.current?.focus()
  }

  const selectClass = 'h-9 w-full rounded-md border bg-background px-3 text-sm'
  return <section className="grid gap-4" aria-labelledby="routine-heading">
    <div className="space-y-1">
      <h2 id="routine-heading" className="text-lg font-semibold">Routine reminders</h2>
      <p className="text-sm text-muted-foreground">Repeat at the same local time. For Tuesday's uniform, choose Monday at 7 pm.</p>
      <p className="text-sm text-muted-foreground">When due, the reminder returns to your board and sends a push to your registered iPhone. Completing it keeps the routine running.</p>
    </div>
    <form onSubmit={save} onChange={() => {
      draftRevision.current += 1
      createId.current = null
    }} className="grid gap-3 rounded-lg border p-4">
      <div className="grid gap-2"><Label htmlFor="routine-text">Reminder</Label>
        <Input ref={reminderInputRef} id="routine-text" value={text} onChange={e => {
          // A rejected paste must not reset the form's create ID for a retry.
          if (!isReminderTextWithinLimit(e.target.value)) return e.stopPropagation()
          setText(e.target.value)
        }} placeholder="Prepare Tuesday's uniform" required /></div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid gap-2"><Label htmlFor="routine-repeat">Repeat</Label>
          <select id="routine-repeat" className={selectClass} value={cadence} onChange={e => { setCadence(e.target.value === 'weekly' ? 'weekly' : 'days'); setRetainWeeklyStart(false) }}>
            <option value="weekly">Every week</option><option value="days">Every N days</option>
          </select></div>
        {cadence === 'weekly' ? <div className="grid gap-2"><Label htmlFor="routine-weekday">Reminder day</Label>
          <select id="routine-weekday" className={selectClass} value={weekday} onChange={e => { setWeekday(Number(e.target.value)); setRetainWeeklyStart(false) }}>
            {WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
          </select></div> : <>
          <div className="grid gap-2"><Label htmlFor="routine-days">Number of days</Label>
            <Input id="routine-days" type="number" min="1" max="365" step="1" value={days} onChange={e => setDays(e.target.value)} required /></div>
          <div className="grid gap-2"><Label htmlFor="routine-start">Start date</Label>
            <Input id="routine-start" type="date" value={startDate} onChange={e => setStartDate(e.target.value)} required /></div>
        </>}
        <div className="grid gap-2"><Label htmlFor="routine-time">Time</Label>
          <Input id="routine-time" type="time" value={time} onChange={e => setTime(e.target.value)} required /></div>
        <div className="grid gap-2"><Label htmlFor="routine-zone">Timezone</Label>
          <Input id="routine-zone" value={timezone} onChange={e => setTimezone(e.target.value)} required /></div>
      </div>
      <p className="text-xs text-muted-foreground">The timezone stays fixed when you travel. Delivery can take up to a minute, plus network delays.</p>
      <div className="flex gap-2"><Button type="submit" disabled={busy || loading}>{busy ? 'Saving…' : editingId ? 'Save routine' : 'Add routine'}</Button>
        {editingId && <Button type="button" variant="outline" onClick={() => { setMutationError(''); reset() }} disabled={busy}>Cancel edit</Button>}</div>
    </form>
    {mutationError && <p role="alert" className="text-sm text-destructive">{mutationError}</p>}
    {readError && <p role="alert" className="text-sm text-destructive">{readError}</p>}
    {readError && <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => void load()}>Retry loading routines</Button>}
    {loading ? <p role="status" className="text-sm">Loading routines…</p>
      : routines.length > 0 ? <ul className="grid gap-3" aria-label="Routine reminders">{routineRows.map(({ routine, content }) => <li key={routine.id} className="grid gap-2 rounded-lg border p-4">
        {content}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => edit(routine)}>Edit</Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void change(routine, false)}>{routine.enabled ? 'Pause' : 'Resume'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void change(routine, true)}>Delete routine</Button>
        </div>
      </li>)}</ul>
      : mutationError || readError ? null
      : <p className="text-sm text-muted-foreground">No routines yet.</p>}
  </section>
}
