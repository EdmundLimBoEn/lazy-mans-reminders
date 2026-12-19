// @vitest-environment happy-dom
import type { Session } from '@supabase/supabase-js'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { Connect } from './Connect'
import { ConnectedAgents } from './ConnectedAgents'

it.each(['consent', 'grants'])('releases obsolete %s reads on session change and unmount', async path => {
  const summary = {
    client: { name: 'New agent' }, redirectOrigin: 'https://agent.example',
    permissions: ['read', 'add', 'complete', 'reopen'],
  }
  const grants = [{ id: 'grant-123', clientName: 'New agent' }]
  let pending = 0
  vi.stubGlobal('fetch', async (url: string, { headers, signal }: RequestInit) => {
    if (new URL(url).pathname !== '/' + path) throw new Error('Unexpected request')
    if (new Headers(headers).get('Authorization') === 'Bearer current') {
      return Response.json(path === 'consent' ? { summary } : { grants })
    }
    pending++
    try {
      return await new Promise<Response>((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    } finally {
      pending--
    }
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.history.replaceState({}, '', '/connect?state=fixture')
  const host = document.createElement('div')
  const root = createRoot(host)
  const show = (accessToken: string) => act(async () => {
    const session = { access_token: accessToken, user: { email: 'test@example.com' } } as Session
    root.render(path === 'consent'
      ? createElement(Connect, { session, onNavigate: vi.fn() })
      : createElement(ConnectedAgents, { accessToken }))
  })
  try {
    await show('initial')
    expect(pending).toBe(1)
    await show('current')
    expect(host.textContent).toContain('New agent')
    expect(host.querySelector('[role="alert"]')).toBeNull()
    expect(pending).toBe(0)
    await show('last')
    expect(pending).toBe(1)
  } finally {
    await act(() => root.unmount())
    window.history.replaceState({}, '', '/')
    vi.unstubAllGlobals()
  }
  expect(pending).toBe(0)
})
