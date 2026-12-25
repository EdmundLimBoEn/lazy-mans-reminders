import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AgentSession, BoardError, BoardResult, ReminderRow } from './domain'
import { createServiceRoleClient } from './auth'
import { recordAgentUsage } from './usage'
import { CLIENT_STORAGE_ERROR, runBoardCommand } from './board'

export function createServer(session: AgentSession, env: Env): McpServer {
  const server = new McpServer({
    name: 'notepad',
    version: '1.0.0',
  })
  const supabase = createServiceRoleClient(env)

  server.registerTool(
    'list_reminders',
    {
      description: 'List reminders on the signed-in owner board. Defaults to active items.',
      inputSchema: {
        status: z.enum(['active', 'completed', 'all']).optional(),
      },
    },
    async ({ status }) => {
      await recordAgentUsage(env, session.userId, 'mcp_list')
      const result = await runBoardCommand(supabase, session, {
        kind: 'list',
        status: status ?? 'active',
      })
      return toToolResult(result)
    },
  )

  server.registerTool(
    'add_reminder',
    {
      description: 'Add a reminder. A push notification is queued if the insert creates push jobs.',
      inputSchema: {
        text: z.string(),
      },
    },
    async ({ text }) => {
      await recordAgentUsage(env, session.userId, 'mcp_add')
      const result = await runBoardCommand(supabase, session, { kind: 'add', text })
      return toToolResult(result)
    },
  )

  if (session.canEdit) server.registerTool(
    'edit_reminder',
    {
      description: 'Replace the text of an active or completed reminder. Text is trimmed and must be 1–500 characters, including any prefix. No agent name prefix is added.',
      inputSchema: {
        id: z.string(),
        text: z.string(),
      },
    },
    async ({ id, text }) => {
      await recordAgentUsage(env, session.userId, 'mcp_edit')
      const result = await runBoardCommand(supabase, session, {
        kind: 'edit', reminderId: id, text,
      })
      return toToolResult(result)
    },
  )

  server.registerTool(
    'complete_reminder',
    {
      description: 'Mark a reminder complete. Idempotent.',
      inputSchema: {
        id: z.string(),
      },
    },
    async ({ id }) => {
      await recordAgentUsage(env, session.userId, 'mcp_complete')
      const result = await runBoardCommand(supabase, session, {
        kind: 'complete',
        reminderId: id,
      })
      return toToolResult(result)
    },
  )

  server.registerTool(
    'reopen_reminder',
    {
      description: 'Mark a reminder active again. Idempotent.',
      inputSchema: {
        id: z.string(),
      },
    },
    async ({ id }) => {
      await recordAgentUsage(env, session.userId, 'mcp_reopen')
      const result = await runBoardCommand(supabase, session, {
        kind: 'reopen',
        reminderId: id,
      })
      return toToolResult(result)
    },
  )

  server.registerTool(
    'whoami',
    {
      description: 'Return the bound agent name and token id, never the secret.',
      inputSchema: {},
    },
    async () => {
      await recordAgentUsage(env, session.userId, 'mcp_whoami')
      return {
        content: [{
          type: 'text' as const,
          text: JSON.stringify({ agentName: session.agentName, tokenId: session.tokenId }),
        }],
      }
    },
  )

  return server
}

function toToolResult(result: BoardResult) {
  if (result.kind === 'snapshot') {
    const payload = {
      reminders: result.snapshot.reminders.map(toView),
      capacity: result.snapshot.capacity,
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }] }
  }
  if (result.kind === 'written') {
    const payload = {
      reminder: toView(result.reminder),
      capacity: result.capacity,
      notification: result.notificationQueued ? 'queued_by_insert' : 'not_queued',
    }
    return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }] }
  }
  if (result.kind === 'changed') {
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ reminder: toView(result.reminder) }) }],
    }
  }
  return {
    isError: true,
    content: [
      { type: 'text' as const, text: boardErrorText(result) },
      ...(result.kind === 'capacity' ? [{ type: 'text' as const, text: result.hint }] : []),
    ],
  }
}

function boardErrorText(error: BoardError): string {
  switch (error.kind) {
    case 'unauthorized':
      return 'Unauthorized'
    case 'not_found':
      return 'Reminder not found'
    case 'capacity':
      return JSON.stringify({
        error: 'capacity',
        maxLines: error.maxLines,
        hint: error.hint,
        capacity: error.snapshot.capacity,
        reminders: error.snapshot.reminders.map((row) => ({
          id: row.id,
          text: row.text,
        })),
      })
    case 'invalid_text':
      return 'Text must be 1–500 characters including any agent name prefix'
    case 'storage':
      return CLIENT_STORAGE_ERROR
    default: {
      const _exhaustive: never = error
      return _exhaustive
    }
  }
}

function toView(row: ReminderRow) {
  return {
    id: row.id,
    text: row.text,
    is_done: row.is_done,
    sort_order: row.sort_order,
    created_at: row.created_at,
    completed_at: row.completed_at,
  }
}
