// @vitest-environment happy-dom
import type { Session } from '@supabase/supabase-js'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { Connect } from './Connect'
import { MCP_ORIGIN } from './mcp'

it.each([
  ['offline', 'valid'],
  ['offline', 'expired'],
  ['503', 'valid'],
  ['503', 'expired'],
  ['429', 'valid'],
  ['429', 'expired'],
] as const)('rechecks consent after %s when the request is %s', async (failure, result) => {
  const session = { access_token: 'test-token', user: { email: 'test@example.com' } } as Session
  const summary = {
    client: { name: 'Test agent' },
    redirectOrigin: 'https://agent.example',
    permissions: ['read', 'add', 'complete', 'reopen'],
  }
  const fetchConsent = vi.fn()
  if (failure === 'offline') fetchConsent.mockRejectedValueOnce(new TypeError('Offline'))
  else if (failure === '429') fetchConsent.mockResolvedValueOnce(Response.json(
    { error: 'rate_limited' }, { status: 429, headers: { 'Retry-After': '60' } },
  ))
  else fetchConsent.mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }))
  fetchConsent.mockResolvedValueOnce(result === 'valid'
      ? Response.json({ summary })
      : Response.json({ error: 'expired_state' }, { status: 400 }))
  vi.stubGlobal('fetch', fetchConsent)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.history.replaceState({}, '', '/connect?state=test-state')
  const container = document.createElement('div')
  const root = createRoot(container)
  if (failure === '429') vi.useFakeTimers()
  try {
    await act(async () => root.render(createElement(Connect, { session, onNavigate: vi.fn() })))
    const allow = container.querySelector<HTMLButtonElement>('button[type="submit"]')!
    expect(allow.disabled).toBe(true)
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(failure === '429' ? 'Too many attempts' : 'Could not reach')

    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === 'Retry')!
    if (failure === '429') {
      expect(retry.disabled).toBe(true)
      await act(async () => {
        retry.click()
        window.dispatchEvent(new Event('online'))
        await vi.advanceTimersByTimeAsync(59_999)
      })
      expect(fetchConsent).toHaveBeenCalledTimes(1)
      expect(retry.disabled).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    }
    expect(retry.disabled).toBe(false)
    await act(async () => {
      if (failure !== 'offline') retry.click()
      else window.dispatchEvent(new Event('online'))
    })
    expect(fetchConsent).toHaveBeenCalledTimes(2)
    expect(fetchConsent).toHaveBeenLastCalledWith(`${MCP_ORIGIN}/consent?state=test-state`, {
      headers: { Authorization: 'Bearer test-token' },
      signal: expect.any(AbortSignal),
    })
    expect(allow.disabled).toBe(result === 'expired')
    expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Retry')).toBe(false)
    const alert = container.querySelector('[role="alert"]')
    if (result === 'expired') expect(alert?.textContent).toContain('expired')
    else expect(alert).toBeNull()

    await act(async () => { window.dispatchEvent(new Event('online')) })
    expect(fetchConsent).toHaveBeenCalledTimes(2)
  } finally {
    await act(() => root.unmount())
    window.history.replaceState({}, '', '/')
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it.each([429, 503, 200])('recovers when the %i consent response stops before the body finishes', async status => {
  const session = { access_token: 'fixture', user: { email: 'test@example.com' } } as Session
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      if (status === 200) controller.error(new TypeError('Connection lost'))
    },
    cancel() { cancelled = true },
  })
  const fetchConsent = vi.fn()
    .mockResolvedValueOnce(new Response(stream, { status, headers: { 'Retry-After': '2' } }))
    .mockResolvedValueOnce(Response.json({ error: 'expired_state' }, { status: 400 }))
  vi.stubGlobal('fetch', fetchConsent)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  window.history.replaceState({}, '', '/connect?state=fixture')
  const container = document.createElement('div')
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(Connect, { session, onNavigate: vi.fn() })))
    const allow = container.querySelector<HTMLButtonElement>('button[type="submit"]')!
    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === 'Retry')
    expect(allow.disabled).toBe(true)
    expect(retry).toBeDefined()
    if (status !== 200) expect(cancelled).toBe(true)
    if (status === 429) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1_999) })
      expect(retry!.disabled).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    }
    expect(retry!.disabled).toBe(false)
    await act(async () => { retry!.click() })
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('expired')
    expect(allow.disabled).toBe(true)
  } finally {
    await act(() => root.unmount())
    window.history.replaceState({}, '', '/')
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
