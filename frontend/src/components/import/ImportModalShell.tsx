import type { ReactNode } from 'react'
import { CheckCircle2, XCircle, Loader2, Download } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { IMPORTER, type ImporterKey } from '@/utils/importers'
import type { ConnectionTest } from '@/hooks/useConnectionTest'

export interface ImportAction {
  label: string
  onClick: () => void
  /** Defaults to Download, the "into the inventory" glyph. */
  icon?: LucideIcon
  /** Extra reasons to refuse; testing and busy are already handled. */
  disabled?: boolean
}

interface ImportModalShellProps {
  importer: ImporterKey
  open: boolean
  /** The modal's own close: it resets its fields, then calls its parent's onClose. */
  onClose: () => void
  connection: ConnectionTest
  onTest: () => void
  action: ImportAction
  /** The import (or fetch) is in flight. */
  busy: boolean
  /** Defaults to "<product> Import". */
  title?: string
  /** Wider dialog, for a form that lays its fields four abreast. */
  wide?: boolean
  /** The source's connection fields, above the status banner. */
  children: ReactNode
  /** Between the status banner and the actions: what to import, and where. */
  options?: ReactNode
  /** The italic note under the actions. */
  hint?: ReactNode
  /** Below the form: a fetched device list to pick from. */
  results?: ReactNode
  /** After Cancel in the footer. */
  footer?: ReactNode
}

/**
 * The frame every import modal shares: the registry's icon and accent in the
 * header, the connection status banner, Test Connection beside the import
 * action, and a footer holding Cancel (plus an optional canvas action).
 *
 * The actions sit in the body, not the footer: three buttons overflowed it.
 */
export function ImportModalShell({
  importer, open, onClose, connection, onTest, action, busy, title, wide,
  children, options, hint, results, footer,
}: ImportModalShellProps) {
  const { icon: Icon, accent, onAccent, product } = IMPORTER[importer]
  const ActionIcon = action.icon ?? Download
  const { status, message, testing } = connection

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent
        className={`bg-popover border-border flex flex-col ${
          wide ? 'max-w-[calc(100%-2rem)] sm:max-w-3xl max-h-[90vh]' : 'max-w-2xl max-h-[85vh]'
        }`}
      >
        <DialogHeader>
          <DialogTitle className="text-foreground flex items-center gap-2">
            <Icon size={16} style={{ color: accent }} />
            {title ?? `${product} Import`}
          </DialogTitle>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto space-y-4 py-2 min-h-0">
          <div className="space-y-3">
            {children}

            {status !== 'idle' && (
              <div
                role="status"
                className={`flex items-center gap-1.5 text-xs px-2 py-1.5 rounded-md border ${
                  status === 'ok'
                    ? 'bg-success/10 border-success/30 text-success'
                    : status === 'fail'
                    ? 'bg-destructive/10 border-destructive/30 text-destructive'
                    : 'bg-warning/10 border-warning/30 text-warning'
                }`}
              >
                {status === 'testing' && <Loader2 size={12} className="animate-spin" />}
                {status === 'ok' && <CheckCircle2 size={12} />}
                {status === 'fail' && <XCircle size={12} />}
                <span>{testing ? 'Testing…' : message}</span>
              </div>
            )}

            {options}

            <div className="flex flex-wrap gap-2 pt-1">
              <Button
                size="sm"
                variant="ghost"
                className="gap-1.5 text-muted-foreground hover:text-foreground border border-border hover:bg-secondary"
                onClick={onTest}
                disabled={testing || busy}
              >
                {testing ? <Loader2 size={13} className="animate-spin" /> : <CheckCircle2 size={13} />}
                Test Connection
              </Button>
              <Button
                size="sm"
                style={{ background: accent, color: onAccent }}
                className="gap-1.5"
                onClick={action.onClick}
                disabled={action.disabled || busy || testing}
              >
                {busy ? <Loader2 size={13} className="animate-spin" /> : <ActionIcon size={13} />}
                {action.label}
              </Button>
            </div>
            {hint && <p className="text-[11px] text-muted-foreground italic">{hint}</p>}
          </div>

          {results}
        </div>

        <DialogFooter className="gap-2 shrink-0 pt-2 border-t border-border">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          {footer}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
