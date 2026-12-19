import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DndContext, closestCenter, PointerSensor, KeyboardSensor, useSensor, useSensors } from '@dnd-kit/core'
import { SortableContext, verticalListSortingStrategy, sortableKeyboardCoordinates } from '@dnd-kit/sortable'
import { SortableReminder } from './components/SortableReminder'
import { moveActiveReminder, persistReminderOrder } from './lib/reminderOrder'
import { connectionRefresh } from './lib/connectionRefresh'
import type { Session } from '@supabase/supabase-js'
import { ArrowDown, ArrowUp, Check, ChevronRight, Circle, CircleAlert, CircleCheck, Download, KeyRound, LogOut, Pencil, Plus, Smartphone, Trash2, X } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { SiteHeader } from '@/components/SiteHeader'
import { cn } from '@/lib/utils'
import { accountExportFilename, buildAccountExport, serializeAccountExport, type AccountExportAgentKey, type AccountExportReminder } from './lib/accountExport'
import { reminderErrorMessage, sortReminders, isAtCapacity, effectiveMaximum, POST_IT_HINT, DEFAULT_LOCK_SCREEN_MAX_LINES } from './lib/reminders'
import { ConnectedAgents } from './ConnectedAgents'
import { LegalFooterLinks } from './legalFooter'
import { AGENT_TOKEN_PLACEHOLDER, LMR_AGENT_TOKEN_VAR, MCP_URL, claudeMcpConfig, cursorMcpConfig, grokConnectorConfig, lmrAgentTokenHeaderTemplate } from './mcp'
import { supabase } from './supabase'
import { RoutineReminders } from './RoutineReminders'
import { ThemeToggle } from './ThemeToggle'

function isReminderTextWithinLimit(value: string): boolean {
  return Array.from(value).length <= 500
}

type Reminder = {
  id: string
  user_id: string
  text: string
  sort_order: number
  is_done: boolean
  created_at: string
}

type ReminderChanges = Pick<Reminder, 'is_done' | 'sort_order' | 'text'>

type DeletedAccount = { kind: 'notice-pending'; manualAppleRevocation: boolean } | { kind: 'notice-shown' }

export default function Board({ session, onNavigate, onAccountDeleted }: {
  session: Session
  onNavigate: (path: string) => void
  onAccountDeleted: (manualAppleRevocation: boolean) => void
}) {
  const [reminders, setReminders] = useState<Reminder[]>([])
  const [text, setText] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const editFocusId = useRef<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [hasLoadedReminders, setHasLoadedReminders] = useState(false)
  const [readError, setReadError] = useState('')
  const [prefsReadError, setPrefsReadError] = useState('')
  const [actionError, setActionError] = useState<{ message: string; draftId?: string } | null>(null)
  const error = readError || prefsReadError || actionError?.message || ''
  function setError(message: string, draftId?: string) {
    setActionError(message ? { message, draftId } : null)
  }
  const [adding, setAdding] = useState(false)
  const [reordering, setReordering] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null)
  const deleteButtonRef = useRef<HTMLButtonElement>(null)
  const [deletingAccount, setDeletingAccount] = useState(false)
  const [deletionError, setDeletionError] = useState('')
  const [deletedAccount, setDeletedAccount] = useState<DeletedAccount | null>(null)
  const [signOutFailed, setSignOutFailed] = useState(false)
  const accountDeleted = deletedAccount !== null
  const [exporting, setExporting] = useState(false)
  const exportGeneration = useRef(0)
  const [maxLines, setMaxLines] = useState(DEFAULT_LOCK_SCREEN_MAX_LINES)
  const prefsRead = useRef<{ running: boolean; pending: number | null; revision: number }>({ running: false, pending: null, revision: 0 })
  const loadSequence = useRef(0)
  const appliedRead = useRef(0)
  const cleanupRef = useRef({ pending: false, nextAttemptAt: 0 })
  const reorderingRef = useRef(false)
  const addingRef = useRef(false)
  const submittedDraft = useRef<{ id: string; text: string } | null>(null)
  const deferredRefreshRef = useRef<(() => void) | null>(null)
  const pendingMutationsRef = useRef(new Set<string>())
  const [pendingMutations, setPendingMutations] = useState(new Set<string>())
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  useEffect(() => {
    // Invalidate immediately, before App renders the replacement account.
    const invalidate = () => ++exportGeneration.current
    setExporting(false)
    const { data } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      if (nextSession?.user.id !== session.user.id) {
        invalidate()
        setExporting(false)
      }
    })
    return () => {
      invalidate()
      data.subscription.unsubscribe()
    }
  }, [session.user.id])

  useEffect(() => {
    if (!confirmDelete) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !deletingAccount) {
        setConfirmDelete(null)
        setDeletionError('')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmDelete, deletingAccount])

  const sorted = useMemo(() => sortReminders(reminders), [reminders])
  const active = useMemo(() => sorted.filter((item) => !item.is_done), [sorted])

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current
    const cleanup = cleanupRef.current
    if (!cleanup.pending && Date.now() >= cleanup.nextAttemptAt) {
      cleanup.pending = true
      cleanup.nextAttemptAt = Date.now() + 5 * 60 * 1000
      // Maintenance must not delay reads or mutation reconciliation.
      void (async () => {
        try {
          await supabase.rpc('delete_old_completed_reminders')
        } catch {
          // Best effort; retry on a later load after the throttle expires.
        } finally {
          cleanup.pending = false
        }
      })()
    }

    const preferences = prefsRead.current
    preferences.pending = sequence
    setPrefsReadError('')
    if (!preferences.running) {
      preferences.running = true
      void (async () => {
        while (preferences.pending !== null) {
          const prefSequence = preferences.pending
          preferences.pending = null
          const revision = preferences.revision
          try {
            const prefsResult = await supabase
              .from('lock_screen_prefs')
              .select('max_lines')
              .eq('user_id', session.user.id)
              .maybeSingle()
            if (prefSequence !== loadSequence.current || revision !== preferences.revision) continue
            if (prefsResult.error) throw prefsResult.error
            const synced = prefsResult.data?.max_lines
            if (prefsResult.data === null) {
              setMaxLines(DEFAULT_LOCK_SCREEN_MAX_LINES)
            } else if (typeof synced === 'number' && synced >= 1) {
              setMaxLines(effectiveMaximum(synced))
            }
          } catch (error) {
            if (prefSequence === loadSequence.current && revision === preferences.revision) {
              setPrefsReadError(agentKeyErrorMessage(error))
            }
          }
        }
        preferences.running = false
      })()
    }

    try {
      const refreshed: Reminder[] = []
      let lastId: string | undefined
      while (true) {
        let query = supabase
          .from('reminders')
          .select('id, user_id, text, sort_order, is_done, created_at')
          .eq('user_id', session.user.id)
          .order('id')
          .limit(1000)
        if (lastId !== undefined) query = query.gt('id', lastId)
        const { data, error: fetchError } = await query
        if (sequence !== loadSequence.current) return
        if (fetchError) throw fetchError
        // The API may return fewer rows than requested; only an empty page ends the read.
        if (!data?.length) break
        refreshed.push(...data)
        lastId = data[data.length - 1].id
      }
      setReadError('')
      appliedRead.current = sequence
      setReminders(refreshed)
      setHasLoadedReminders(true)
      if (submittedDraft.current && refreshed.some(item => item.id === submittedDraft.current?.id)) {
        const draftId = submittedDraft.current.id
        submittedDraft.current = null
        setText('')
        setActionError(current => current?.draftId === draftId ? null : current)
      }
      setEditingId(current => refreshed.some(item => item.id === current) ? current : null)
    } catch (error) {
      if (sequence === loadSequence.current) setReadError(agentKeyErrorMessage(error))
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }, [session.user.id])

  useEffect(() => {
    if (accountDeleted) return
    const preferences = prefsRead.current
    const recovery = connectionRefresh(async () => {
      if (reorderingRef.current) deferredRefreshRef.current = () => recovery.refresh()
      else await load()
    }, error => { if (error instanceof Error) setReadError(error.message) })
    let reloadTimer: number | undefined
    const channel = supabase
      .channel(`reminders:${session.user.id}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'reminders', filter: `user_id=eq.${session.user.id}` },
        () => {
          if (reorderingRef.current) {
            deferredRefreshRef.current = recovery.refresh
            return
          }
          if (reloadTimer !== undefined) return
          reloadTimer = window.setTimeout(() => {
            reloadTimer = undefined
            recovery.refresh()
          }, 100)
        },
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'lock_screen_prefs', filter: `user_id=eq.${session.user.id}` },
        ({ eventType, new: prefs }) => {
          if (eventType === 'DELETE') {
            ++preferences.revision
            recovery.refresh()
            return
          }
          if (!('user_id' in prefs) || !('max_lines' in prefs)) return
          if (prefs.user_id !== session.user.id || typeof prefs.max_lines !== 'number' || prefs.max_lines < 1) return
          ++preferences.revision
          setMaxLines(effectiveMaximum(prefs.max_lines))
          setPrefsReadError('')
        },
      )
      .subscribe(recovery.onStatus)
    return () => {
      recovery.dispose()
      preferences.pending = null
      ++preferences.revision
      deferredRefreshRef.current = null
      window.clearTimeout(reloadTimer)
      void supabase.removeChannel(channel)
    }
  }, [accountDeleted, load, session.user.id])

  async function add(event: FormEvent) {
    event.preventDefault()
    const value = text.trim()
    if (!value || adding || addingRef.current || reorderingRef.current) return
    if (isAtCapacity(active.length, maxLines)) {
      setError(POST_IT_HINT)
      return
    }
    addingRef.current = true
    ++loadSequence.current
    setAdding(true)
    setError('')
    const draft = submittedDraft.current?.text === value
      ? submittedDraft.current
      : { id: crypto.randomUUID(), text: value }
    submittedDraft.current = draft
    try {
      try {
        const { data: inserted, error: insertError } = await supabase
          .from('reminders')
          .insert({ id: draft.id, text: value, user_id: session.user.id, sort_order: null })
          .select('id, user_id, text, sort_order, is_done, created_at')
          .single()
        if (submittedDraft.current === draft) {
          if (insertError) setError(reminderErrorMessage(insertError), draft.id)
          else {
            setReminders(items => [...items.filter(item => item.id !== inserted.id), inserted])
            submittedDraft.current = null
            setText('')
          }
        }
      } catch (error) {
        if (submittedDraft.current === draft) setError(agentKeyErrorMessage(error), draft.id)
      }
      // A committed insert can report failure, including a duplicate key on retry.
      // Only a successful acknowledgement or a read of its ID consumes the draft.
      await load()
    } catch (error) {
      setError(agentKeyErrorMessage(error))
    } finally {
      addingRef.current = false
      setAdding(false)
    }
  }

  async function patch(id: string, changes: Partial<ReminderChanges>) {
    if (reorderingRef.current || pendingMutationsRef.current.has(id)) return false
    const previous = reminders.find((item) => item.id === id)
    if (!previous) return false
    const optimistic = { ...previous, ...changes }
    pendingMutationsRef.current.add(id)
    setPendingMutations(new Set(pendingMutationsRef.current))
    try {
      ++loadSequence.current
      setError('')
      setReminders((items) => items.map((item) => item.id === id ? optimistic : item))
      let failure: string | null = null
      try {
        const { error: updateError } = await (changes.is_done === false
          ? supabase.rpc('reopen_reminder', {
            p_user_id: session.user.id, p_reminder_id: id, p_text: changes.text ?? null,
          })
          : supabase.from('reminders').update(changes).eq('id', id).eq('user_id', session.user.id))
          .select('id')
          .single()
        if (updateError) failure = reminderErrorMessage(updateError)
      } catch (error) {
        failure = agentKeyErrorMessage(error)
      }
      if (failure !== null) {
        // Restore only our optimistic row; preserve any newer state from a read.
        setReminders((items) => items.map((item) => item === optimistic ? previous : item))
        setError(failure)
      } else {
        setReminders((items) => items.map((item) => item.id === id ? { ...item, ...changes } : item))
      }
      // Invalidate reads started during the write and reconcile even if its acknowledgement was lost.
      await load()
      return failure === null
    } catch (error) {
      setError(agentKeyErrorMessage(error))
      return false
    } finally {
      pendingMutationsRef.current.delete(id)
      setPendingMutations(new Set(pendingMutationsRef.current))
    }
  }

  async function remove(id: string) {
    if (reorderingRef.current || pendingMutationsRef.current.has(id)) return false
    const previous = reminders.find((item) => item.id === id)
    if (!previous) return false
    pendingMutationsRef.current.add(id)
    setPendingMutations(new Set(pendingMutationsRef.current))
    try {
      ++loadSequence.current
      setError('')
      const previousRead = appliedRead.current
      setReminders((items) => items.filter((item) => item.id !== id))
      let failure: string | null = null
      try {
        const { error: deleteError } = await supabase
          .from('reminders')
          .delete()
          .eq('id', id)
          .eq('user_id', session.user.id)
        if (deleteError) failure = deleteError.message
      } catch (error) {
        failure = agentKeyErrorMessage(error)
      }
      if (failure !== null) {
        // A newer successful read may already confirm that the row is absent.
        setReminders((items) => appliedRead.current !== previousRead || items.some((item) => item.id === id) ? items : [...items, previous])
        setError(failure)
      } else {
        setReminders((items) => items.filter((item) => item.id !== id))
      }
      await load()
      return failure === null
    } catch (error) {
      setError(agentKeyErrorMessage(error))
      return false
    } finally {
      pendingMutationsRef.current.delete(id)
      setPendingMutations(new Set(pendingMutationsRef.current))
    }
  }

  async function reorder(sourceId: string, targetId: string) {
    if (reorderingRef.current || pendingMutationsRef.current.size > 0 || editingId || adding) return
    const reordered = moveActiveReminder(reminders, sourceId, targetId)
    if (reordered === reminders) return
    ++loadSequence.current
    reorderingRef.current = true
    setReordering(true)
    setError('')
    setReminders(reordered)
    try {
      await persistReminderOrder(reordered, supabase)
    } catch (error) {
      setReminders(reminders)
      setError(error instanceof Error || (typeof error === 'object' && error && 'message' in error)
        ? String(error.message) : 'Could not reorder reminders')
    } finally {
      try {
        await load()
      } finally {
        reorderingRef.current = false
        setReordering(false)
        // Replay notifications received during the write or reconciliation read.
        const refresh = deferredRefreshRef.current
        deferredRefreshRef.current = null
        refresh?.()
      }
    }
  }

  async function move(index: number, direction: -1 | 1) {
    const target = active[index + direction]
    if (active[index] && target) await reorder(active[index].id, target.id)
  }

  async function saveEdit(id: string) {
    const value = editText.trim()
    if (value && await patch(id, { text: value })) {
      setEditingId((current) => current === id ? null : current)
    }
  }

  const activeCount = reminders.filter((item) => !item.is_done).length
  const boardFull = isAtCapacity(activeCount, maxLines)

  async function signOut() {
    setError('')
    try {
      const { error: signOutError } = await supabase.auth.signOut()
      if (signOutError) setError(signOutError.message)
    } catch (error) {
      setError(agentKeyErrorMessage(error))
    }
  }

  async function downloadMyData() {
    if (exporting) return
    const generation = exportGeneration.current
    setExporting(true)
    setError('')
    let pendingUrl: string | undefined
    try {
      const [{ data: reminderRows, error: reminderError }, { data: prefs, error: prefsError }, { data: keys, error: keyError }, { data: routines, error: routineError }] =
        await Promise.all([
          (async () => {
            const rows: AccountExportReminder[] = []
            const pageSize = 1000
            let lastId: string | undefined
            while (true) {
              let query = supabase
                .from('reminders')
                .select('id, text, sort_order, is_done, created_at')
                .eq('user_id', session.user.id)
                .order('id', { ascending: true })
                .limit(pageSize)
              // A deletion in an earlier page must not shift the next page past an unread row.
              if (lastId !== undefined) query = query.gt('id', lastId)
              const { data, error } = await query
              if (generation !== exportGeneration.current) return { data: null, error: null }
              if (error) return { data: null, error }
              if (!data?.length) return { data: rows, error: null }
              rows.push(...data)
              lastId = data[data.length - 1].id
              // Continue until empty: the API may cap pages below pageSize.
            }
          })(),
          supabase
            .from('lock_screen_prefs')
            .select('max_lines')
            .eq('user_id', session.user.id)
            .maybeSingle(),
          supabase
            .from('agent_token_clients')
            .select('id, name, created_at, last_used_at')
            .eq('user_id', session.user.id)
            .is('revoked_at', null),
          supabase.from('routine_reminders').select('id,text,interval_days,start_date,local_time,timezone,enabled,next_run_at').eq('user_id', session.user.id),
        ])
      if (generation !== exportGeneration.current) return
      if (reminderError || prefsError || keyError || routineError) {
        setError(reminderError?.message ?? prefsError?.message ?? keyError?.message ?? routineError?.message ?? 'Could not export your data.')
        return
      }
      const payload = buildAccountExport({
        email: session.user.email ?? null,
        userId: session.user.id,
        maxLines: prefs === null ? DEFAULT_LOCK_SCREEN_MAX_LINES : typeof prefs?.max_lines === 'number' ? prefs.max_lines : maxLines,
        reminders: (reminderRows ?? []) as AccountExportReminder[],
        routines: routines ?? [],
        agentKeys: (keys ?? []) as AccountExportAgentKey[],
      })
      const blob = new Blob([serializeAccountExport(payload)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      pendingUrl = url
      const link = document.createElement('a')
      link.href = url
      link.download = accountExportFilename()
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 0)
      pendingUrl = undefined
    } catch (error) {
      if (generation === exportGeneration.current) {
        setError(error instanceof Error ? error.message : 'Could not export your data.')
      }
    } finally {
      if (generation === exportGeneration.current) setExporting(false)
      if (pendingUrl !== undefined) URL.revokeObjectURL(pendingUrl)
    }
  }

  async function finishDeletedAccountSignOut(acknowledgement: DeletedAccount) {
    if (deletingAccount) return
    setDeletingAccount(true)
    setSignOutFailed(false)
    try {
      // Another tab may have replaced the account while deletion was pending.
      const { data: latest, error: sessionError } = await supabase.auth.getSession()
      if (sessionError) throw sessionError
      if (latest.session?.user.id !== session.user.id) return
      if (acknowledgement.kind === 'notice-pending') {
        onAccountDeleted(acknowledgement.manualAppleRevocation)
        setDeletedAccount({ kind: 'notice-shown' })
      }
      const { error: signOutError } = await supabase.auth.signOut({ scope: 'local' })
      if (signOutError) throw signOutError
    } catch {
      setSignOutFailed(true)
    } finally {
      setDeletingAccount(false)
    }
  }

  function dismissDeleteConfirmation() {
    if (deletingAccount) return
    setConfirmDelete(null)
    setDeletionError('')
  }

  async function deleteAccount() {
    if (!confirmDelete || deletedAccount || deletingAccount) return
    const expectedUserId = confirmDelete
    setDeletingAccount(true)
    setError('')
    setDeletionError('')
    let manualAppleRevocation: boolean
    try {
      const { data: current, error: sessionError } = await supabase.auth.getSession()
      if (sessionError) {
        setDeletionError('Could not verify your signed-in account. Please try again.')
        setDeletingAccount(false)
        return
      }
      if (current.session?.user.id !== expectedUserId) {
        setError('Your signed-in account changed. Please reopen account deletion and try again.')
        setConfirmDelete(null)
        setDeletingAccount(false)
        return
      }
      // Hosted Supabase OAuth consumes Apple's code. Our callback code is a
      // Supabase PKCE code, not a fresh Apple code; keep the manual fallback.
      const { data, error: invokeError } = await supabase.functions.invoke('delete-account', {
        method: 'POST',
        body: { expectedUserId },
      })
      if (invokeError || data?.ok !== true) {
        const { data: latest, error: latestSessionError } = await supabase.auth.getSession()
        if (latestSessionError) {
          setDeletionError('Could not verify your signed-in account. Please try again.')
          setDeletingAccount(false)
          return
        }
        if (latest.session?.user.id !== expectedUserId) {
          setConfirmDelete(null)
          setDeletingAccount(false)
          return
        }
        setDeletionError(
          invokeError?.message
            ?? 'Could not delete your account. Stay signed in and try again, or email support from the Support page.',
        )
        setDeletingAccount(false)
        return
      }
      manualAppleRevocation = data.appleRevocation === 'manual_required'
    } catch {
      setDeletionError('Could not delete your account. Stay signed in and try again, or email support from the Support page.')
      setDeletingAccount(false)
      return
    }
    const acknowledgement: DeletedAccount = { kind: 'notice-pending', manualAppleRevocation }
    ++loadSequence.current
    ++exportGeneration.current
    submittedDraft.current = null
    setReminders([])
    setText('')
    setEditingId(null)
    setEditText('')
    setMaxLines(DEFAULT_LOCK_SCREEN_MAX_LINES)
    setConfirmDelete(null)
    setDeletedAccount(acknowledgement)
    await finishDeletedAccountSignOut(acknowledgement)
  }

  return (
    <div className="board-shell mx-auto w-full max-w-2xl px-4 pb-12 sm:px-6">
      {!accountDeleted && <a
        className="sr-only z-50 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
        href="#board-main"
      >
        Skip to board
      </a>}
      <SiteHeader onNavigate={onNavigate}>
        <ThemeToggle />
        <Button variant="ghost" size="icon-sm" type="button" aria-label="Sign out" title="Sign out" disabled={deletingAccount} onClick={() => void (deletedAccount ? finishDeletedAccountSignOut(deletedAccount) : signOut())}>
          <LogOut aria-hidden="true" />
        </Button>
      </SiteHeader>

      <main className="flex flex-col gap-10 pt-8 sm:pt-12">
        {!accountDeleted && <section className="board flex flex-col gap-4" id="board-main" aria-labelledby="board-heading">
          <div className="space-y-1">
            <h1 id="board-heading" className="text-2xl font-semibold tracking-tight">Your board</h1>
            <p className="board-hint text-sm leading-relaxed text-muted-foreground" id="board-hint">{POST_IT_HINT}</p>
          </div>
          {boardFull && (
            <p className="text-sm text-muted-foreground" role="status">Board full — combine lines instead</p>
          )}
          <form className="add-form flex gap-2" onSubmit={add}>
            <div className="relative flex-1">
              <Plus className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <Input
                className="pl-9"
                value={text}
                onChange={(event) => {
                  const value = event.target.value
                  if (!isReminderTextWithinLimit(value)) return
                  if (value.trim() !== submittedDraft.current?.text) submittedDraft.current = null
                  setText(value)
                }}
                placeholder={boardFull ? 'Board full — combine lines instead' : "What shouldn't you forget?"}
                disabled={boardFull || adding || reordering}
                aria-label="New reminder"
                aria-describedby="board-hint board-capacity"
              />
            </div>
            <Button type="submit" disabled={boardFull || !text.trim() || adding || reordering} aria-busy={adding || undefined}>
              {adding ? 'Adding…' : 'Add'}
            </Button>
          </form>
          <div className="board-meta flex justify-between gap-4 text-xs text-muted-foreground" id="board-capacity" aria-live="polite">
            <span>{activeCount}/{maxLines} {activeCount === 1 ? 'thing' : 'things'} on your mind</span>
            <span className="max-sm:hidden">Capacity set by your iPhone Lock Screen</span>
          </div>
          {error && (
            <Alert variant={error === POST_IT_HINT ? "default" : "destructive"} className="pr-12">
              <CircleAlert aria-hidden="true" />
              <AlertDescription className="[overflow-wrap:anywhere]">{error}</AlertDescription>
              <Button
                variant="ghost"
                size="icon-sm"
                type="button"
                className="absolute top-1.5 right-1.5 text-current hover:text-current"
                aria-label="Dismiss error"
                onClick={() => readError ? setReadError('') : prefsReadError ? setPrefsReadError('') : setError('')}
              >
                <X aria-hidden="true" />
              </Button>
            </Alert>
          )}
          {(loading || sorted.length > 0 || (hasLoadedReminders && !error)) && (
          <div className="rounded-lg border">
            {loading ? (
              <div className="empty px-4 py-12 text-center text-sm text-muted-foreground" role="status">Loading your board…</div>
            ) : sorted.length === 0 ? (
              <div className="empty flex flex-col items-center gap-1 px-4 py-14 text-center">
                <Circle className="mb-2 size-5 text-muted-foreground" aria-hidden="true" />
                <h2 className="text-sm font-medium">Nothing to remember.</h2>
                <p className="text-sm text-muted-foreground">That's either excellent or suspicious.</p>
              </div>
            ) : (
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={({ active: dragged, over }) => {
                  if (over) void reorder(String(dragged.id), String(over.id))
                }}
              >
                <SortableContext items={active.map((item) => item.id)} strategy={verticalListSortingStrategy}>
                  <ul className="reminder-list divide-y" aria-label="Reminders" aria-busy={reordering}>
                    {sorted.map((reminder) => {
                      const pending = pendingMutations.has(reminder.id)
                      const activeIndex = active.findIndex((item) => item.id === reminder.id)
                      return (
                        <SortableReminder
                          key={reminder.id}
                          id={reminder.id}
                          text={reminder.text}
                          disabled={reordering || pendingMutations.size > 0 || adding || reminder.is_done || editingId !== null || active.length < 2}
                          showHandle={!reminder.is_done}
                        >
                          <Button
                            variant="ghost"
                            size="icon"
                            className="shrink-0 text-muted-foreground hover:text-foreground"
                            type="button"
                            aria-label={reminder.is_done ? `Mark "${reminder.text}" active` : `Complete "${reminder.text}"`}
                            aria-pressed={reminder.is_done}
                            title={reminder.is_done ? 'Mark active' : 'Complete'}
                            disabled={reordering || pending}
                            onClick={() => void patch(reminder.id, { is_done: !reminder.is_done })}
                          >
                            {reminder.is_done ? <CircleCheck aria-hidden="true" /> : <Circle aria-hidden="true" />}
                          </Button>
                          {editingId === reminder.id ? (
                            <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={(event) => { event.preventDefault(); void saveEdit(reminder.id) }}>
                              <Input
                                className="h-8"
                                value={editText}
                                disabled={pending}
                                onChange={(event) => {
                                  if (isReminderTextWithinLimit(event.target.value)) setEditText(event.target.value)
                                }}
                                onKeyDown={({ key, nativeEvent }) => {
                                  // Some browsers end composition just before the IME's final keydown.
                                  if (key === 'Escape' && !nativeEvent.isComposing && nativeEvent.keyCode !== 229) setEditingId(null)
                                }}
                                aria-label={`Edit reminder: ${reminder.text}`}
                                autoFocus
                              />
                              <Button variant="ghost" size="icon" type="submit" disabled={pending} aria-label="Save reminder" title="Save"><Check aria-hidden="true" /></Button>
                              <Button variant="ghost" size="icon" type="button" disabled={pending} aria-label="Cancel editing" title="Cancel" onClick={() => setEditingId(null)}><X aria-hidden="true" /></Button>
                            </form>
                          ) : (
                            <span
                              className={cn(
                                'reminder-text min-w-0 flex-1 text-sm leading-relaxed [overflow-wrap:anywhere]',
                                reminder.is_done && 'text-muted-foreground line-through',
                              )}
                            >
                              {reminder.text}
                            </span>
                          )}
                          {editingId !== reminder.id && (
                            <div className="flex shrink-0 items-center text-muted-foreground">
                              {!reminder.is_done && <>
                                <Button variant="ghost" size="icon" type="button" className="hover:text-foreground" aria-label={`Move "${reminder.text}" up`} title="Move up" disabled={reordering || pendingMutations.size > 0 || adding || editingId !== null || activeIndex === 0} onClick={() => void move(activeIndex, -1)}><ArrowUp aria-hidden="true" /></Button>
                                <Button variant="ghost" size="icon" type="button" className="hover:text-foreground" aria-label={`Move "${reminder.text}" down`} title="Move down" disabled={reordering || pendingMutations.size > 0 || adding || editingId !== null || activeIndex === activeCount - 1} onClick={() => void move(activeIndex, 1)}><ArrowDown aria-hidden="true" /></Button>
                              </>}
                              <Button variant="ghost" size="icon" type="button" className="hover:text-foreground" aria-label={`Edit "${reminder.text}"`} title="Edit" disabled={reordering || pending} ref={(button) => {
                                // The originating button is recreated when the editor closes.
                                if (button && editingId === null && editFocusId.current === reminder.id) {
                                  editFocusId.current = null
                                  button.focus()
                                }
                              }} onClick={() => { editFocusId.current = reminder.id; setEditingId(reminder.id); setEditText(reminder.text) }}><Pencil aria-hidden="true" /></Button>
                              <Button variant="ghost" size="icon" type="button" className="hover:text-foreground" aria-label={`Delete "${reminder.text}"`} title="Delete" disabled={reordering || pending} onClick={() => void remove(reminder.id)}><Trash2 aria-hidden="true" /></Button>
                            </div>
                          )}
                        </SortableReminder>
                      )
                    })}
                  </ul>
                </SortableContext>
              </DndContext>
            )}
          </div>
          )}
        </section>}

        {!accountDeleted && <RoutineReminders userId={session.user.id} />}

        {!accountDeleted && <AgentAccess userId={session.user.id} accessToken={session.access_token} />}

        <section className="flex flex-col gap-4" aria-labelledby="account-heading">
          <div className="space-y-1">
            <h2 id="account-heading" className="text-base font-semibold tracking-tight">Account</h2>
            {!accountDeleted && <p className="account-email truncate text-sm text-muted-foreground">{session.user.email}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {!accountDeleted && <Button
              variant="outline"
              size="sm"
              type="button"
              disabled={exporting || deletingAccount}
              onClick={() => void downloadMyData()}
            >
              <Download aria-hidden="true" />
              {exporting ? 'Preparing…' : 'Download my data'}
            </Button>}
            <Button
              variant="outline"
              size="sm"
              type="button"
              className="text-destructive hover:text-destructive"
              ref={deleteButtonRef}
              disabled={deletingAccount || deletedAccount !== null}
              onClick={() => { if (!deletedAccount) setConfirmDelete(session.user.id) }}
            >
              <Trash2 aria-hidden="true" />
              Delete account
            </Button>
          </div>
          {deletedAccount && (
            <div role="status" className="space-y-2 text-sm">
              <p>Your account was deleted.</p>
              {signOutFailed && <p>Could not sign out locally. Please retry sign-out.</p>}
              <Button variant="outline" size="sm" disabled={deletingAccount} onClick={() => void finishDeletedAccountSignOut(deletedAccount)}>
                Retry sign-out
              </Button>
            </div>
          )}
        </section>
      </main>

      <footer className="board-footer mt-16 flex flex-col items-center gap-3 border-t pt-6 text-center text-xs text-muted-foreground">
        <p className="flex items-center gap-2"><Smartphone className="size-3.5" aria-hidden="true" /> Open the app once after signing in to add the lock-screen widget.</p>
        <LegalFooterLinks onNavigate={onNavigate} />
      </footer>

      <AlertDialog
        open={confirmDelete !== null}
        onOpenChange={(open) => { if (!open) dismissDeleteConfirmation() }}
      >
        <AlertDialogContent
          className="delete-dialog sm:max-w-md"
          overlayProps={{ onClick: dismissDeleteConfirmation }}
          onCloseAutoFocus={(event) => {
            // The dialog is opened from state, not a Radix Trigger, so return focus by hand.
            event.preventDefault()
            deleteButtonRef.current?.focus()
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>Delete your account?</AlertDialogTitle>
            <AlertDialogDescription>
              This permanently removes your reminders, device registrations, lock-screen prefs,
              agent access, and sign-in. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deletionError && (
            <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">{deletionError}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingAccount}>Cancel</AlertDialogCancel>
            <Button
              variant="destructive"
              type="button"
              disabled={deletingAccount}
              onClick={() => void deleteAccount()}
            >
              {deletingAccount ? 'Deleting…' : 'Delete forever'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

type AgentTokenClient = {
  id: string
  name: string
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

function agentKeyErrorMessage(error: unknown): string {
  return typeof error === 'object' && error && 'message' in error
    ? String(error.message) : String(error)
}

export function AgentAccess({ userId, accessToken }: { userId: string; accessToken: string }) {
  const [tokens, setTokens] = useState<AgentTokenClient[]>([])
  const [name, setName] = useState('')
  const [minted, setMinted] = useState<{ id: string; value: string } | null>(null)
  type Operation = { action: 'mint' } | { action: 'revoke'; id: string } | { action: 'list' } | { action: 'refresh' }
  const [pending, setPending] = useState<Operation | null>(null)
  const busy = pending !== null
  const [error, setError] = useState('')
  const [listError, setListError] = useState('')
  const loadSequence = useRef(0)
  const operationInFlight = useRef<Operation | null>(null)

  const pendingRevocations = useRef(new Set<string>())

  const load = useCallback(async (revokedId?: string) => {
    if (revokedId) pendingRevocations.current.add(revokedId)
    const sequence = ++loadSequence.current
    try {
      const { data, error: fetchError } = await supabase
        .from('agent_token_clients')
        .select('id, name, created_at, last_used_at, revoked_at')
        .eq('user_id', userId)
        .is('revoked_at', null)
        .order('created_at', { ascending: false })
      if (sequence !== loadSequence.current) return
      if (fetchError) {
        setListError(fetchError.message)
      } else {
        setTokens(data ?? [])
        const reconciledRevocations = pendingRevocations.current
        pendingRevocations.current = new Set()
        setMinted(current => current && reconciledRevocations.has(current.id) && !data?.some(token => token.id === current.id) ? null : current)
        setListError('')
      }
    } catch (error) {
      if (sequence === loadSequence.current) setListError(agentKeyErrorMessage(error))
    }
  }, [userId])

  useEffect(() => { void load() }, [load])

  function beginOperation(operation: Operation) {
    operationInFlight.current = operation
    setPending(operation)
    return operation
  }

  function finishOperation(operation: Operation) {
    if (operationInFlight.current !== operation) return
    operationInFlight.current = null
    setPending(null)
  }

  async function refreshAfterSuccess(revokedId?: string) {
    const operation = beginOperation({ action: 'refresh' })
    try {
      await load(revokedId)
    } finally {
      finishOperation(operation)
    }
  }

  async function retryList() {
    if (operationInFlight.current) return
    const operation = beginOperation({ action: 'list' })
    try {
      await load()
    } finally {
      finishOperation(operation)
    }
  }

  async function mint(event: FormEvent) {
    event.preventDefault()
    const submittedName = name
    const trimmed = submittedName.trim()
    if (!trimmed || minted !== null || listError || operationInFlight.current) return
    const operation = beginOperation({ action: 'mint' })
    ++loadSequence.current
    setError('')
    try {
      const { data, error: rpcError } = await supabase.rpc('mint_agent_token', { p_name: trimmed })
      if (rpcError || typeof data !== 'string') {
        setError(rpcError?.message ?? 'Could not create key')
        await load()
        return
      }
      setName(current => current === submittedName ? '' : current)
      setMinted({ id: data.split('_')[1], value: data })
      await refreshAfterSuccess()
    } catch (error) {
      setError(agentKeyErrorMessage(error))
      await load()
    } finally {
      finishOperation(operation)
    }
  }

  async function revoke(id: string) {
    if (operationInFlight.current && operationInFlight.current.action !== 'refresh') return
    const operation = beginOperation({ action: 'revoke', id })
    ++loadSequence.current
    setError('')
    try {
      const { error: rpcError } = await supabase.rpc('revoke_agent_token', { p_id: id })
      if (rpcError) setError(rpcError.message)
      else {
        setTokens(current => current.filter(token => token.id !== id))
        setMinted(current => current?.id === id ? null : current)
        await refreshAfterSuccess(id)
        return
      }
      await load(id)
    } catch (error) {
      setError(agentKeyErrorMessage(error))
      await load(id)
    } finally {
      finishOperation(operation)
    }
  }

  const code = 'rounded bg-muted px-1 py-0.5 font-mono text-[0.8125em] text-foreground'
  const pre = 'overflow-x-auto rounded-md border bg-muted/50 p-3 font-mono text-xs leading-relaxed text-foreground'
  return (
    <section className="agent-access flex flex-col gap-4" aria-labelledby="agent-access-heading">
      <h2 id="agent-access-heading" className="text-base font-semibold tracking-tight">Agent access</h2>
      <ConnectedAgents accessToken={accessToken} />
      <div className="space-y-3 text-sm leading-relaxed text-muted-foreground">
        <p>
          Grok, Cursor, Claude, and Codex can finish <code className={code}>/connect</code>. Add the plugin or paste
          {' '}<span className="[overflow-wrap:anywhere] text-foreground">{MCP_URL}</span>, then sign in when asked. That is the usual path. No tokens to copy.
        </p>
        <p>
          For hosts that cannot use OAuth, mint a key under Advanced, then set
          {' '}<code className={cn(code, '[overflow-wrap:anywhere]')}>Authorization: Bearer {AGENT_TOKEN_PLACEHOLDER}</code>
          {' '}(or plugin variable <code className={code}>{LMR_AGENT_TOKEN_VAR}</code>).
        </p>
      </div>
      <details className="agent-snippets group rounded-lg border text-sm">
        <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 font-medium select-none [&::-webkit-details-marker]:hidden">
          <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
          Advanced: personal keys
        </summary>
        <div className="flex flex-col gap-4 border-t px-4 py-4 text-muted-foreground">
          <p className="leading-relaxed">
            Mint a key below, then paste it once into the header or <code className={code}>{LMR_AGENT_TOKEN_VAR}</code>.
            Shown once. Revoke anytime.
          </p>
          <form className="agent-key-form flex gap-2 max-sm:flex-col" onSubmit={mint}>
            <Label className="sr-only" htmlFor="agent-key-name">Key name</Label>
            <Input
              id="agent-key-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Cursor, Codex, Grok Bot…"
              maxLength={64}
              autoComplete="off"
            />
            <Button type="submit" disabled={busy || minted !== null || !!listError || !name.trim()}>
              {pending?.action === 'mint' ? 'Creating…' : 'Create key'}
            </Button>
          </form>
          {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
          {listError && (
            <div className="space-y-2">
              <p className="text-sm text-destructive" role="alert">{listError}</p>
              <Button variant="outline" size="sm" type="button" disabled={busy} onClick={() => void retryList()}>
                {pending?.action === 'list' ? 'Retrying…' : 'Retry key list'}
              </Button>
            </div>
          )}
          {minted && (
            <Alert role="status" className="minted-key">
              <KeyRound aria-hidden="true" />
              <AlertDescription className="w-full gap-2 text-foreground">
                <p>Copy this now. It will not be shown again.</p>
                <Input readOnly className="font-mono text-xs" value={minted.value} onFocus={(event) => event.currentTarget.select()} aria-label="New agent token" />
                <Button variant="outline" size="sm" type="button" onClick={() => setMinted(null)}>I saved it</Button>
              </AlertDescription>
            </Alert>
          )}
          {tokens.length > 0 && (
            <ul className="agent-token-list divide-y rounded-md border" aria-label="Active agent keys">
              {tokens.map((token) => (
                <li key={token.id} className="flex items-center justify-between gap-4 px-3 py-2.5">
                  <div className="grid min-w-0 gap-0.5">
                    <strong className="truncate text-sm font-medium text-foreground">{token.name}</strong>
                    <span className="text-xs">Created {new Date(token.created_at).toLocaleString()}</span>
                    {token.last_used_at && <span className="text-xs">Last used {new Date(token.last_used_at).toLocaleString()}</span>}
                  </div>
                  <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" type="button" disabled={busy && pending?.action !== 'refresh'} onClick={() => void revoke(token.id)}>
                    {pending?.action === 'revoke' && pending.id === token.id ? 'Revoking…' : 'Revoke'}
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="grid gap-2">
            <p>Cursor <code className={code}>~/.cursor/mcp.json</code></p>
            <pre className={pre}>{cursorMcpConfig(MCP_URL)}</pre>
          </div>
          <div className="grid gap-2">
            <p>Claude Code / Codex <code className={code}>.mcp.json</code></p>
            <pre className={pre}>{claudeMcpConfig(MCP_URL)}</pre>
          </div>
          <div className="grid gap-2">
            <p>Grok Bot: Settings → Plugins → custom connector. Add the URL and sign in when prompted.</p>
            <pre className={pre}>{grokConnectorConfig(MCP_URL)}</pre>
          </div>
          <p className="leading-relaxed">
            Plugin hosts can set <code className={code}>{LMR_AGENT_TOKEN_VAR}</code> instead of pasting the header:
            {' '}<code className={cn(code, '[overflow-wrap:anywhere]')}>{lmrAgentTokenHeaderTemplate()}</code>
          </p>
        </div>
      </details>
    </section>
  )
}

