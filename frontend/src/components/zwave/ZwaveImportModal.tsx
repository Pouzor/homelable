import { useState } from 'react'
import { RadioTower, Share2, Cpu } from 'lucide-react'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { ImportDestination, type ImportDestinationMode } from '@/components/import/ImportDestination'
import { AddToCanvasButton, DevicePickList, type DeviceGroup } from '@/components/import/DevicePickList'
import { MqttConnectionFields } from '@/components/import/MqttConnectionFields'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { zwaveApi } from '@/api/client'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { useDevicePick } from '@/hooks/useDevicePick'
import { IMPORTER } from '@/utils/importers'
import { DEFAULT_MQTT, mqttPayload, type MqttConnection } from '@/utils/mqttConnection'
import { apiErrorDetail } from '@/utils/apiError'
import { toast } from 'sonner'
import type { ZwaveNode, ZwaveEdge } from './types'

interface ZwaveImportModalProps {
  open: boolean
  onClose: () => void
  onAddToCanvas: (nodes: ZwaveNode[], edges: ZwaveEdge[]) => void
  onInventoryImported?: (
    coordinator?: { id: string; label: string; ieee_address: string } | null,
  ) => void
}

const ACCENT = IMPORTER.zwave.accent

/** Z-Wave JS UI's MQTT settings: the topic prefix and the gateway name. */
interface GatewayForm {
  prefix: string
  gateway_name: string
}

const DEFAULT_GATEWAY: GatewayForm = {
  prefix: 'zwave',
  gateway_name: 'zwavejs2mqtt',
}

const GROUPS: readonly DeviceGroup<ZwaveNode['type']>[] = [
  { type: 'zwave_coordinator', label: 'Controller', icon: RadioTower, color: '#ff6e00' },
  { type: 'zwave_router', label: 'Router', icon: Share2, color: '#39d353' },
  { type: 'zwave_enddevice', label: 'End Device', icon: Cpu, color: '#e3b341' },
]

export function ZwaveImportModal({ open, onClose, onAddToCanvas, onInventoryImported }: ZwaveImportModalProps) {
  const [mqtt, setMqtt] = useState<MqttConnection>(DEFAULT_MQTT)
  const [gateway, setGateway] = useState<GatewayForm>(DEFAULT_GATEWAY)
  const connection = useConnectionTest('Request failed — check broker address')
  const [loading, setLoading] = useState(false)
  const pick = useDevicePick<ZwaveNode, ZwaveEdge>()
  const [importMode, setImportMode] = useState<ImportDestinationMode>('pending')

  const buildPayload = () => ({
    ...mqttPayload(mqtt),
    prefix: gateway.prefix.trim() || 'zwave',
    gateway_name: gateway.gateway_name.trim() || 'zwavejs2mqtt',
  })

  const handleTestConnection = async () => {
    if (!mqtt.host.trim()) { toast.error('Enter a broker hostname'); return }
    await connection.run(async () => (await zwaveApi.testConnection(mqttPayload(mqtt))).data)
  }

  const handleFetchDevices = async () => {
    if (!mqtt.host.trim()) { toast.error('Enter a broker hostname'); return }
    setLoading(true)
    try {
      if (importMode === 'pending') {
        await zwaveApi.importToPending(buildPayload())
        toast.success('Z-Wave import started — track progress in Scan History')
        onInventoryImported?.(null)
        handleClose()
      } else {
        const res = await zwaveApi.importNetwork(buildPayload())
        pick.load(res.data.nodes, res.data.edges)
        if (res.data.device_count === 0) {
          toast.info('No Z-Wave devices found')
        } else {
          toast.success(`Found ${res.data.device_count} device${res.data.device_count !== 1 ? 's' : ''}`)
        }
      }
    } catch (err: unknown) {
      toast.error(apiErrorDetail(err, 'Failed to fetch Z-Wave devices'))
    } finally {
      setLoading(false)
    }
  }

  const handleAddToCanvas = () => {
    const { nodes: selectedDevices, edges: selectedEdges } = pick.selection()
    onAddToCanvas(selectedDevices, selectedEdges)
    toast.success(`Added ${selectedDevices.length} device${selectedDevices.length !== 1 ? 's' : ''} to canvas`)
    onClose()
  }

  const handleClose = () => {
    pick.clear()
    connection.reset()
    setImportMode('pending')
    onClose()
  }

  return (
    <ImportModalShell
      importer="zwave"
      title="Z-Wave Import"
      open={open}
      onClose={handleClose}
      connection={connection}
      onTest={handleTestConnection}
      action={{ label: importMode === 'pending' ? 'Import to Inventory' : 'Fetch Devices', icon: RadioTower, onClick: handleFetchDevices }}
      busy={loading}
      options={
        <>
          <ImportDestination name="zwave-import-mode" value={importMode} onChange={setImportMode} accent={ACCENT} />
        </>
      }
      hint={
        <>
          Make sure the gateway name matches your Z-Wave JS UI configuration.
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
              <div className="text-foreground font-medium truncate">{device.friendly_name}</div>
              <div className="font-mono text-[10px] text-muted-foreground truncate">{device.ieee_address}</div>
              {(device.model || device.vendor) && (
                <div className="text-[10px] text-muted-foreground truncate">
                  {[device.vendor, device.model].filter(Boolean).join(' · ')}
                </div>
              )}
            </>
          )}
        />
      }
      footer={pick.devices.length > 0 && (
        <AddToCanvasButton
          count={pick.checked.size}
          onClick={handleAddToCanvas}
          accent={ACCENT}
          onAccent={IMPORTER.zwave.onAccent}
        />
      )}
    >
      <MqttConnectionFields value={mqtt} onChange={setMqtt} accent={ACCENT}>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">MQTT Prefix</Label>
          <Input
            value={gateway.prefix}
            onChange={(e) => setGateway((g) => ({ ...g, prefix: e.target.value }))}
            placeholder="zwave"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
        <div className="space-y-1">
          <Label className="text-xs text-muted-foreground">Gateway Name</Label>
          <Input
            value={gateway.gateway_name}
            onChange={(e) => setGateway((g) => ({ ...g, gateway_name: e.target.value }))}
            placeholder="zwavejs2mqtt"
            className="font-mono text-sm bg-background border-border"
          />
        </div>
      </MqttConnectionFields>
    </ImportModalShell>
  )
}
