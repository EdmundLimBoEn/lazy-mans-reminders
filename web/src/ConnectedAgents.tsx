import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { parseGrantList, type GrantView } from './grantList'
import { MCP_ORIGIN } from './mcp'

export function ConnectedAgents({ accessToken }: { accessToken: string }) {
  const [grants, setGrants] = useState<GrantView[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [listError, setListError] = useState('')
  const [revokeError, setRevokeError] = useState<{ grantId: string; message: string } | null>(null)
  const activeRead = useRef<AbortController | null>(null)
  const latestGrants = useRef<GrantView[] | null>(null)

  const load = useCallback(async () => {
    activeRead.current?.abort()
    const request = new AbortController()
    activeRead.current = request
    setListError('')
    try {
      const response = await fetch(`${MCP_ORIGIN}/grants`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: request.signal,
      })
      if (!response.ok) void response.body?.cancel().catch(() => {})
      const body = response.ok ? await response.json() : null
      if (request.signal.aborted) return
      const parsed = parseGrantList(body)
      if (!parsed) {
        setListError('Could not load connected agents.')
        return
      }
      setListError('')
      latestGrants.current = parsed
      setGrants(parsed)
      setRevokeError(previous => previous && parsed.some(grant => grant.id === previous.grantId) ? previous : null)
    } catch {
      if (!request.signal.aborted) setListError('Could not load connected agents.')
    }
  }, [accessToken])

  const currentLoad = useRef<typeof load | null>(null)
  useLayoutEffect(() => {
    currentLoad.current = load
    return () => { currentLoad.current = null }
  }, [load])

  useEffect(() => {
    const requests = activeRead
    void load()
    return () => requests.current?.abort()
  }, [load])

  async function revoke(id: string) {
    if (busy) return
    setBusy(true)
    setRevokeError(null)
    const reportFailure = (message: string) => {
      if (latestGrants.current?.some(grant => grant.id === id)) {
        setRevokeError({ grantId: id, message })
      }
    }
    try {
      const response = await fetch(`${MCP_ORIGIN}/grants/revoke`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ grantId: id }),
      })
      if (!response.ok) {
        reportFailure('Could not revoke that agent.')
        if ((response.status === 502 || response.status === 504) && latestGrants.current?.some(grant => grant.id === id)) {
          void currentLoad.current?.()
        }
        return
      }
      setGrants(previous => previous?.filter(grant => grant.id !== id) ?? null)
      void currentLoad.current?.()
    } catch {
      reportFailure('Could not reach the agent connector.')
      if (latestGrants.current?.some(grant => grant.id === id)) {
        void currentLoad.current?.()
      }
    } finally {
      setBusy(false)
    }
  }

  const firstIdByLabel = new Map<string, string>()
  const duplicateLabels = new Set<string>()
  const rows = (grants ?? []).map(grant => {
    const connectedAt = new Date(grant.createdAt * 1000)
    const connection = grant.createdAt > 0 && Number.isFinite(connectedAt.getTime())
      ? `Connected ${connectedAt.toLocaleString()}`
      : 'Connection date unknown'
    const name = grant.clientName ?? 'Unnamed agent'
    const revokeLabel = `Revoke ${name}${grant.redirectOrigin ? `, returns to ${grant.redirectOrigin}` : ''}, ${connection}`
    const firstId = firstIdByLabel.get(revokeLabel)
    if (firstId === undefined) firstIdByLabel.set(revokeLabel, grant.id)
    else if (firstId !== grant.id) duplicateLabels.add(revokeLabel)
    return { grant, name, connection, revokeLabel }
  })

  return (
    <div className="connected-agents flex flex-col gap-3" aria-busy={grants === null && !listError}>
      <div className="space-y-1">
        <h3 className="text-sm font-medium">Connected agents</h3>
        <p className="text-sm text-muted-foreground">These finished Allow. Revoke ends that agent’s access to your board.</p>
      </div>
      {listError && (
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm text-destructive" role="alert">{listError}</p>
          <Button variant="outline" size="sm" type="button" onClick={() => void load()}>Retry</Button>
        </div>
      )}
      {revokeError && <p className="text-sm text-destructive" role="alert">{revokeError.message}</p>}
      {grants === null ? null : grants.length === 0 ? (
        <p className="connected-empty rounded-lg border border-dashed px-3 py-4 text-center text-sm text-muted-foreground">No connected agents.</p>
      ) : (
        <ul className="agent-token-list divide-y rounded-lg border" aria-label="Connected agents">
          {rows.map(({ grant, name, connection, revokeLabel }, index) => {
            const approval = duplicateLabels.has(revokeLabel) ? `Approval ${index + 1}` : null
            return (
              <li key={grant.id} className="flex items-center justify-between gap-4 py-2 pr-2 pl-3">
                <div className="grid min-w-0 gap-0.5">
                  <strong className="truncate text-sm font-medium">{name}</strong>
                  {grant.redirectOrigin && <span className="truncate text-xs text-muted-foreground">Returns to {grant.redirectOrigin}</span>}
                  <span className="text-xs text-muted-foreground">{approval ? `${connection} · ${approval}` : connection}</span>
                </div>
                <Button aria-label={approval ? `${revokeLabel}, ${approval}` : revokeLabel} variant="ghost" size="sm" className="text-destructive hover:text-destructive" type="button" disabled={busy} onClick={() => void revoke(grant.id)}>
                  Revoke
                </Button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
