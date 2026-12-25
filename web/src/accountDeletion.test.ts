import { beforeEach, expect, it, vi } from 'vitest'
import type { ReactElement, ReactNode } from 'react'
import type { Session } from '@supabase/supabase-js'
import App from './App'
import Board from './Board'
import { RoutineReminders } from './RoutineReminders'
import { AlertDialogContent } from './components/ui/alert-dialog'

const hooks = vi.hoisted(() => ({ states: [] as unknown[], cursor: 0 }))
const db = vi.hoisted(() => ({
  auth: { getSession: vi.fn(), signOut: vi.fn() },
  functions: { invoke: vi.fn() },
}))
vi.mock('./supabase', () => ({ supabase: db }))
vi.mock('@dnd-kit/core', async (original) => ({
  ...await original<typeof import('@dnd-kit/core')>(),
  useSensor: () => null,
  useSensors: () => [],
}))
vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = hooks.cursor++
    const states = hooks.states
    if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
    return [states[index], (value: unknown) => { states[index] = value }]
  },
  useRef: (current: unknown) => ({ current }),
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback,
  useEffect: () => {},
}))

type Props = { role?: string; disabled?: boolean; children?: ReactNode; open?: boolean; onClick?: () => void; session?: Session; onOpenChange?: (open: boolean) => void }
function nodes(node: ReactNode): ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(nodes)
  if (!node || typeof node !== 'object' || !('props' in node)) return []
  const element = node as ReactElement<Props>
  return [element, ...nodes(element.props.children)]
}
const session = (id: string) => ({ user: { id, email: `${id}@example.com` }, access_token: `token-${id}` }) as Session
const onAccountDeleted = vi.fn()
let boardStates: unknown[]
let previousKey: string | null | undefined
let appStates: unknown[]
function render(userId: string) {
  appStates[1] = session(userId)
  hooks.states = appStates
  hooks.cursor = 0
  const appTree = nodes(App())
  const board = appTree.find(node => node.props.session)!
  if (board.key !== previousKey) boardStates = []
  previousKey = board.key
  hooks.states = boardStates
  hooks.cursor = 0
  const props = board.props as Parameters<typeof Board>[0]
  const tree = nodes(Board({ ...props, onAccountDeleted: (manual) => {
    onAccountDeleted(manual)
    props.onAccountDeleted(manual)
  } }))
  const button = (label: string) => tree.find(node => node.props.onClick && nodes(node).some(child =>
    child.props.children === label || (Array.isArray(child.props.children) && child.props.children.includes(label)),
  ))!
  const dialog = tree.find(node => node.type === AlertDialogContent)!
  return {
    dialogAlert: nodes(dialog).find(node => node.props.role === 'alert')?.props.children,
    open: tree.find(node => typeof node.props.open === 'boolean')!.props.open,
    click: (label: string) => button(label).props.onClick!(),
    disabled: (label: string) => button(label).props.disabled,
    dismiss: () => tree.find(node => typeof node.props.open === 'boolean')!.props.onOpenChange!(false),
    hasRoutines: tree.some(node => node.type === RoutineReminders),
    hasAgentAccess: tree.some(node => 'accessToken' in node.props),
    text: [...appTree, ...tree].map(node => node.props.children).filter(child => typeof child === 'string'),
  }
}

beforeEach(() => {
  vi.stubGlobal('window', { location: { pathname: '/' } })
  vi.clearAllMocks()
  boardStates = []
  appStates = ['/', session('A'), true, '', false]
  previousKey = undefined
  db.auth.signOut.mockResolvedValue({ error: null })
  db.auth.getSession.mockResolvedValue({ data: { session: session('A') }, error: null })
  db.functions.invoke.mockResolvedValue({ data: { ok: true }, error: null })
})

it('resets the open deletion confirmation on an account identity change', () => {
  render('A').click('Delete account')
  expect(render('A').open).toBe(true)
  expect(render('B').open).toBe(false)
})

it('shows endpoint errors inside the open deletion alert dialog and clears them on retry or dismissal', async () => {
  const error = 'Deletion temporarily unavailable'
  db.functions.invoke.mockResolvedValueOnce({ data: null, error: new Error(error) })
  render('A').click('Delete account')
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(render('A').dialogAlert).toBe(error))
  const failed = render('A')
  expect(failed.open).toBe(true)
  expect(failed.disabled('Delete forever')).toBe(false)
  expect(db.auth.signOut).not.toHaveBeenCalled()

  db.functions.invoke.mockResolvedValueOnce({ data: null, error: new Error(error) })
  failed.click('Delete forever')
  expect(render('A').dialogAlert).toBeUndefined()
  expect(render('A').disabled('Deleting…')).toBe(true)
  await vi.waitFor(() => expect(render('A').dialogAlert).toBe(error))
  render('A').dismiss()
  expect(render('A').open).toBe(false)
  render('A').click('Delete account')
  expect(render('A').dialogAlert).toBeUndefined()
})

it('keeps a failed deletion open when session verification fails and checks the account again on retry', async () => {
  db.auth.getSession
    .mockResolvedValueOnce({ data: { session: session('A') }, error: null })
    .mockResolvedValueOnce({ data: { session: null }, error: new Error('Session unavailable') })
  db.functions.invoke.mockResolvedValueOnce({ data: null, error: new Error('Deletion failed') })
  render('A').click('Delete account')
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(render('A').dialogAlert).toBe('Could not verify your signed-in account. Please try again.'))
  const failed = render('A')
  expect(failed.open).toBe(true)
  expect(failed.disabled('Delete forever')).toBe(false)
  expect(db.functions.invoke).toHaveBeenCalledTimes(1)
  expect(db.auth.getSession).toHaveBeenCalledTimes(2)

  db.auth.getSession.mockResolvedValueOnce({ data: { session: session('B') }, error: null })
  failed.click('Delete forever')
  await vi.waitFor(() => expect(render('A').open).toBe(false))
  expect(db.auth.getSession).toHaveBeenCalledTimes(3)
  expect(db.functions.invoke).toHaveBeenCalledTimes(1)
  expect(db.auth.signOut).not.toHaveBeenCalled()
})

it('releases deletion busy state when getSession rejects', async () => {
  db.auth.getSession.mockRejectedValue(
    new DOMException('The quota has been exceeded.', 'QuotaExceededError'),
  )
  render('A').click('Delete account')
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(render('A').text).toContain(
    'Could not delete your account. Stay signed in and try again, or email support from the Support page.',
  ))
  expect(db.functions.invoke).not.toHaveBeenCalled()
  expect(db.auth.signOut).not.toHaveBeenCalled()
  const view = render('A')
  expect(view.open).toBe(true)
  view.dismiss()
  expect(render('A').open).toBe(false)
})

it('aborts with a plain message when the session changes before confirmation', async () => {
  render('A').click('Delete account')
  db.auth.getSession.mockResolvedValue({ data: { session: session('B') }, error: null })
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(render('A').text).toContain('Your signed-in account changed. Please reopen account deletion and try again.'))
  expect(db.functions.invoke).not.toHaveBeenCalled()
  expect(db.auth.signOut).not.toHaveBeenCalled()
  expect(render('A').open).toBe(false)
})

it('sends the initiating identity with a matching deletion request', async () => {
  render('A').click('Delete account')
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(db.functions.invoke).toHaveBeenCalledWith('delete-account', {
    method: 'POST', body: { expectedUserId: 'A' },
  }))
})

it.each(['replacement', 'signed out', 'session error'])('ignores a delayed successful deletion after %s', async (change) => {
  let finish!: (result: { data: { ok: boolean; appleRevocation: string }; error: null }) => void
  db.functions.invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  render('A').click('Delete account')
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(db.functions.invoke).toHaveBeenCalledTimes(1))

  db.auth.getSession.mockResolvedValue({
    data: { session: change === 'replacement' ? session('B') : null },
    error: change === 'session error' ? new Error('Session unavailable') : null,
  })
  if (change === 'replacement') render('B')
  finish({ data: { ok: true, appleRevocation: 'manual_required' }, error: null })
  await new Promise(resolve => setTimeout(resolve, 0))

  expect(onAccountDeleted).not.toHaveBeenCalled()
  expect(db.auth.signOut).not.toHaveBeenCalled()
})

it.each([false, true])('completes deletion for the initiating account (manual Apple revocation: %s)', async (manual) => {
  db.functions.invoke.mockResolvedValue({
    data: { ok: true, appleRevocation: manual ? 'manual_required' : 'revoked' }, error: null,
  })
  db.auth.getSession.mockResolvedValueOnce({ data: { session: session('A') }, error: null })
    .mockResolvedValue({ data: { session: { ...session('A'), access_token: 'refreshed-A' } }, error: null })
  render('A').click('Delete account')
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(db.auth.signOut).toHaveBeenCalledWith({ scope: 'local' }))
  expect(onAccountDeleted).toHaveBeenCalledExactlyOnceWith(manual)
  expect(render('A').open).toBe(false)
})

it.each(['thrown', 'returned'])('retries only local sign-out after a %s sign-out error', async (failure) => {
  db.functions.invoke.mockResolvedValue({ data: { ok: true, appleRevocation: 'manual_required' }, error: null })
  if (failure === 'thrown') db.auth.signOut.mockRejectedValueOnce(new Error('Storage unavailable'))
  else db.auth.signOut.mockResolvedValueOnce({ error: new Error('Storage unavailable') })

  render('A')
  boardStates[0] = [{ id: 'reminder-1', user_id: 'A', text: 'Cached reminder', sort_order: 0, is_done: false, created_at: '' }]
  boardStates[4] = false
  const before = render('A')
  expect(before.text).toContain('Cached reminder')
  expect(before.hasRoutines).toBe(true)
  expect(before.hasAgentAccess).toBe(true)
  before.click('Delete account')
  render('A').click('Delete forever')
  await vi.waitFor(() => expect(render('A').text).toContain('Could not sign out locally. Please retry sign-out.'))
  const view = render('A')
  expect(view.open).toBe(false)
  expect(view.disabled('Delete account')).toBe(true)
  expect(view.text).toContain('Your account was deleted.')
  expect(view.text).not.toContain('Cached reminder')
  expect(view.text).not.toContain('A@example.com')
  expect(view.text).not.toContain('Download my data')
  expect(view.hasRoutines).toBe(false)
  expect(view.hasAgentAccess).toBe(false)
  expect(boardStates[0]).toEqual([])
  expect(view.text).toContain('Follow Apple’s instructions to stop using Sign in with Apple for Notepad.')
  expect(view.text).not.toContain('Could not delete your account. Stay signed in and try again, or email support from the Support page.')
  view.click('Retry sign-out')
  await vi.waitFor(() => expect(db.auth.signOut).toHaveBeenCalledTimes(2))
  expect(db.auth.signOut).toHaveBeenNthCalledWith(1, { scope: 'local' })
  expect(db.auth.signOut).toHaveBeenNthCalledWith(2, { scope: 'local' })
  expect(db.functions.invoke).toHaveBeenCalledTimes(1)
  expect(onAccountDeleted).toHaveBeenCalledExactlyOnceWith(true)
  expect(render('A').text).toContain('Follow Apple’s instructions to stop using Sign in with Apple for Notepad.')
  expect(render('A').disabled('Delete account')).toBe(true)
  await vi.waitFor(() => expect(render('A').text).not.toContain('Could not sign out locally. Please retry sign-out.'))
})

it('keeps the existing manual Apple instructions visible after local sign-out', () => {
  hooks.states = ['/', session('A'), true, '', false]
  hooks.cursor = 0
  const board = nodes(App()).find(node => node.props.session)!
  const props = board.props as Parameters<typeof Board>[0]
  props.onAccountDeleted(true)
  hooks.states[1] = null
  hooks.cursor = 0
  const tree = nodes(App())
  expect(tree.some(node => node.props.children ===
    'Your account and reminder data were deleted. Apple access could not be revoked automatically.')).toBe(true)
  const link = tree.find(node => node.props.children ===
    'Follow Apple’s instructions to stop using Sign in with Apple for Notepad.')!
  expect((link.props as { href?: string }).href).toBe('https://support.apple.com/102571')
})
