import { useEffect, useRef, useState } from 'react'
import {
  pkceCodeFromCallbackUrl,
  pkceFlowIdFromCallbackUrl,
  pkceReturnToFromCallbackUrl,
  safeReturnPath,
} from './pkceCallback'
import { consumeReturnTo } from './mcp'
import { supabase } from './supabase'
import { Button } from '@/components/ui/button'
import { Splash } from '@/components/Splash'
import { StatusShell, StatusText } from '@/components/StatusShell'

function isFlowStateError(message: string): boolean {
  const lower = message.toLowerCase()
  return lower.includes('flow state') || lower.includes('code verifier')
}

export function AuthCallback({ onNavigate }: { onNavigate: (path: string) => void }) {
  const [error, setError] = useState('')
  const [retryHref, setRetryHref] = useState('/')
  const started = useRef(false)

  useEffect(() => {
    // StrictMode replays effects; redeem this callback and consume its return path only once.
    if (started.current) return
    started.current = true

    const href = window.location.href
    const params = new URLSearchParams(window.location.search)
    const oauthError = params.get('error_description') || params.get('error')
    const storedReturnTo = consumeReturnTo()
    const returnTo = safeReturnPath(
      pkceReturnToFromCallbackUrl(href) || storedReturnTo,
      '/',
      window.location.origin,
    )
    if (oauthError) {
      setError(oauthError)
      setRetryHref(returnTo)
      return
    }

    void (async () => {
      try {
        const code = pkceCodeFromCallbackUrl(href)
        const flowId = pkceFlowIdFromCallbackUrl(href)

        if (!code) {
          setError('Missing sign-in code. Start sign-in again from the board or connect link.')
          setRetryHref(returnTo)
          return
        }

        const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(
          code,
          flowId ? { flowId } : undefined,
        )
        if (exchangeError) {
          setError(
            isFlowStateError(exchangeError.message)
              ? `${exchangeError.message} Start sign-in again so this callback gets a fresh verification code.`
              : exchangeError.message,
          )
          setRetryHref(returnTo)
          return
        }
        // Full navigation keeps /connect?state=…; client navigate() would drop the query.
        window.location.replace(returnTo)
      } catch (caught) {
        const reason = typeof caught === 'object' && caught !== null && 'message' in caught
          ? caught.message
          : caught
        const message = typeof reason === 'string' && reason.trim() ? reason : 'Could not finish sign-in'
        setError(
          isFlowStateError(message)
            ? `${message} Start sign-in again so this callback gets a fresh verification code.`
            : message,
        )
        setRetryHref(returnTo)
      }
    })()
  }, [])

  if (error) {
    return (
      <StatusShell title="Could not finish sign-in" role="alert" onNavigate={onNavigate}>
        <StatusText>{error}</StatusText>
        <Button asChild className="mt-3">
          <a href={retryHref}>
            {retryHref.startsWith('/connect') ? 'Back to connect' : 'Back to the board'}
          </a>
        </Button>
      </StatusShell>
    )
  }

  return <Splash label="Finishing sign-in" />
}
