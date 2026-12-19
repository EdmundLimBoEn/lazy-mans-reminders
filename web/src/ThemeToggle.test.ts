// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ThemeToggle } from './ThemeToggle'
import { THEME_STORAGE_KEY } from './theme'

it.each([
  ['unavailable', undefined, 'light'],
  ['blocked', () => { throw new DOMException('Blocked', 'SecurityError') }, 'light'],
  ['read-only', () => ({ matches: true }), 'dark'],
] as const)('keeps the theme controls usable when matchMedia is %s', async (_mode, query, expected) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', query)
  const host = document.createElement('div')
  const root = createRoot(host)
  const choose = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!.click()
  try {
    await act(async () => root.render(createElement(ThemeToggle)))
    expect(document.documentElement.dataset.theme).toBe(expected)
    const manual = expected === 'dark' ? 'Light' : 'Dark'
    await act(async () => choose(manual))
    expect(document.documentElement.dataset.theme).toBe(manual.toLowerCase())
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe(manual.toLowerCase())
    await act(async () => choose('System'))
    expect(document.documentElement.dataset.theme).toBe(expected)
  } finally {
    await act(() => root.unmount())
    window.localStorage.removeItem(THEME_STORAGE_KEY)
    vi.unstubAllGlobals()
  }
})

it('updates the selection and palette when another tab changes or clears the theme', async () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  const storage = window.localStorage
  const notify = (key: string | null) => {
    window.dispatchEvent(Object.assign(new Event('storage'), { key, storageArea: storage }))
  }
  const expectSelection = async (label: string, theme: string) => {
    await vi.waitFor(() => {
      expect(container.querySelector(`[aria-label="${label}"]`)?.getAttribute('data-state')).toBe('on')
      expect(document.documentElement.dataset.theme).toBe(theme)
    })
  }

  try {
    storage.setItem(THEME_STORAGE_KEY, 'light')
    root.render(createElement(ThemeToggle))
    await expectSelection('Light', 'light')
    storage.setItem(THEME_STORAGE_KEY, 'dark')
    notify(THEME_STORAGE_KEY)
    await expectSelection('Dark', 'dark')
    storage.clear()
    notify(null)
    await expectSelection('System', window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    expect(storage.getItem(THEME_STORAGE_KEY)).toBeNull()
  } finally {
    root.unmount()
    storage.removeItem(THEME_STORAGE_KEY)
  }
})
