import { Button } from '@/components/ui/button'
import { StatusShell, StatusText } from '@/components/StatusShell'
import { iosHandoffFromLocation } from './iosHandoff'
import { navigateOnClick } from './routing'

export function IosAuthHandoff({ onNavigate }: { onNavigate: (path: string) => void }) {
  const result = iosHandoffFromLocation(window.location.href)

  if (result.status === 'error') {
    return (
      <StatusShell title="Could not finish sign-in" role="alert" onNavigate={onNavigate}>
        <StatusText>{result.message}</StatusText>
        <Button asChild className="mt-3">
          <a
            href="/"
            onClick={navigateOnClick(onNavigate, '/')}
          >
            Back to the board
          </a>
        </Button>
      </StatusShell>
    )
  }

  if (result.status === 'empty') {
    return (
      <StatusShell title="This sign-in link is incomplete" role="alert" onNavigate={onNavigate}>
        <StatusText>Return to Notepad and request a new email link or code.</StatusText>
      </StatusShell>
    )
  }

  return (
    <StatusShell title="Open the app to finish" role="status" onNavigate={onNavigate}>
      <StatusText>
        Email sign-in has to finish inside Notepad. Open the app below, or type the code from
        the email into Notepad.
      </StatusText>
      <Button asChild className="mt-3">
        <a href={result.href}>Open Notepad</a>
      </Button>
    </StatusShell>
  )
}
