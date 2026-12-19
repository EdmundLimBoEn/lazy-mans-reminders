// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import App from './App'

vi.mock('./supabase', () => ({
  authStorageKey: 'test-auth',
  supabase: { auth: {
    getSession: async () => ({ data: { session: null }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
  } },
}))

it('offers a reload after a rejected Privacy download and renders Privacy on a fresh load', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.history.replaceState({}, '', '/privacy')
  const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {})
  const uncaught = vi.fn()
  const container = document.createElement('div')
  const mount = () => createRoot(container, { onCaughtError: vi.fn(), onUncaughtError: uncaught })
  let root = mount()
  async function renderRoute(Component: typeof App) {
    await act(async () => root.render(createElement(Component)))
    // React starts the lazy import during render, then schedules another render when it settles.
    await act(async () => vi.dynamicImportSettled())
  }
  vi.doMock('./LegalPages', () => { throw new TypeError('Route download failed') })
  try {
    await renderRoute(App)
    const retry = container.querySelector<HTMLButtonElement>('[role="alert"] button')
    expect(retry?.textContent).toBe('Try again')
    await act(() => retry!.click())
    expect(reload).toHaveBeenCalledOnce()

    // A document reload gives React.lazy a fresh module and import promise.
    await act(() => root.unmount())
    vi.doUnmock('./LegalPages')
    vi.resetModules()
    root = mount()
    const { default: FreshApp } = await import('./App')
    await renderRoute(FreshApp)
    expect(container.querySelector('h1')?.textContent).toBe('Privacy Policy')
    expect(uncaught).not.toHaveBeenCalled()
  } finally {
    await act(() => root.unmount())
    vi.doUnmock('./LegalPages')
    reload.mockRestore()
    window.history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  }
})
