import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { ImportModalShell } from '@/components/import/ImportModalShell'
import { portainerApi, type PortainerConfigData, type PortainerCounts } from '@/api/client'
import { useConnectionTest } from '@/hooks/useConnectionTest'
import { apiErrorDetail } from '@/utils/apiError'

interface PortainerImportModalProps {
  open: boolean
  onClose: () => void
  onInventoryImported?: () => void
}

export function PortainerImportModal({
  open, onClose, onInventoryImported,
}: PortainerImportModalProps) {
  const [config, setConfig] = useState<PortainerConfigData | null>(null)
  const [loading, setLoading] = useState(false)
  const [importing, setImporting] = useState(false)
  const [counts, setCounts] = useState<PortainerCounts | null>(null)
  const connection = useConnectionTest('Portainer connection failed')

  useEffect(() => {
    if (!open) return
    setLoading(true)
    portainerApi.getConfig()
      .then((res) => setConfig(res.data))
      .catch((e) => {
        setConfig(null)
        toast.error(apiErrorDetail(e, 'Could not load Portainer configuration'))
      })
      .finally(() => setLoading(false))
  }, [open])

  const handleClose = () => {
    setConfig(null)
    setCounts(null)
    connection.reset()
    onClose()
  }

  const handleTestConnection = async () => {
    setCounts(null)
    const result = await connection.run(async () => (await portainerApi.testConnection({})).data)
    setCounts(result?.counts ?? null)
  }

  const handleImport = async () => {
    setImporting(true)
    try {
      await portainerApi.importToPending({})
      if (onInventoryImported) onInventoryImported()
      else toast.success('Portainer import started — check Scan History for results')
      handleClose()
    } catch (e) {
      toast.error(apiErrorDetail(e, 'Portainer import failed'))
    } finally {
      setImporting(false)
    }
  }

  return (
    <ImportModalShell
      importer="portainer"
      open={open}
      onClose={handleClose}
      connection={connection}
      onTest={handleTestConnection}
      action={{
        label: 'Import to Inventory',
        onClick: handleImport,
        disabled: !config?.configured || loading,
      }}
      busy={importing || loading}
      hint={<>Read-only. Portainer is never changed. The import updates the Device Inventory; approve devices before placing them on a canvas.</>}
      options={
        <div className="space-y-2 rounded-md border border-border bg-background/60 px-3 py-2.5">
          <span className="block text-xs text-muted-foreground">Configured Portainer instances</span>
          {loading && <p className="text-xs text-muted-foreground">Loading configuration…</p>}
          {!loading && !config?.configured && (
            <p className="text-xs text-warning">
              No instances configured. Add PORTAINER_INSTANCES to the Homelable backend .env and restart the backend.
            </p>
          )}
          {config?.instances.map((instance) => (
            <div key={instance.name} className="flex items-center justify-between gap-3 text-xs">
              <span className="font-medium text-foreground">{instance.name}</span>
              <span className="font-mono text-muted-foreground break-all text-right">
                {instance.url}{instance.verify_tls ? '' : ' · TLS verification off'}
              </span>
            </div>
          ))}
          {config?.configured && (
            <p className="text-[11px] text-muted-foreground">
              {config.instances.length} instance(s) configured. API keys are held only in the backend environment and are never shown here.
            </p>
          )}
          {counts && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-border">
              {[
                ['Instances', counts.instances],
                ['Environments', counts.environments],
                ['Stacks', counts.stacks],
                ['Containers', counts.containers],
              ].map(([label, value]) => (
                <div key={label} className="rounded bg-background px-2 py-1.5">
                  <span className="block text-[10px] text-muted-foreground">{label}</span>
                  <span className="text-sm font-mono text-foreground">{value}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      }
    >
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground">
          This importer reads Docker endpoint metadata, stack metadata and the container list.
          Portainer stack responses can contain environment variables and Git settings; Homelable discards those
          fields immediately and does not store or display them. Compose files and container inspect data are not fetched.
        </p>
      </div>
    </ImportModalShell>
  )
}
