import { useEffect, useState } from 'react'
import { ShieldAlert, X } from 'lucide-react'

import { authApi, type SecurityWarning } from '@/api/client'

const MESSAGES: Record<SecurityWarning, string> = {
  default_admin_password: 'the admin password is still the default one (admin)',
  weak_secret_key: 'SECRET_KEY is the example value or shorter than 32 characters',
  default_mcp_service_key: 'MCP_SERVICE_KEY is still the example value',
}

// Per browser session, like the login: the warning returns until it is fixed.
export const DISMISS_KEY = 'homelable_security_warnings_dismissed'

function signature(warnings: SecurityWarning[]): string {
  return [...warnings].sort().join(',')
}

/**
 * Tells the signed-in user the backend still runs with default credentials.
 * Closable; a different set of warnings shows it again.
 */
export function SecurityWarningBanner() {
  const [warnings, setWarnings] = useState<SecurityWarning[]>([])

  useEffect(() => {
    let cancelled = false
    authApi
      .securityWarnings()
      .then(({ data }) => {
        const known = data.warnings.filter((w) => w in MESSAGES)
        if (!cancelled && known.length && sessionStorage.getItem(DISMISS_KEY) !== signature(known)) {
          setWarnings(known)
        }
      })
      // Advisory only: an older backend without the endpoint shows nothing.
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  if (!warnings.length) return null

  const dismiss = () => {
    sessionStorage.setItem(DISMISS_KEY, signature(warnings))
    setWarnings([])
  }

  return (
    <div
      role="alert"
      className="flex items-start gap-2 border-b border-destructive bg-destructive/10 px-4 py-2 text-xs text-foreground"
    >
      <ShieldAlert size={14} className="mt-0.5 shrink-0 text-destructive" />
      <div className="flex-1">
        <span className="font-medium">Security warning:</span> for your security, change the default credentials
        before exposing Homelable on a network.
        <ul className="mt-1 list-disc pl-4 text-muted-foreground">
          {warnings.map((w) => (
            <li key={w}>{MESSAGES[w]}</li>
          ))}
        </ul>
        <span className="text-muted-foreground">Update them in your .env file, then restart the backend.</span>
      </div>
      <button
        type="button"
        aria-label="Dismiss security warning"
        onClick={dismiss}
        className="shrink-0 cursor-pointer rounded p-0.5 text-muted-foreground hover:bg-destructive/20 hover:text-foreground"
      >
        <X size={14} />
      </button>
    </div>
  )
}
