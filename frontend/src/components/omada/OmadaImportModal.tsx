import { useState } from 'react'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { omadaApi, type OmadaImportModes } from '@/api/client'
import { toast } from 'sonner'
import { isCloudControllerUrl } from '@/utils/omada'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { IMPORTER } from '@/utils/importers'
import { apiErrorDetail } from '@/utils/apiError'

const ACCENT = IMPORTER.omada.accent

interface OmadaImportModalProps {
  open: boolean
  onClose: () => void
  onInventoryImported?: () => void
}

interface ConnectionForm {
  url: string
  omada_id: string
  client_id: string
  client_secret: string
  site: string
  verify_tls: boolean
}

const DEFAULT_FORM: ConnectionForm = {
  url: '',
  omada_id: '',
  client_id: '',
  client_secret: '',
  site: '',
  verify_tls: false,
}

const DEFAULT_MODES: OmadaImportModes = {
  infrastructure: true,
  clients: false,
}

const SOURCES: { key: keyof OmadaImportModes; label: string; hint: string }[] = [
  {
    key: 'infrastructure',
    label: 'Infrastructure',
    hint: 'Adopted gateways, switches and APs — with IP, model, firmware and uplink.',
  },
  {
    key: 'clients',
    label: 'Clients',
    hint: 'Clients connected right now — with IP and the switch port or AP they use.',
  },
]

export function OmadaImportModal({ open, onClose, onInventoryImported }: OmadaImportModalProps) {
  const [form, setForm] = useState<ConnectionForm>(DEFAULT_FORM)
  const [modes, setModes] = useState<OmadaImportModes>(DEFAULT_MODES)
  const connection = useConnectionTest()
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [importing, setImporting] = useState(false)

  const anyMode = modes.infrastructure || modes.clients
  const cloud = isCloudControllerUrl(form.url)
  const verifyTls = form.verify_tls || cloud

  const updateField = (field: Exclude<keyof ConnectionForm, 'verify_tls'>, value: string) =>
    setForm((f) => ({ ...f, [field]: value }))

  const toggleMode = (key: keyof OmadaImportModes) =>
    setModes((m) => ({ ...m, [key]: !m[key] }))

  const buildPayload = () => ({
    url: form.url.trim(),
    // Blank: read from a local controller, or from the server env.
    omada_id: form.omada_id.trim() || undefined,
    // Blank falls back to the server env, like every other import.
    client_id: form.client_id.trim() || undefined,
    client_secret: form.client_secret || undefined,
    site: form.site.trim(),
    verify_tls: verifyTls,
    modes,
  })

  const handleClose = () => {
    setForm(DEFAULT_FORM)
    setModes(DEFAULT_MODES)
    connection.reset()
    setCounts({})
    onClose()
  }

  const handleTestConnection = async () => {
    if (!form.url.trim()) { toast.error('Enter the controller URL'); return }
    const res = await connection.run(async () => (await omadaApi.testConnection(buildPayload())).data)
    setCounts(res?.counts ?? {})
  }

  const handleImport = async () => {
    if (!form.url.trim()) { toast.error('Enter the controller URL'); return }
    if (!anyMode) { toast.error('Select at least one source'); return }
    setImporting(true)
    try {
      const res = await omadaApi.importToPending(buildPayload())
      const { pending_created, pending_updated, infra_count, client_count } = res.data
      toast.success(
        `Imported ${infra_count} device(s) and ${client_count} client(s) — ` +
        `${pending_created} new, ${pending_updated} updated`,
      )
      onInventoryImported?.()
      handleClose()
    } catch (e) {
      toast.error(apiErrorDetail(e, 'Omada import failed'))
    } finally {
      setImporting(false)
    }
  }

  return (
    <ImportModalShell
      importer="omada"
      open={open}
      onClose={handleClose}
      connection={connection}
      onTest={handleTestConnection}
      action={{ label: 'Import to Inventory', onClick: handleImport, disabled: !anyMode }}
      busy={importing}
      options={
        <div className="space-y-2 rounded-md border border-border bg-background/60 px-3 py-2.5">
          <span className="block text-xs text-muted-foreground">Import from</span>
          <div className="space-y-2">
            {SOURCES.map((s) => (
              <label
                key={s.key}
                className="flex items-start gap-2 text-xs cursor-pointer text-foreground"
              >
                <input
                  type="checkbox"
                  checked={modes[s.key]}
                  onChange={() => toggleMode(s.key)}
                  aria-label={s.label}
                  className="w-3 h-3 mt-0.5 cursor-pointer"
                  style={{ accentColor: ACCENT }}
                />
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-x-2">
                    {s.label}
                    {counts[s.key] !== undefined && (
                      <span style={{ color: ACCENT }}>{counts[s.key]} found</span>
                    )}
                  </span>
                  <span className="block text-muted-foreground/60">{s.hint}</span>
                </span>
              </label>
            ))}
          </div>
          {!anyMode && (
            <span className="block text-xs text-warning">Select at least one source.</span>
          )}
        </div>
      }
      hint={
        <>
          Leave the client ID and secret blank to use the ones in the server .env (only sent to
          the OMADA_URL configured there). Everything lands in the device inventory as pending,
          to approve onto a canvas like any other discovery.
        </>
      }
    >
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <div className="col-span-2 space-y-1">
          <Label className="text-xs text-muted-foreground">Controller URL</Label>
          <Input
            value={form.url}
            onChange={(e) => updateField('url', e.target.value)}
            placeholder="https://192.168.0.2:8043"
            className="font-mono text-sm bg-background border-border"
          />
          <p className="text-[11px] text-muted-foreground/60">
            Port 8043 for a software controller, 443 for an OC200/OC300. For a cloud-based
            controller, the interface URL from Settings &gt; Platform Integration.
          </p>
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Omada ID (optional)</Label>
          <Input
            value={form.omada_id}
            onChange={(e) => updateField('omada_id', e.target.value)}
            placeholder="read from the controller"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Site (optional)</Label>
          <Input
            value={form.site}
            onChange={(e) => updateField('site', e.target.value)}
            placeholder="every site"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Client ID (optional)</Label>
          <Input
            value={form.client_id}
            onChange={(e) => updateField('client_id', e.target.value)}
            placeholder="Open API client ID"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Client Secret (optional)</Label>
          <Input
            value={form.client_secret}
            onChange={(e) => updateField('client_secret', e.target.value)}
            placeholder="••••••••"
            type="password"
            autoComplete="new-password"
            className="text-sm bg-background border-border"
          />
        </div>
        <p className="col-span-2 text-[11px] text-muted-foreground/60">
          Create a client-mode application under Settings &gt; Platform Integration on the
          controller. The Omada ID is shown there too; a cloud-based controller needs it.
        </p>
        <div className="col-span-2 flex flex-wrap items-center gap-x-6 gap-y-2 pt-1">
          <label className={`flex items-center gap-1.5 text-xs text-muted-foreground ${cloud ? 'cursor-not-allowed' : 'cursor-pointer'}`}>
            <input
              type="checkbox"
              checked={verifyTls}
              disabled={cloud}
              onChange={(e) => setForm((f) => ({ ...f, verify_tls: e.target.checked }))}
              className={`w-3 h-3 ${cloud ? 'cursor-not-allowed' : 'cursor-pointer'}`}
              style={{ accentColor: ACCENT }}
            />
            Verify TLS certificate
            <span className="text-muted-foreground/50">
              {cloud ? '(always on for a cloud-based controller)' : '(off for a self-signed controller)'}
            </span>
          </label>
        </div>
      </div>
    </ImportModalShell>
  )
}
