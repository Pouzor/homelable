import { useState } from 'react'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { xcpngApi } from '@/api/client'
import { toast } from 'sonner'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { IMPORTER } from '@/utils/importers'
import { apiErrorDetail } from '@/utils/apiError'

const ACCENT = IMPORTER.xcpng.accent

interface XcpngImportModalProps {
  open: boolean
  onClose: () => void
  onInventoryImported?: () => void
}

interface ConnectionForm {
  host: string
  username: string
  password: string
  verify_tls: boolean
}

const DEFAULT_FORM: ConnectionForm = { host: '', username: '', password: '', verify_tls: false }

export function XcpngImportModal({ open, onClose, onInventoryImported }: XcpngImportModalProps) {
  const [form, setForm] = useState<ConnectionForm>(DEFAULT_FORM)
  const connection = useConnectionTest()
  const [importing, setImporting] = useState(false)

  const updateField = (field: Exclude<keyof ConnectionForm, 'verify_tls'>, value: string) =>
    setForm((f) => ({ ...f, [field]: value }))

  const buildPayload = () => ({
    host: form.host.trim(),
    // Blank falls back to the server env, like every other import.
    username: form.username.trim() || undefined,
    password: form.password || undefined,
    verify_tls: form.verify_tls,
  })

  const handleClose = () => {
    setForm(DEFAULT_FORM)
    connection.reset()
    onClose()
  }

  const handleTestConnection = async () => {
    if (!form.host.trim()) { toast.error('Enter the Xen Orchestra host'); return }
    await connection.run(async () => (await xcpngApi.testConnection(buildPayload())).data)
  }

  const handleImport = async () => {
    if (!form.host.trim()) { toast.error('Enter the Xen Orchestra host'); return }
    setImporting(true)
    try {
      await xcpngApi.importToPending(buildPayload())
      toast.success('XCP-ng import started')
      onInventoryImported?.()
      handleClose()
    } catch (e) {
      toast.error(apiErrorDetail(e, 'XCP-ng import failed'))
    } finally {
      setImporting(false)
    }
  }

  return (
    <ImportModalShell
      importer="xcpng"
      open={open}
      onClose={handleClose}
      connection={connection}
      onTest={handleTestConnection}
      action={{ label: 'Import to Inventory', onClick: handleImport }}
      busy={importing}
      hint={
        <>
          Leave the user and password blank to use the ones in the server .env (only sent to the
          XCPNG_HOST configured there). Read-only: nothing is changed on the hosts. Hosts and VMs
          land in the device inventory as pending, to approve onto a canvas like any other discovery.
        </>
      }
    >
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <div className="col-span-2 space-y-1">
          <Label className="text-xs text-muted-foreground">Xen Orchestra host</Label>
          <Input
            value={form.host}
            onChange={(e) => updateField('host', e.target.value)}
            placeholder="xo.example.lan"
            className="font-mono text-sm bg-background border-border"
          />
          <p className="text-[11px] text-muted-foreground/60">
            Connects over TLS (wss). Type <span className="font-mono">ws://host</span> only for an XO with no
            certificate: the password then travels unencrypted.
          </p>
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">User (optional)</Label>
          <Input
            value={form.username}
            onChange={(e) => updateField('username', e.target.value)}
            placeholder="user@example.com"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Password (optional)</Label>
          <Input
            value={form.password}
            onChange={(e) => updateField('password', e.target.value)}
            placeholder="••••••••"
            type="password"
            autoComplete="new-password"
            className="text-sm bg-background border-border"
          />
        </div>
        <div className="col-span-2 flex flex-wrap items-center gap-x-6 gap-y-2 pt-1">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={form.verify_tls}
              onChange={(e) => setForm((f) => ({ ...f, verify_tls: e.target.checked }))}
              className="w-3 h-3 cursor-pointer"
              style={{ accentColor: ACCENT }}
            />
            Verify TLS certificate
            <span className="text-muted-foreground/50">(off for a self-signed one)</span>
          </label>
        </div>
      </div>
    </ImportModalShell>
  )
}
