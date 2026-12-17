import { useEffect, useState } from 'react'
import { CheckCircle2, XCircle } from 'lucide-react'
import { useCanvasStore } from '@/stores/canvasStore'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import {
  snmpApi,
  type SnmpConfigData,
  type SnmpConnection,
  type SnmpSharedPort,
  type SnmpTargetResult,
} from '@/api/client'
import {
  AUTH_PROTOCOLS,
  DEFAULT_FORM,
  MAX_MACS_LIMIT,
  PRIV_PROTOCOLS,
  buildCredentials,
  buildModes,
  parseTargets,
  type AuthProtocol,
  type PrivProtocol,
  type SnmpForm as Form,
} from '@/utils/snmpForm'
import { toast } from 'sonner'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { IMPORTER } from '@/utils/importers'
import { apiErrorDetail } from '@/utils/apiError'

const ACCENT = IMPORTER.snmp.accent

interface SnmpImportModalProps {
  open: boolean
  onClose: () => void
  onInventoryImported?: () => void
}

const selectClass =
  'w-full px-2 py-1.5 rounded-md text-sm bg-background border border-border text-foreground focus:outline-none focus:border-primary'

export function SnmpImportModal({ open, onClose, onInventoryImported }: SnmpImportModalProps) {
  const [form, setForm] = useState<Form>(DEFAULT_FORM)
  const [config, setConfig] = useState<SnmpConfigData | null>(null)
  const [results, setResults] = useState<SnmpTargetResult[]>([])
  const [shared, setShared] = useState<SnmpSharedPort[]>([])
  const [importing, setImporting] = useState(false)
  const connection = useConnectionTest()

  // The server's hosts prefill the list: with its credential, the import is one click.
  useEffect(() => {
    if (!open) return
    let live = true
    snmpApi.getConfig()
      .then(({ data }) => {
        if (!live) return
        setConfig(data)
        setForm((f) => (f.targets || !data.hosts.length
          ? f
          : { ...f, targets: data.hosts.join('\n'), port: String(data.port), version: data.version }))
      })
      .catch(() => { /* no env config: the form stands on its own */ })
    return () => { live = false }
  }, [open])

  const update = <K extends keyof Form>(field: K, value: Form[K]) => setForm((f) => ({ ...f, [field]: value }))

  const targets = parseTargets(form.targets)
  const credentials = buildCredentials(form)
  const usingServerCredential = !credentials && !!config?.credentials_configured

  const buildPayload = (): SnmpConnection => ({
    targets,
    port: Number(form.port) || 161,
    credentials,
    modes: buildModes(form),
  })

  const handleClose = () => {
    setForm(DEFAULT_FORM)
    setResults([])
    setShared([])
    connection.reset()
    onClose()
  }

  const ready = () => {
    if (!targets.length) { toast.error('Enter at least one switch'); return false }
    return true
  }

  const handleTest = async () => {
    if (!ready()) return
    const res = await connection.run(async () => (await snmpApi.testConnection(buildPayload())).data)
    setResults(res?.targets ?? [])
    setShared(res?.shared_ports ?? [])
  }

  const handleImport = async () => {
    if (!ready()) return
    setImporting(true)
    try {
      const { data } = await snmpApi.importToPending(buildPayload())
      const down = data.targets.filter((t) => !t.ok)
      const hosts = data.endpoint_count
        ? `, ${data.endpoint_count} host(s) tied to their port` +
          (data.endpoints_created ? ` (${data.endpoints_created} new)` : '')
        : ''
      const skipped = data.shared_ports.length
        ? `, ${data.shared_ports.length} shared port(s) skipped`
        : ''
      const summary =
        `Imported ${data.device_count} device(s) and ${data.link_count} link(s) — ` +
        `${data.pending_created} new, ${data.pending_updated} updated${hosts}${skipped}`
      if (down.length) {
        toast.warning(`${summary}. No answer from ${down.map((t) => t.host).join(', ')}`)
      } else {
        toast.success(summary)
      }
      onInventoryImported?.()
      // An inline import broadcasts nothing: nudge the link review to refetch.
      useCanvasStore.getState().notifyScanDeviceFound()
      handleClose()
    } catch (e) {
      toast.error(apiErrorDetail(e, 'SNMP import failed'))
    } finally {
      setImporting(false)
    }
  }

  return (
    <ImportModalShell
      importer="snmp"
      open={open}
      onClose={handleClose}
      connection={connection}
      onTest={handleTest}
      action={{ label: 'Import to Inventory', onClick: handleImport, disabled: !targets.length }}
      busy={importing}
      wide
      options={
        <>
          <div className="space-y-2 rounded-md border border-border bg-background/60 px-3 py-2.5">
            <label className="flex items-start gap-2 text-xs cursor-pointer text-foreground">
              <input
                type="checkbox"
                checked={form.endpoint_links}
                onChange={(e) => update('endpoint_links', e.target.checked)}
                aria-label="Hosts from the MAC tables"
                className="w-3 h-3 mt-0.5 cursor-pointer"
                style={{ accentColor: ACCENT }}
              />
              <span className="min-w-0">
                Hosts from the MAC tables
                <span className="block text-muted-foreground/60">
                  Ties devices that send no LLDP (Pis, NAS, IoT) to the switch port they sit on,
                  from each switch&apos;s forwarding table and ARP cache.
                </span>
              </span>
            </label>
            <div className={`flex flex-wrap items-center gap-x-6 gap-y-2 pl-5 ${form.endpoint_links ? '' : 'opacity-50'}`}>
              <label className="flex items-center gap-1.5 text-xs cursor-pointer text-foreground">
                <input
                  type="checkbox"
                  checked={form.unknown_endpoints}
                  disabled={!form.endpoint_links}
                  onChange={(e) => update('unknown_endpoints', e.target.checked)}
                  aria-label="Add hosts the inventory does not know"
                  className="w-3 h-3 cursor-pointer"
                  style={{ accentColor: ACCENT }}
                />
                Add hosts the inventory does not know
                <span className="text-muted-foreground/60">(off: link known ones only)</span>
              </label>
              <label className="flex items-center gap-1.5 text-xs text-foreground">
                Max MACs per port
                <Input
                  value={form.max_macs}
                  onChange={(e) => update('max_macs', e.target.value)}
                  disabled={!form.endpoint_links}
                  aria-label="Max MACs per port"
                  type="number"
                  min={1}
                  max={MAX_MACS_LIMIT}
                  className="h-7 w-16 font-mono text-xs bg-background border-border"
                />
              </label>
            </div>
          </div>
          {results.length > 0 && (
            <ul aria-label="Targets" className="space-y-1 rounded-md border border-border bg-background/60 px-3 py-2">
              {results.map((t) => (
                <li key={t.host} className="flex items-center gap-2 text-xs">
                  {t.ok
                    ? <CheckCircle2 size={12} className="shrink-0 text-success" />
                    : <XCircle size={12} className="shrink-0 text-destructive" />}
                  <span className="font-mono text-foreground">{t.host}</span>
                  {t.ok
                    ? (
                      <span className="text-muted-foreground">
                        {t.name ?? '—'} · {t.neighbours} LLDP neighbour(s)
                        {form.endpoint_links && ` · ${t.endpoints} host(s) by MAC`}
                      </span>
                    )
                    : <span className="text-muted-foreground">{t.error}</span>}
                </li>
              ))}
            </ul>
          )}
          {shared.length > 0 && (
            <div className="space-y-1 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs">
              <span className="block text-warning">Shared ports skipped — an unmanaged switch, an AP or a hypervisor sits behind them:</span>
              <ul aria-label="Shared ports" className="space-y-0.5">
                {shared.map((p) => (
                  <li key={`${p.switch}/${p.port}`} className="text-muted-foreground">
                    <span className="text-foreground">{p.switch} {p.port}</span> · {p.macs} MACs
                  </li>
                ))}
              </ul>
              <span className="block text-muted-foreground/60">Raise “Max MACs per port” to link them anyway.</span>
            </div>
          )}
        </>
      }
      hint={
        <>
          Read-only: LLDP must be on, and SNMP must let this server in. Each switch and the
          devices it sees land in the inventory as pending; approving both ends of a cable draws
          it, with the ports on the edge. Add the router to the list: its ARP cache gives the
          hosts their address.
        </>
      }
    >
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-4 gap-y-3">
        <div className="col-span-2 sm:col-span-3 space-y-1">
          <Label htmlFor="snmp-targets" className="text-xs text-muted-foreground">Switches</Label>
          <Textarea
            id="snmp-targets"
            value={form.targets}
            onChange={(e) => update('targets', e.target.value)}
            placeholder={'192.168.1.2\n192.168.1.3'}
            rows={3}
            className="font-mono text-sm bg-background border-border"
          />
          <p className="text-[11px] text-muted-foreground/60">
            One per line. Order does not matter: the tree is rooted at your router when the
            inventory knows it, else at the busiest switch.
          </p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="snmp-port" className="text-xs text-muted-foreground">Port</Label>
          <Input
            id="snmp-port"
            value={form.port}
            onChange={(e) => update('port', e.target.value)}
            type="number"
            className="font-mono text-sm bg-background border-border"
          />
        </div>

        <div className="col-span-2 sm:col-span-4 flex items-center gap-4 text-xs text-muted-foreground">
          <span>Version</span>
          {(['2c', '3'] as const).map((v) => (
            <label key={v} className="flex items-center gap-1.5 cursor-pointer text-foreground">
              <input
                type="radio"
                name="snmp-version"
                checked={form.version === v}
                onChange={() => update('version', v)}
                aria-label={`SNMP v${v}`}
                className="w-3 h-3 cursor-pointer"
                style={{ accentColor: ACCENT }}
              />
              v{v}
            </label>
          ))}
          {usingServerCredential && (
            <span role="note" style={{ color: ACCENT }}>
              Using the server's credential{config?.hosts.length ? ` (${config.hosts.join(', ')} only)` : ''}
            </span>
          )}
        </div>

        {form.version === '2c' ? (
          <div className="col-span-2 space-y-1">
            <Label htmlFor="snmp-community" className="text-xs text-muted-foreground">
              Community {config?.credentials_configured && '(optional)'}
            </Label>
            <Input
              id="snmp-community"
              value={form.community}
              onChange={(e) => update('community', e.target.value)}
              placeholder="public"
              type="password"
              autoComplete="off"
              className="font-mono text-sm bg-background border-border"
            />
            <p className="text-[11px] text-muted-foreground/60">Sent in clear text: prefer v3 where the switch has it.</p>
          </div>
        ) : (
          <>
            <div className="col-span-2 space-y-1">
              <Label htmlFor="snmp-user" className="text-xs text-muted-foreground">User</Label>
              <Input
                id="snmp-user"
                value={form.v3_user}
                onChange={(e) => update('v3_user', e.target.value)}
                autoComplete="off"
                className="font-mono text-sm bg-background border-border"
              />
            </div>
            <div className="hidden sm:block sm:col-span-2" />
            <div className="space-y-1">
              <Label htmlFor="snmp-auth-proto" className="text-xs text-muted-foreground">Auth</Label>
              <select
                id="snmp-auth-proto"
                value={form.v3_auth_protocol}
                onChange={(e) => update('v3_auth_protocol', e.target.value as AuthProtocol)}
                className={selectClass}
              >
                {AUTH_PROTOCOLS.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="snmp-auth-key" className="text-xs text-muted-foreground">Auth password</Label>
              <Input
                id="snmp-auth-key"
                value={form.v3_auth_key}
                onChange={(e) => update('v3_auth_key', e.target.value)}
                type="password"
                autoComplete="new-password"
                className="font-mono text-sm bg-background border-border"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="snmp-priv-proto" className="text-xs text-muted-foreground">Privacy</Label>
              <select
                id="snmp-priv-proto"
                value={form.v3_priv_protocol}
                onChange={(e) => update('v3_priv_protocol', e.target.value as PrivProtocol)}
                className={selectClass}
              >
                {PRIV_PROTOCOLS.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="snmp-priv-key" className="text-xs text-muted-foreground">Privacy password</Label>
              <Input
                id="snmp-priv-key"
                value={form.v3_priv_key}
                onChange={(e) => update('v3_priv_key', e.target.value)}
                type="password"
                autoComplete="new-password"
                disabled={form.v3_priv_protocol === 'none'}
                className="font-mono text-sm bg-background border-border"
              />
            </div>
          </>
        )}
      </div>
    </ImportModalShell>
  )
}
