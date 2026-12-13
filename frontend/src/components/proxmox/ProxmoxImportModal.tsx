import { useState } from 'react'
import { Server, Box, Container } from 'lucide-react'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { AddToCanvasButton, DevicePickList, type DeviceGroup } from '@/components/import/DevicePickList'
import { ImportDestination, type ImportDestinationMode } from '@/components/import/ImportDestination'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { proxmoxApi, type ProxmoxConnection } from '@/api/client'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { useDevicePick } from '@/hooks/useDevicePick'
import { IMPORTER } from '@/utils/importers'
import { apiErrorDetail } from '@/utils/apiError'
import { toast } from 'sonner'
import type { ProxmoxNode, ProxmoxEdge, ProxmoxNodeType, ProxmoxCanvasMode } from './types'

interface ProxmoxImportModalProps {
  open: boolean
  onClose: () => void
  onAddToCanvas: (nodes: ProxmoxNode[], edges: ProxmoxEdge[], mode: ProxmoxCanvasMode) => void
  onInventoryImported?: () => void
}

const ACCENT = IMPORTER.proxmox.accent

interface ConnectionForm {
  host: string
  port: string
  token_id: string
  token_secret: string
  verify_tls: boolean
}

const DEFAULT_FORM: ConnectionForm = {
  host: '',
  port: '8006',
  token_id: '',
  token_secret: '',
  verify_tls: true,
}

const GROUPS: readonly DeviceGroup<ProxmoxNodeType>[] = [
  { type: 'proxmox', label: 'Hosts', icon: Server, color: '#e57000' },
  { type: 'vm', label: 'Virtual Machines', icon: Box, color: '#00d4ff' },
  { type: 'lxc', label: 'LXC Containers', icon: Container, color: '#39d353' },
]

export function ProxmoxImportModal({ open, onClose, onAddToCanvas, onInventoryImported }: ProxmoxImportModalProps) {
  const [form, setForm] = useState<ConnectionForm>(DEFAULT_FORM)
  const connection = useConnectionTest('Request failed — check host address')
  const [loading, setLoading] = useState(false)
  const pick = useDevicePick<ProxmoxNode, ProxmoxEdge>()
  const [importMode, setImportMode] = useState<ImportDestinationMode>('pending')
  // Opt-in: draw each host as a box holding its guests instead of laying them
  // out side by side and joining them with 'virtual' edges.
  const [canvasMode, setCanvasMode] = useState<ProxmoxCanvasMode>('linked')
  // Opt-in, inventory import only: bridges as switches, guests wired to them.
  const [includeNetwork, setIncludeNetwork] = useState(false)

  const updateField = (field: keyof ConnectionForm, value: string) =>
    setForm((f) => ({ ...f, [field]: value }))

  const buildPayload = (): ProxmoxConnection => ({
    host: form.host.trim(),
    port: Number(form.port) || 8006,
    token_id: form.token_id.trim() || undefined,
    token_secret: form.token_secret || undefined,
    verify_tls: form.verify_tls,
  })

  const handleTestConnection = async () => {
    if (!form.host.trim()) { toast.error('Enter a Proxmox host'); return }
    await connection.run(async () => (await proxmoxApi.testConnection(buildPayload())).data)
  }

  const handleFetchDevices = async () => {
    if (!form.host.trim()) { toast.error('Enter a Proxmox host'); return }
    setLoading(true)
    try {
      if (importMode === 'pending') {
        await proxmoxApi.importToPending({ ...buildPayload(), include_network: includeNetwork })
        toast.success('Proxmox import started — track progress in Scan History')
        onInventoryImported?.()
        handleClose()
      } else {
        const res = await proxmoxApi.importNetwork(buildPayload())
        pick.load(res.data.nodes, res.data.edges)
        if (res.data.device_count === 0) {
          toast.info('No Proxmox guests found')
        } else {
          toast.success(`Found ${res.data.device_count} device${res.data.device_count !== 1 ? 's' : ''}`)
        }
      }
    } catch (err: unknown) {
      toast.error(apiErrorDetail(err, 'Failed to fetch Proxmox inventory'))
    } finally {
      setLoading(false)
    }
  }

  const handleAddToCanvas = () => {
    const { nodes: selectedDevices, edges: selectedEdges } = pick.selection()
    onAddToCanvas(selectedDevices, selectedEdges, canvasMode)
    toast.success(`Added ${selectedDevices.length} device${selectedDevices.length !== 1 ? 's' : ''} to canvas`)
    onClose()
  }

  const handleClose = () => {
    pick.clear()
    connection.reset()
    setImportMode('pending')
    setCanvasMode('linked')
    setIncludeNetwork(false)
    onClose()
  }

  return (
    <ImportModalShell
      importer="proxmox"
      title="Proxmox VE Import"
      open={open}
      onClose={handleClose}
      connection={connection}
      onTest={handleTestConnection}
      action={{ label: importMode === 'pending' ? 'Import to Inventory' : 'Fetch Guests', icon: Server, onClick: handleFetchDevices }}
      busy={loading}
      options={
        <>
          <ImportDestination name="proxmox-import-mode" value={importMode} onChange={setImportMode} accent={ACCENT} />
          {importMode === 'pending' && (
            <label className="flex items-start gap-2 rounded-md border border-border bg-background/60 px-3 py-2.5 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={includeNetwork}
                onChange={(e) => setIncludeNetwork(e.target.checked)}
                aria-label="Import bridges, VLANs and storage"
                className="w-3 h-3 mt-0.5 cursor-pointer shrink-0"
                style={{ accentColor: ACCENT }}
              />
              <span>
                <span className="block text-foreground">Import bridges, VLANs and storage</span>
                <span className="block text-[11px] text-muted-foreground">
                  Each host&apos;s bridges become switches; guests link to the bridge their NICs sit on,
                  labelled with the VLAN tag. Storage pools and disks are added as properties.
                </span>
              </span>
            </label>
          )}
          {importMode === 'canvas' && (
            <label className="flex items-start gap-2 rounded-md border border-border bg-background/60 px-3 py-2.5 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={canvasMode === 'container'}
                onChange={(e) => setCanvasMode(e.target.checked ? 'container' : 'linked')}
                className="w-3 h-3 mt-0.5 cursor-pointer shrink-0"
                style={{ accentColor: ACCENT }}
              />
              <span>
                <span className="block text-foreground">Nest guests inside their host</span>
                <span className="block text-[11px] text-muted-foreground">
                  Container mode: each Proxmox host is drawn as a box holding its VMs and LXCs.
                  Off, they are separate nodes linked by virtual edges.
                </span>
              </span>
            </label>
          )}
        </>
      }
      hint={
        <>
          Leave the token blank to use the token configured on the server (.env).
          A read-only <span className="font-mono">PVEAuditor</span> role is enough.
        </>
      }
      results={
        <DevicePickList
          devices={pick.devices}
          checked={pick.checked}
          onToggle={pick.toggle}
          onToggleAll={pick.toggleAll}
          groups={GROUPS}
          groupOf={(d) => d.type}
          accent={ACCENT}
          renderRow={(device) => (
            <>
              <div className="text-foreground font-medium truncate">{device.label}</div>
              {device.ip && (
                <div className="font-mono text-[10px] text-muted-foreground truncate">{device.ip}</div>
              )}
              <div className="text-[10px] text-muted-foreground truncate">
                {[
                  device.cpu_count ? `${device.cpu_count} vCPU` : null,
                  device.ram_gb ? `${device.ram_gb} GB RAM` : null,
                  device.status,
                ].filter(Boolean).join(' · ')}
              </div>
            </>
          )}
        />
      }
      footer={pick.devices.length > 0 && (
        <AddToCanvasButton
          count={pick.checked.size}
          onClick={handleAddToCanvas}
          accent={ACCENT}
          onAccent={IMPORTER.proxmox.onAccent}
        />
      )}
    >
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <div className="col-span-2 space-y-1">
          <Label className="text-xs text-muted-foreground">Proxmox Host</Label>
          <Input
            value={form.host}
            onChange={(e) => updateField('host', e.target.value)}
            placeholder="192.168.1.x or pve.local"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Port</Label>
          <Input
            value={form.port}
            onChange={(e) => updateField('port', e.target.value)}
            placeholder="8006"
            type="number"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Token ID</Label>
          <Input
            value={form.token_id}
            onChange={(e) => updateField('token_id', e.target.value)}
            placeholder="user@pam!tokenname"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="col-span-2 space-y-1">
          <Label className="text-xs text-muted-foreground">Token Secret</Label>
          <Input
            value={form.token_secret}
            onChange={(e) => updateField('token_secret', e.target.value)}
            placeholder="••••••••-••••-••••-••••-••••••••••••"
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
          </label>
        </div>
      </div>
    </ImportModalShell>
  )
}
