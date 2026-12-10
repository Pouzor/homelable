import { useState } from 'react'
import { Server, Container, Box, HardDrive } from 'lucide-react'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { AddToCanvasButton, DevicePickList, type DeviceGroup } from '@/components/import/DevicePickList'
import { ImportDestination, type ImportDestinationMode } from '@/components/import/ImportDestination'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { unraidApi, type UnraidConnection } from '@/api/client'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { useDevicePick } from '@/hooks/useDevicePick'
import { IMPORTER } from '@/utils/importers'
import { apiErrorDetail } from '@/utils/apiError'
import { toast } from 'sonner'
import type { UnraidNode, UnraidEdge, UnraidNodeType } from './types'

interface UnraidImportModalProps {
  open: boolean
  onClose: () => void
  onAddToCanvas: (nodes: UnraidNode[], edges: UnraidEdge[]) => void
  onInventoryImported?: () => void
}

const ACCENT = IMPORTER.unraid.accent

interface ConnectionForm {
  host: string
  /** Blank = the scheme's default port. */
  port: string
  api_key: string
  use_https: boolean
  verify_tls: boolean
}

const DEFAULT_FORM: ConnectionForm = {
  host: '',
  port: '',
  api_key: '',
  // Off, like Unraid's own "Use SSL/TLS" default.
  use_https: false,
  // Unraid's own certificate is self-signed.
  verify_tls: false,
}

// Display order. VMs go before the containers: a server runs a handful of VMs
// and dozens of containers, and listed last they sat below the fold where
// nobody scrolled to them.
const GROUPS: readonly DeviceGroup<UnraidNodeType>[] = [
  { type: 'docker_host', label: 'Server', icon: Server, color: ACCENT },
  {
    type: 'vm',
    label: 'Virtual Machines',
    icon: Box,
    color: '#a855f7',
    note: "Unraid does not report a VM's IP or MAC, so these come in without one. If a network scan already found a VM, merge the two in the Device Inventory.",
  },
  { type: 'docker_container', label: 'Containers', icon: Container, color: '#00d4ff' },
]

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n !== 1 ? 's' : ''}`
}

export function UnraidImportModal({ open, onClose, onAddToCanvas, onInventoryImported }: UnraidImportModalProps) {
  const [form, setForm] = useState<ConnectionForm>(DEFAULT_FORM)
  const connection = useConnectionTest('Request failed - check host address')
  const [loading, setLoading] = useState(false)
  const pick = useDevicePick<UnraidNode, UnraidEdge>()
  const [importMode, setImportMode] = useState<ImportDestinationMode>('pending')
  // Same meaning in both modes: stopped devices are imported and listed, or neither.
  const [includeOffline, setIncludeOffline] = useState(true)

  const updateField = (field: keyof ConnectionForm, value: string) =>
    setForm((f) => ({ ...f, [field]: value }))

  const buildPayload = (): UnraidConnection => ({
    host: form.host.trim(),
    port: Number(form.port) || undefined,
    api_key: form.api_key.trim() || undefined,
    use_https: form.use_https,
    verify_tls: form.use_https && form.verify_tls,
    include_offline: includeOffline,
  })

  const handleTestConnection = async () => {
    if (!form.host.trim()) { toast.error('Enter an Unraid host'); return }
    await connection.run(async () => (await unraidApi.testConnection(buildPayload())).data)
  }

  const handleFetchDevices = async () => {
    if (!form.host.trim()) { toast.error('Enter an Unraid host'); return }
    setLoading(true)
    try {
      if (importMode === 'pending') {
        await unraidApi.importToPending(buildPayload())
        onInventoryImported?.()
        handleClose()
      } else {
        const res = await unraidApi.importNetwork(buildPayload())
        pick.load(res.data.nodes, res.data.edges)
        const count = (type: UnraidNodeType, noun: string) =>
          plural(res.data.nodes.filter((d) => d.type === type).length, noun)
        if (res.data.nodes.every((n) => n.type === 'docker_host')) {
          toast.info('No containers or VMs found')
        } else {
          toast.success(`Found ${count('docker_container', 'container')} and ${count('vm', 'VM')}`)
        }
        if (res.data.notice) toast.warning(res.data.notice)
      }
    } catch (err: unknown) {
      toast.error(apiErrorDetail(err, 'Failed to fetch Unraid devices'))
    } finally {
      setLoading(false)
    }
  }

  const handleAddToCanvas = () => {
    const { nodes: selectedDevices, edges: selectedEdges } = pick.selection()
    onAddToCanvas(selectedDevices, selectedEdges)
    toast.success(`Added ${selectedDevices.length} device${selectedDevices.length !== 1 ? 's' : ''} to canvas`)
    handleClose()
  }

  const handleClose = () => {
    pick.clear()
    connection.reset()
    setImportMode('pending')
    setIncludeOffline(true)
    onClose()
  }

  return (
    <ImportModalShell
      importer="unraid"
      open={open}
      onClose={handleClose}
      connection={connection}
      onTest={handleTestConnection}
      action={{ label: importMode === 'pending' ? 'Import to Inventory' : 'Fetch Devices', icon: HardDrive, onClick: handleFetchDevices }}
      busy={loading}
      options={
        <>
          <ImportDestination name="unraid-import-mode" value={importMode} onChange={setImportMode} accent={ACCENT} />
          <label className="flex items-center gap-2 rounded-md border border-border bg-background/60 px-3 py-2.5 text-xs cursor-pointer text-foreground">
            <input
              type="checkbox"
              checked={includeOffline}
              onChange={(e) => setIncludeOffline(e.target.checked)}
              className="w-3 h-3 cursor-pointer"
              style={{ accentColor: ACCENT }}
            />
            Include stopped containers and VMs
          </label>
        </>
      }
      hint={
        <>
          Leave the API key blank to use the key configured on the server (.env).
          Create one under Settings &gt; Management Access &gt; API Keys with read access to Docker, VMs and Info.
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
                {[device.model, device.status].filter(Boolean).join(' - ')}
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
          onAccent={IMPORTER.unraid.onAccent}
        />
      )}
    >
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Unraid Host</Label>
          <Input
            value={form.host}
            onChange={(e) => updateField('host', e.target.value)}
            placeholder="192.168.1.x or tower.local"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Port</Label>
          <Input
            value={form.port}
            onChange={(e) => updateField('port', e.target.value)}
            placeholder={form.use_https ? '443' : '80'}
            type="number"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="col-span-2 space-y-1">
          <Label className="text-xs text-muted-foreground">API Key</Label>
          <Input
            value={form.api_key}
            onChange={(e) => updateField('api_key', e.target.value)}
            type="password"
            autoComplete="new-password"
            className="text-sm bg-background border-border"
          />
        </div>
        <div className="col-span-2 flex flex-wrap items-center gap-x-6 gap-y-2 pt-1">
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={form.use_https}
              onChange={(e) => setForm((f) => ({ ...f, use_https: e.target.checked }))}
              className="w-3 h-3 cursor-pointer"
              style={{ accentColor: ACCENT }}
            />
            Use HTTPS
          </label>
          {form.use_https && (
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
          )}
        </div>
        {!form.use_https && (
          <p className="col-span-2 text-[11px] text-warning">
            Over HTTP the API key is sent unencrypted. Tick Use HTTPS if the server has SSL turned on.
          </p>
        )}
      </div>
    </ImportModalShell>
  )
}
