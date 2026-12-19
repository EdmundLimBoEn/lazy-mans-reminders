import { describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AgentSession } from './domain'
import {
  boardErrorFromStorage,
  CLIENT_STORAGE_ERROR,
  capacityError,
  capacityMaximumFromError,
  effectiveMaximum,
  MCP_MAX_LINES_CAP,
  POST_IT_HINT,
  prefixAgentText,
  runBoardCommand,
} from './board'

describe('board snapshot preferences', () => {
  const session = { userId: 'owner', tokenId: 'token', agentName: 'Codex' } as AgentSession
  const reminder = {
    id: 'reminder', text: 'Book dentist', is_done: false, sort_order: 0,
    created_at: '2026-08-26T00:00:00Z', completed_at: null,
  }

  function clientWithPreferences(prefs: {
    data: { max_lines: number } | null
    error: { message: string; details: string; code?: string } | null
  }): SupabaseClient {
    return {
      from(table: string) {
        const result = table === 'reminders' ? { data: [reminder], error: null, count: 1 } : prefs
        return {
          select() { return this },
          eq() { return this },
          gt() { if (Array.isArray(result.data)) result.data = []; return this },
          order() { return this },
          range() { return this },
          maybeSingle() { return Promise.resolve(result) },
          then(resolve: (value: typeof result) => unknown) {
            return Promise.resolve(result).then(resolve)
          },
        }
      },
    } as unknown as SupabaseClient
  }

  it.each(['active', 'completed', 'all'] as const)(
    'rejects a %s snapshot when reminders load but preferences fail', async (status) => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const result = await runBoardCommand(clientWithPreferences({
          data: null, error: { message: 'Preference read failed', details: 'Storage unavailable' },
        }), session, { kind: 'list', status })
        expect(result).toEqual({ kind: 'storage', message: CLIENT_STORAGE_ERROR })
      } finally {
        spy.mockRestore()
      }
    },
  )

  it.each([
    { code: '42501', loggedCode: '42501' },
    { code: 'synthetic-read-code', loggedCode: 'unknown' },
  ])('redacts preference read diagnostics with code $code', async ({ code, loggedCode }) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const message = 'synthetic-read-message'
    const details = 'synthetic-read-details'
    try {
      const result = await runBoardCommand(clientWithPreferences({
        data: null, error: { message, details, code },
      }), session, { kind: 'list', status: 'active' })
      expect(result).toEqual({ kind: 'storage', message: CLIENT_STORAGE_ERROR })
      expect(spy.mock.calls).toEqual([['board storage failed', 'list_preferences', loggedCode]])
      expect(JSON.stringify(spy.mock.calls)).not.toContain(message)
      expect(JSON.stringify(spy.mock.calls)).not.toContain(details)
    } finally {
      spy.mockRestore()
    }
  })

  it.each([
    { data: null, maximum: 6, remaining: 5 },
    { data: { max_lines: 1 }, maximum: 1, remaining: 0 },
  ])('uses capacity $maximum after a successful preference read', async ({ data, maximum, remaining }) => {
    const result = await runBoardCommand(clientWithPreferences({ data, error: null }), session, {
      kind: 'list', status: 'active',
    })
    expect(result).toEqual({
      kind: 'snapshot',
      snapshot: { reminders: [reminder], capacity: { used: 1, maximum, remaining } },
    })
  })
})

describe('prefixAgentText', () => {
  it('prefixes with [agentName] ', () => {
    expect(prefixAgentText({ text: '  buy milk  ', agentName: 'Codex' })).toEqual({
      kind: 'ok',
      text: '[Codex] buy milk',
    })
  })

  it.each([
    ['A', '😀'.repeat(251)],
    ['A', '😀'.repeat(496)],
    ['😀', 'x'.repeat(496)],
    ['', '😀'.repeat(500)],
    ['A', 'e\u0301'.repeat(248)],
  ])('accepts valid code-point lengths with agent %j', (agentName, text) => {
    expect(prefixAgentText({ text: `  ${text}  `, agentName })).toEqual({
      kind: 'ok',
      text: agentName ? `[${agentName}] ${text}` : text,
    })
  })

  it.each([
    ['A', '😀'.repeat(497)],
    ['😀', 'x'.repeat(497)],
    ['', '😀'.repeat(501)],
    ['A', 'e\u0301'.repeat(248) + 'x'],
    ['e\u0301', 'x'.repeat(496)],
  ])('rejects more than 500 code points including agent %j', (agentName, text) => {
    expect(prefixAgentText({ text, agentName })).toEqual({ kind: 'invalid_text' })
  })

  it('rejects blank text', () => {
    expect(prefixAgentText({ text: '   ', agentName: 'Codex' })).toEqual({ kind: 'invalid_text' })
  })

  it('applies the limit after trimming and adding the agent prefix', () => {
    const padding = ' '.repeat(2048)
    const text = '😀'.repeat(496)
    const agentName = `${padding}A${padding}`
    expect(prefixAgentText({ text: `${padding}${text}${padding}`, agentName })).toEqual({
      kind: 'ok', text: `[A] ${text}`,
    })
    expect(prefixAgentText({ text: `${padding}${text}a`, agentName })).toEqual({ kind: 'invalid_text' })
  })

  it('rejects when prefix plus text exceeds 500', () => {
    expect(prefixAgentText({ text: 'x'.repeat(493), agentName: 'Codex' })).toEqual({
      kind: 'invalid_text',
    })
    expect(prefixAgentText({ text: 'x'.repeat(492), agentName: 'Codex' })).toEqual({
      kind: 'ok',
      text: `[Codex] ${'x'.repeat(492)}`,
    })
  })
})

describe('capacity mapping', () => {
  it('detects LMR_CAPACITY_REACHED and attaches the active snapshot', () => {
    expect(capacityMaximumFromError('LMR_CAPACITY_REACHED', '6')).toBe(6)
    const snapshot = {
      reminders: [{
        id: 'a',
        text: 'Book dentist',
        is_done: false,
        sort_order: 0,
        created_at: '2026-08-26T00:00:00Z',
        completed_at: null,
      }],
      capacity: { used: 6, maximum: 6, remaining: 0 },
    }
    expect(capacityError(snapshot)).toEqual({
      kind: 'capacity',
      maxLines: 6,
      hint: POST_IT_HINT,
      snapshot,
    })
  })

  it('maps invalid text exceptions without treating them as capacity', () => {
    expect(boardErrorFromStorage('add', { message: 'LMR_INVALID_TEXT' })).toEqual({ kind: 'invalid_text' })
  })

  it('clamps list capacity to the lock-screen 16 cap', () => {
    expect(effectiveMaximum(20)).toBe(MCP_MAX_LINES_CAP)
    expect(effectiveMaximum(null)).toBe(6)
    expect(effectiveMaximum(1)).toBe(1)
  })
})

it('reopens through the owner-locked RPC and returns its acknowledged row', async () => {
  const { runBoardCommand } = await import('./board')
  const { sessionFromProps } = await import('./session')
  const session = sessionFromProps({ userId: '00000000-0000-0000-0000-000000000001', agentName: 'Test' })!
  const row = { id: '00000000-0000-0000-0000-000000000011', text: 'Test', is_done: false,
    sort_order: 0, created_at: '2026-01-01', completed_at: null }
  const query = { select: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockResolvedValue({ data: row, error: null }) }
  const db = { rpc: vi.fn().mockReturnValue(query), from: vi.fn() }
  const result = await runBoardCommand(db as unknown as import('@supabase/supabase-js').SupabaseClient,
    session, { kind: 'reopen', reminderId: row.id })
  expect(db.rpc).toHaveBeenCalledWith('reopen_reminder', { p_user_id: session.userId, p_reminder_id: row.id })
  expect(db.from).not.toHaveBeenCalled()
  expect(result).toEqual({ kind: 'changed', reminder: row })
  query.maybeSingle.mockResolvedValueOnce({ data: null, error: null })
  expect(await runBoardCommand(db as unknown as import('@supabase/supabase-js').SupabaseClient,
    session, { kind: 'reopen', reminderId: row.id })).toEqual({ kind: 'not_found' })
})

it.each([
  { code: '23503', loggedCode: '23503' },
  { code: 'synthetic-write-code', loggedCode: 'unknown' },
])('redacts add diagnostics with code $code', async ({ code, loggedCode }) => {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const message = 'synthetic-write-message'
  const details = 'synthetic-write-details'
  const db = { rpc: vi.fn().mockResolvedValue({ data: null, error: { message, details, code } }) }
  const session = { userId: 'owner', tokenId: 'token', agentName: 'Test' } as AgentSession
  try {
    const result = await runBoardCommand(db as unknown as SupabaseClient, session, { kind: 'add', text: 'Test' })
    expect(result).toEqual({ kind: 'storage', message: CLIENT_STORAGE_ERROR })
    expect(spy.mock.calls).toEqual([['board storage failed', 'add', loggedCode]])
    expect(JSON.stringify(spy.mock.calls)).not.toContain(message)
    expect(JSON.stringify(spy.mock.calls)).not.toContain(details)
  } finally {
    spy.mockRestore()
  }
})
