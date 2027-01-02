import { useState } from 'react'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { pfsenseApi, type PfsenseCounts, type PfsenseImportModes } from '@/api/client'
import { toast } from 'sonner'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { IMPORTER } from '@/utils/importers'
import { apiErrorDetail } from '@/utils/apiError'

const ACCENT = IMPORTER.pfsense.accent

interface PfsenseImportModalProps {
  open: boolean
  onClose: () => void
  onInventoryImported?: () => void
}

interface ConnectionForm {
  url: string
  api_key: string
  verify_tls: boolean
}

const DEFAULT_FORM: ConnectionForm = { url: '', api_key: '', verify_tls: false }

const DEFAULT_MODES: PfsenseImportModes = { infrastructure: true, dhcp_clients: true, arp_clients: false }

const SOURCES: { key: keyof PfsenseImportModes; label: string; hint: string }[] = [
  { key: 'infrastructure', label: 'Firewall', hint: 'The firewall itself, with its interfaces and version.' },
  { key: 'dhcp_clients', label: 'DHCP clients', hint: 'Every device holding a lease — with its name, address and interface.' },
  {
    key: 'arp_clients',
    label: 'ARP-only hosts',
    hint: 'Fixed-address hosts the firewall talked to recently, without a lease. No name.',
  },
]

/** What a test found, next to the source it belongs to. */
function foundFor(key: keyof PfsenseImportModes, counts: PfsenseCounts | null): string | null {
  if (!counts) return null
  if (key === 'infrastructure') return counts.infrastructure ? 'found' : null
  return null
}

export function PfsenseImportModal({ open, onClose, onInventoryImported }: PfsenseImportModalProps) {
  const [form, setForm] = useState<ConnectionForm>(DEFAULT_FORM)
  const [modes, setModes] = useState<PfsenseImportModes>(DEFAULT_MODES)
  const connection = useConnectionTest()
  const [counts, setCounts] = useState<PfsenseCounts | null>(null)
  const [importing, setImporting] = useState(false)

  const anyMode = modes.infrastructure || modes.dhcp_clients || modes.arp_clients

  const updateField = (field: Exclude<keyof ConnectionForm, 'verify_tls'>, value: string) => {
    setForm((f) => ({ ...f, [field]: value }))
    // The test result and the counts answered for the previous address and key.
    setCounts(null)
    connection.reset()
  }

  const toggleMode = (key: keyof PfsenseImportModes) => {
    setModes((m) => ({ ...m, [key]: !m[key] }))
    // The counts answered for the previous ticks.
    setCounts(null)
  }

  const buildPayload = () => ({
    url: form.url.trim(),
    // Blank falls back to the server env, like every other import.
    api_key: form.api_key.trim() || undefined,
    verify_tls: form.verify_tls,
    modes,
  })

  const handleClose = () => {
    setForm(DEFAULT_FORM)
    setModes(DEFAULT_MODES)
    connection.reset()
    setCounts(null)
    onClose()
  }

  const handleTestConnection = async () => {
    if (!form.url.trim()) { toast.error('Enter the pfSense URL'); return }
    const res = await connection.run(async () => (await pfsenseApi.testConnection(buildPayload())).data)
    setCounts(res?.counts ?? null)
  }

  const handleImport = async () => {
    if (!form.url.trim()) { toast.error('Enter the pfSense URL'); return }
    if (!anyMode) { toast.error('Select at least one source'); return }
    setImporting(true)
    try {
      const res = await pfsenseApi.importToPending(buildPayload())
      const { pending_created, pending_updated, infra_count, client_count } = res.data
      toast.success(
        `Imported ${infra_count ? 'the firewall and ' : ''}${client_count} client(s) — ` +
        `${pending_created} new, ${pending_updated} updated`,
      )
      onInventoryImported?.()
      handleClose()
    } catch (e) {
      toast.error(apiErrorDetail(e, 'pfSense import failed'))
    } finally {
      setImporting(false)
    }
  }

  return (
    <ImportModalShell
      importer="pfsense"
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
            {SOURCES.map((s) => {
              const found = foundFor(s.key, counts)
              return (
                <label key={s.key} className="flex items-start gap-2 text-xs cursor-pointer text-foreground">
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
                      {found && <span style={{ color: ACCENT }}>{found}</span>}
                    </span>
                    <span className="block text-muted-foreground/60">{s.hint}</span>
                  </span>
                </label>
              )
            })}
          </div>
          {counts && (modes.dhcp_clients || modes.arp_clients) && (
            <span className="block text-xs" style={{ color: ACCENT }}>
              {counts.clients} client(s) with these sources
            </span>
          )}
          {!anyMode && <span className="block text-xs text-warning">Select at least one source.</span>}
        </div>
      }
      hint={
        <>
          Leave the key blank to use the ones in the server .env (only sent to the
          PFSENSE_URL configured there). Read-only: nothing is changed on the firewall. Everything
          lands in the device inventory as pending, to approve onto a canvas like any other discovery.
        </>
      }
    >
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <div className="col-span-2 space-y-1">
          <Label className="text-xs text-muted-foreground">pfSense URL</Label>
          <Input
            value={form.url}
            onChange={(e) => updateField('url', e.target.value)}
            placeholder="https://192.168.1.1"
            className="font-mono text-sm bg-background border-border"
          />
          <p className="text-[11px] text-muted-foreground/60">The address of the web GUI.</p>
        </div>
        <div className="col-span-2 space-y-1">
          <Label className="text-xs text-muted-foreground">API key (optional)</Label>
          <Input
            value={form.api_key}
            onChange={(e) => updateField('api_key', e.target.value)}
            placeholder="API key"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <p className="col-span-2 text-[11px] text-muted-foreground/60">
          Needs the REST API package (pfrest.org) on the firewall. Create the key under System &gt; REST API
          &gt; Keys. It has the privileges of the user that made it, so a user that may only read is enough.
        </p>
        <div className="col-span-2 flex flex-wrap items-center gap-x-6 gap-y-2 pt-1">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={form.verify_tls}
              onChange={(e) => {
                setForm((f) => ({ ...f, verify_tls: e.target.checked }))
                setCounts(null)
                connection.reset()
              }}
              className="w-3 h-3 cursor-pointer"
              style={{ accentColor: ACCENT }}
            />
            Verify TLS certificate
            <span className="text-muted-foreground/50">(off for the default self-signed one)</span>
          </label>
        </div>
      </div>
    </ImportModalShell>
  )
}
