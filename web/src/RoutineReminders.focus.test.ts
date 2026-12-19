// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { RoutineReminders } from './RoutineReminders'

const routine = {
  id: 'routine-1', text: 'Prepare Tuesday’s uniform', interval_days: 7, start_date: '2026-11-16',
  local_time: '19:00', timezone: 'Asia/Singapore', enabled: true, next_run_at: '2026-11-23T11:00:00Z',
}
const rows = [{ ...routine, id: 'routine-2', text: 'Water the plants' }, routine]

vi.mock('./supabase', () => ({
  supabase: {
    from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ data: rows, error: null }) }) }) }),
    channel: () => ({ on: vi.fn().mockReturnThis(), subscribe: () => ({}) }),
    removeChannel: vi.fn(),
  },
}))

it.each([
  ['Enter', 'Enter', 'keydown'],
  ['Space', ' ', 'keyup'],
])('moves focus into the routine editor and back to the same row on cancel with %s', async (code, key, eventType) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(RoutineReminders, { userId: 'user-1' })))
    const input = container.querySelector<HTMLInputElement>('#routine-text')!
    const activate = async (button: HTMLButtonElement) => {
      button.focus()
      expect(document.activeElement).toBe(button)
      await act(() => {
        // Happy DOM leaves the native button activation to the test.
        if (button.dispatchEvent(new KeyboardEvent(eventType, { key, code, bubbles: true, cancelable: true }))) {
          button.click()
        }
      })
    }

    const edit = Array.from(container.querySelectorAll<HTMLButtonElement>('li button')).filter(button => button.textContent === 'Edit')[1]
    expect(input.value).toBe('')
    await activate(edit)
    expect(input.value).toBe(routine.text)
    expect(document.activeElement).toBe(input)

    const cancel = Array.from(container.querySelectorAll<HTMLButtonElement>('form button')).find(button => button.textContent === 'Cancel edit')!
    await activate(cancel)
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(edit)
  } finally {
    await act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
