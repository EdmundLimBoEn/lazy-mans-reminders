// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { RoutineReminders } from './RoutineReminders'
import type { Routine } from './lib/routines'

const rows = new Map<string, Routine>()
vi.mock('./supabase', () => ({
  supabase: {
    from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ data: [...rows.values()], error: null }) }) }) }),
    channel: () => ({ on: vi.fn().mockReturnThis(), subscribe: () => ({}) }),
    removeChannel: vi.fn(),
    rpc: async (_name: string, args: { p_id: string; p_text: string }) => {
      const firstAttempt = rows.size === 0
      const row = {
        id: args.p_id, text: args.p_text, interval_days: 7, start_date: '2026-12-21',
        local_time: '19:00', timezone: 'Asia/Singapore', enabled: true, next_run_at: '2026-12-21T11:00:00Z',
      }
      rows.set(row.id, row)
      if (firstAttempt) throw new TypeError('Response lost')
      return { data: row, error: null }
    },
  },
}))

it('keeps the full Unicode draft and retries the same creation after a rejected paste', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(RoutineReminders, { userId: 'user-1' })))
    const input = container.querySelector<HTMLInputElement>('#routine-text')!
    const enter = async (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const submit = async () => act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })

    const full = '😀'.repeat(500)
    expect(input.hasAttribute('maxlength')).toBe(false)
    await enter(full)
    await submit()
    expect(container.querySelector('[role="alert"]')?.textContent).toBe('Response lost')
    await enter(full + 'a')
    expect(input.value).toBe(full)
    await submit()
    expect(input.value).toBe('')
    expect(container.querySelectorAll('li')).toHaveLength(1)
    expect(container.querySelector('li p')?.textContent).toBe(full)
  } finally {
    await act(() => root.unmount())
    container.remove()
    rows.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
