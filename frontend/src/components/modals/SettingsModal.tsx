import { useState, useEffect, type ReactNode } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import {
  settingsApi,
  proxmoxApi,
  unraidApi,
  zigbeeApi,
  zwaveApi,
  unifiApi,
  omadaApi,
  tailscaleApi,
  type ProxmoxConfigData,
  type UnraidConfigData,
  type ZigbeeConfigData,
  type ZwaveConfigData,
  type UnifiConfigData,
  type UnifiImportModes,
  type OmadaConfigData,
  type OmadaImportModes,
  type TailscaleConfigData,
} from '@/api/client'
import { useCanvasStore } from '@/stores/canvasStore'
import { useWalkthroughStore } from '@/stores/walkthroughStore'
import { toast } from 'sonner'
import { apiErrorDetail } from '@/utils/apiError'
import { GitSyncSettings } from './GitSyncSettings'
import {
  type AlignmentSettings,
  readAlignmentSettings,
  writeAlignmentSettings,
  subscribeAlignmentSettings,
} from '@/utils/alignmentSettings'
import {
  type AutosaveSettings,
  readAutosaveSettings,
  writeAutosaveSettings,
  subscribeAutosaveSettings,
} from '@/utils/autosaveSettings'
import {
  type HoverHighlightSettings,
  readHoverHighlightSettings,
  writeHoverHighlightSettings,
  subscribeHoverHighlightSettings,
} from '@/utils/hoverHighlightSettings'

const STANDALONE = import.meta.env.VITE_STANDALONE === 'true'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
}

interface MeshAutoSyncProps {
  title: string
  accent: string
  hostConfigured: boolean
  envHostVar: string
  enabled: boolean
  onEnabledChange: (v: boolean) => void
  interval: number
  onIntervalChange: (v: number) => void
  description: string
  syncing: boolean
  onSyncNow: () => void
  /** Source-specific import options, applied to auto-sync and Re-sync now alike. */
  options?: ReactNode
}

/**
 * Auto-sync controls for an MQTT mesh import (Zigbee / Z-Wave). Mirrors the
 * Proxmox auto-sync block: connection config is env-only, so this only toggles
 * the scheduled activation + interval and offers an immediate re-sync. When no
 * MQTT host is set in the server env, it shows how to configure one instead.
 */
function MeshAutoSync({
  title, accent, hostConfigured, envHostVar, enabled, onEnabledChange,
  interval, onIntervalChange, description, syncing, onSyncNow, options,
}: MeshAutoSyncProps) {
  return (
    <div className="pt-3 border-t border-border space-y-2">
      <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">{title}</span>
      {!hostConfigured ? (
        <p className="text-[10px] text-warning leading-tight">
          No MQTT host configured. Set <span className="font-mono">{envHostVar}</span> in the server .env to enable auto-sync.
        </p>
      ) : (
        <>
          <label className="flex items-center justify-between gap-2 cursor-pointer">
            <span className="text-xs text-foreground">Auto-sync {title.replace(' auto-sync', '')} inventory</span>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => onEnabledChange(e.target.checked)}
              className="cursor-pointer"
              style={{ accentColor: accent }}
              aria-label={`Toggle ${title}`}
            />
          </label>
          <div className={enabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
            <label className="text-xs text-muted-foreground">Sync interval (s)</label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={300}
                max={86400}
                value={interval}
                onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) onIntervalChange(v) }}
                className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none"
                aria-label={`${title} interval`}
              />
              <span className="text-xs text-muted-foreground">seconds</span>
            </div>
            <p className="text-[10px] text-muted-foreground leading-tight">{description}</p>
          </div>
          {options}
          <div className="flex items-center gap-2 pt-1">
            <Button
              variant="outline"
              onClick={onSyncNow}
              disabled={syncing}
              className="h-7 text-xs"
              style={{ borderColor: accent, color: accent }}
            >
              {syncing ? 'Syncing…' : 'Re-sync now'}
            </Button>
            <span className="text-[10px] text-muted-foreground leading-tight">
              Runs one import immediately using the server .env config.
            </span>
          </div>
        </>
      )}
    </div>
  )
}

/** The controller's three inventories, described where the user ticks them. */
// Mirrors UnifiSyncConfig.sync_interval (ge=300, le=86400) on the backend.
const UNIFI_MIN_INTERVAL = 300
const UNIFI_MAX_INTERVAL = 86400
// Mirrors UnraidSyncConfig.sync_interval (ge=300, le=86400) on the backend.
const UNRAID_MIN_INTERVAL = 300
const UNRAID_MAX_INTERVAL = 86400
// Mirrors OmadaSyncConfig.sync_interval (ge=300, le=86400) on the backend.
const OMADA_MIN_INTERVAL = 300
const OMADA_MAX_INTERVAL = 86400
// Mirrors TailscaleSyncConfig.sync_interval (ge=300, le=86400) on the backend.
const TAILSCALE_MIN_INTERVAL = 300
const TAILSCALE_MAX_INTERVAL = 86400

const UNIFI_SOURCES: { key: keyof UnifiImportModes; label: string; hint: string }[] = [
  { key: 'infrastructure', label: 'Infrastructure', hint: 'stat/device — adopted APs, switches, gateways.' },
  { key: 'known_clients', label: 'Known clients', hint: 'list/user — every client ever recorded. No IP, and long on a busy site.' },
  { key: 'active_clients', label: 'Active clients', hint: 'stat/sta — connected right now, with IP and switch port.' },
]

const OMADA_SOURCES: { key: keyof OmadaImportModes; label: string; hint: string }[] = [
  { key: 'infrastructure', label: 'Infrastructure', hint: 'Adopted gateways, switches and APs.' },
  { key: 'clients', label: 'Clients', hint: 'Connected right now, with IP and switch port or AP.' },
]

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const [interval, setIntervalValue] = useState(60)
  const [serviceCheckEnabled, setServiceCheckEnabled] = useState(false)
  const [serviceInterval, setServiceInterval] = useState(300)
  // STATUS_CHECKER_ENABLED=false on the server: no check job runs, so the
  // controls below would change nothing until it is switched back on.
  const [checkerEnabled, setCheckerEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const [pmConfig, setPmConfig] = useState<ProxmoxConfigData | null>(null)
  const [pmSyncEnabled, setPmSyncEnabled] = useState(false)
  const [pmInterval, setPmInterval] = useState(3600)
  const [pmSyncing, setPmSyncing] = useState(false)
  const [urConfig, setUrConfig] = useState<UnraidConfigData | null>(null)
  const [urSyncEnabled, setUrSyncEnabled] = useState(false)
  const [urInterval, setUrInterval] = useState(3600)
  const [urIncludeOffline, setUrIncludeOffline] = useState(true)
  const [urSyncing, setUrSyncing] = useState(false)
  const [zbConfig, setZbConfig] = useState<ZigbeeConfigData | null>(null)
  const [zbSyncEnabled, setZbSyncEnabled] = useState(false)
  const [zbInterval, setZbInterval] = useState(3600)
  const [zbMeshLinks, setZbMeshLinks] = useState(false)
  const [zbSyncing, setZbSyncing] = useState(false)
  const [zwConfig, setZwConfig] = useState<ZwaveConfigData | null>(null)
  const [zwSyncEnabled, setZwSyncEnabled] = useState(false)
  const [zwInterval, setZwInterval] = useState(3600)
  const [zwSyncing, setZwSyncing] = useState(false)
  const [unConfig, setUnConfig] = useState<UnifiConfigData | null>(null)
  const [unSyncEnabled, setUnSyncEnabled] = useState(false)
  const [unInterval, setUnInterval] = useState(3600)
  const [unModes, setUnModes] = useState<UnifiImportModes>({
    infrastructure: true,
    known_clients: false,
    active_clients: false,
  })
  const [unSyncing, setUnSyncing] = useState(false)
  const [omConfig, setOmConfig] = useState<OmadaConfigData | null>(null)
  const [omSyncEnabled, setOmSyncEnabled] = useState(false)
  const [omInterval, setOmInterval] = useState(3600)
  const [omModes, setOmModes] = useState<OmadaImportModes>({ infrastructure: true, clients: false })
  const [omSyncing, setOmSyncing] = useState(false)
  const [tsConfig, setTsConfig] = useState<TailscaleConfigData | null>(null)
  const [tsSyncEnabled, setTsSyncEnabled] = useState(false)
  const [tsInterval, setTsInterval] = useState(3600)
  const [tsIncludeShared, setTsIncludeShared] = useState(false)
  // Comma-separated in the input; a list on the wire.
  const [tsTags, setTsTags] = useState('')
  const [tsSyncing, setTsSyncing] = useState(false)
  const [alignment, setAlignment] = useState<AlignmentSettings>(readAlignmentSettings)
  const [autosave, setAutosave] = useState<AutosaveSettings>(readAutosaveSettings)
  const [hoverHighlight, setHoverHighlight] = useState<HoverHighlightSettings>(readHoverHighlightSettings)
  const anyUnifiSource = unModes.infrastructure || unModes.known_clients || unModes.active_clients
  // Saving with every source unticked 422s on the backend, aborting the save
  // after the other configs already persisted — refuse it up front instead.
  const unifiBlocksSave = !STANDALONE && unConfig !== null && !anyUnifiSource
  const anyOmadaSource = omModes.infrastructure || omModes.clients
  const omadaBlocksSave = !STANDALONE && omConfig !== null && !anyOmadaSource
  const hideIp = useCanvasStore((s) => s.hideIp)
  const setHideIp = useCanvasStore((s) => s.setHideIp)

  useEffect(() => {
    if (!open || STANDALONE) return
    settingsApi.get()
      .then((res) => {
        setIntervalValue(res.data.interval_seconds)
        setServiceCheckEnabled(res.data.service_check_enabled)
        setServiceInterval(res.data.service_check_interval)
        setCheckerEnabled(res.data.status_checker_enabled !== false)
      })
      .catch(() => {/* use default */})
    proxmoxApi.getConfig()
      .then((res) => {
        setPmConfig(res.data)
        setPmSyncEnabled(res.data.sync_enabled)
        setPmInterval(res.data.sync_interval)
      })
      .catch(() => {/* proxmox not configured */})
    unraidApi.getConfig()
      .then((res) => {
        setUrConfig(res.data)
        setUrSyncEnabled(res.data.sync_enabled)
        setUrInterval(res.data.sync_interval)
        setUrIncludeOffline(res.data.include_offline)
      })
      .catch(() => {/* unraid not configured */})
    zigbeeApi.getConfig()
      .then((res) => {
        setZbConfig(res.data)
        setZbSyncEnabled(res.data.sync_enabled)
        setZbInterval(res.data.sync_interval)
        setZbMeshLinks(res.data.include_mesh_links)
      })
      .catch(() => {/* zigbee not configured */})
    zwaveApi.getConfig()
      .then((res) => {
        setZwConfig(res.data)
        setZwSyncEnabled(res.data.sync_enabled)
        setZwInterval(res.data.sync_interval)
      })
      .catch(() => {/* zwave not configured */})
    unifiApi.getConfig()
      .then((res) => {
        setUnConfig(res.data)
        setUnSyncEnabled(res.data.sync_enabled)
        setUnInterval(res.data.sync_interval)
        setUnModes(res.data.modes)
      })
      .catch(() => {/* unifi not configured */})
    omadaApi.getConfig()
      .then((res) => {
        setOmConfig(res.data)
        setOmSyncEnabled(res.data.sync_enabled)
        setOmInterval(res.data.sync_interval)
        setOmModes(res.data.modes)
      })
      .catch(() => {/* omada not configured */})
    tailscaleApi.getConfig()
      .then((res) => {
        setTsConfig(res.data)
        setTsSyncEnabled(res.data.sync_enabled)
        setTsInterval(res.data.sync_interval)
        setTsIncludeShared(res.data.include_shared)
        setTsTags(res.data.tags.join(', '))
      })
      .catch(() => {/* tailscale not configured */})
  }, [open])

  useEffect(() => subscribeAlignmentSettings(setAlignment), [])
  useEffect(() => subscribeAutosaveSettings(setAutosave), [])
  useEffect(() => subscribeHoverHighlightSettings(setHoverHighlight), [])

  const updateAlignment = (patch: Partial<AlignmentSettings>) => {
    const next = { ...alignment, ...patch }
    setAlignment(next)
    writeAlignmentSettings(next)
  }

  const updateHoverHighlight = (patch: Partial<HoverHighlightSettings>) => {
    const next = { ...hoverHighlight, ...patch }
    setHoverHighlight(next)
    writeHoverHighlightSettings(next)
  }

  const updateAutosave = (patch: Partial<AutosaveSettings>) => {
    const next = { ...autosave, ...patch }
    setAutosave(next)
    writeAutosaveSettings(next)
  }

  const handleSyncNow = async () => {
    setPmSyncing(true)
    try {
      await proxmoxApi.syncNow()
      toast.success('Proxmox sync started')
    } catch {
      toast.error('Failed to start Proxmox sync')
    } finally {
      setPmSyncing(false)
    }
  }

  const handleUrSyncNow = async () => {
    setUrSyncing(true)
    try {
      await unraidApi.syncNow()
      toast.success('Unraid sync started')
    } catch {
      toast.error('Failed to start Unraid sync')
    } finally {
      setUrSyncing(false)
    }
  }

  const handleUnSyncNow = async () => {
    setUnSyncing(true)
    try {
      const res = await unifiApi.syncNow()
      const { infra_count, client_count } = res.data
      toast.success(`UniFi sync done — ${infra_count} device(s), ${client_count} client(s)`)
    } catch {
      toast.error('Failed to run UniFi sync')
    } finally {
      setUnSyncing(false)
    }
  }

  const handleOmSyncNow = async () => {
    setOmSyncing(true)
    try {
      const res = await omadaApi.syncNow()
      const { infra_count, client_count } = res.data
      toast.success(`Omada sync done — ${infra_count} device(s), ${client_count} client(s)`)
    } catch (e) {
      toast.error(`Failed to run Omada sync — ${apiErrorDetail(e, 'unknown error')}`)
    } finally {
      setOmSyncing(false)
    }
  }

  const handleTsSyncNow = async () => {
    setTsSyncing(true)
    try {
      const res = await tailscaleApi.syncNow()
      const { device_count, online_count } = res.data
      toast.success(`Tailscale sync done — ${device_count} device(s), ${online_count} online`)
    } catch (e) {
      toast.error(`Failed to run Tailscale sync — ${apiErrorDetail(e, 'unknown error')}`)
    } finally {
      setTsSyncing(false)
    }
  }

  const handleZbSyncNow = async () => {
    setZbSyncing(true)
    try {
      await zigbeeApi.syncNow()
      toast.success('Zigbee sync started')
    } catch {
      toast.error('Failed to start Zigbee sync')
    } finally {
      setZbSyncing(false)
    }
  }

  const handleZwSyncNow = async () => {
    setZwSyncing(true)
    try {
      await zwaveApi.syncNow()
      toast.success('Z-Wave sync started')
    } catch {
      toast.error('Failed to start Z-Wave sync')
    } finally {
      setZwSyncing(false)
    }
  }

  const handleSave = async () => {
    // Canvas prefs (alignment, hide-IP) persist on change; only the backend
    // status-check interval needs an API round-trip.
    if (STANDALONE) {
      onClose()
      return
    }
    setSaving(true)
    try {
      await settingsApi.save({
        interval_seconds: interval,
        service_check_enabled: serviceCheckEnabled,
        service_check_interval: serviceInterval,
      })
      if (pmConfig) {
        // Connection config (host/port/token/verify) is env-only; only the
        // auto-sync activation is persisted.
        await proxmoxApi.saveConfig({
          sync_enabled: pmSyncEnabled,
          sync_interval: pmInterval,
        })
      }
      if (urConfig) {
        // Connection config (host/port/key/verify) is env-only. Clamped as for
        // UniFi: the input's min/max never stop a typed value, and a 422 here
        // would abort the save after the configs above already persisted.
        const clamped = Math.min(UNRAID_MAX_INTERVAL, Math.max(UNRAID_MIN_INTERVAL, Math.round(urInterval)))
        if (clamped !== urInterval) setUrInterval(clamped)
        await unraidApi.saveConfig({
          sync_enabled: urSyncEnabled,
          sync_interval: clamped,
          include_offline: urIncludeOffline,
        })
      }
      if (zbConfig) {
        // MQTT connection config is env-only; only the activation is persisted.
        await zigbeeApi.saveConfig({
          sync_enabled: zbSyncEnabled,
          sync_interval: zbInterval,
          include_mesh_links: zbMeshLinks,
        })
      }
      if (zwConfig) {
        await zwaveApi.saveConfig({
          sync_enabled: zwSyncEnabled,
          sync_interval: zwInterval,
        })
      }
      if (unConfig) {
        // Connection config is env-only; the activation and which of the
        // controller's three inventories to pull are what persist.
        // Clamp: the input's min/max never stopped a typed value, and a
        // sync_interval outside the range 422s — which would abort the save
        // after the configs above already persisted.
        const clamped = Math.min(UNIFI_MAX_INTERVAL, Math.max(UNIFI_MIN_INTERVAL, Math.round(unInterval)))
        if (clamped !== unInterval) setUnInterval(clamped)
        await unifiApi.saveConfig({
          sync_enabled: unSyncEnabled,
          sync_interval: clamped,
          modes: unModes,
        })
      }
      if (omConfig) {
        // Connection config is env-only; same clamp as UniFi above.
        const clamped = Math.min(OMADA_MAX_INTERVAL, Math.max(OMADA_MIN_INTERVAL, Math.round(omInterval)))
        if (clamped !== omInterval) setOmInterval(clamped)
        await omadaApi.saveConfig({
          sync_enabled: omSyncEnabled,
          sync_interval: clamped,
          modes: omModes,
        })
      }
      if (tsConfig) {
        // The credential and the tailnet are env-only; the activation and the
        // filters persist. Clamped for the same reason as UniFi.
        const clamped = Math.min(TAILSCALE_MAX_INTERVAL, Math.max(TAILSCALE_MIN_INTERVAL, Math.round(tsInterval)))
        if (clamped !== tsInterval) setTsInterval(clamped)
        await tailscaleApi.saveConfig({
          sync_enabled: tsSyncEnabled,
          sync_interval: clamped,
          include_shared: tsIncludeShared,
          tags: tsTags.split(',').map((t) => t.trim()).filter(Boolean),
        })
      }
      toast.success('Settings saved')
      onClose()
    } catch {
      toast.error('Failed to save settings')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="bg-popover border-border max-w-[calc(100%-2rem)] sm:max-w-3xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-foreground">Settings</DialogTitle>
        </DialogHeader>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-5 py-2">
          {/* Left column */}
          <div className="space-y-5">
          {/* Status checker */}
          {!STANDALONE && (
          <div className="space-y-1.5">
            <label className="text-xs text-muted-foreground">Status check interval (s)</label>
            {!checkerEnabled && (
              <p className="text-[10px] text-warning leading-tight">
                Status checks are disabled on the server (STATUS_CHECKER_ENABLED=false): nodes and
                services are not probed. These settings apply once it is switched back on.
              </p>
            )}
            <div className={checkerEnabled ? 'flex items-center gap-2' : 'flex items-center gap-2 opacity-50'}>
              <input
                type="number"
                min={10}
                max={3600}
                disabled={!checkerEnabled}
                aria-label="Status check interval"
                value={interval}
                onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) setIntervalValue(v) }}
                className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-primary"
              />
              <span className="text-xs text-muted-foreground">seconds</span>
            </div>
            <p className="text-[10px] text-muted-foreground leading-tight">
              How often node health is polled (ping, HTTP, SSH…)
            </p>

            <label className="flex items-center justify-between gap-2 cursor-pointer pt-2">
              <span className="text-xs text-foreground">Check services individually</span>
              <input
                type="checkbox"
                checked={serviceCheckEnabled}
                disabled={!checkerEnabled}
                onChange={(e) => setServiceCheckEnabled(e.target.checked)}
                className="cursor-pointer accent-primary"
                aria-label="Toggle per-service status checks"
              />
            </label>

            <div className={serviceCheckEnabled && checkerEnabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
              <label className="text-xs text-muted-foreground">Service check interval (s)</label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={30}
                  max={3600}
                  disabled={!checkerEnabled}
                  value={serviceInterval}
                  onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) setServiceInterval(v) }}
                  className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-primary"
                  aria-label="Service check interval"
                />
                <span className="text-xs text-muted-foreground">seconds</span>
              </div>
              <p className="text-[10px] text-muted-foreground leading-tight">
                Probes each service port. Offline services turn red. Default 300s (5 min).
              </p>
            </div>
          </div>
          )}

          {/* Canvas */}
          <div className="pt-3 border-t border-border space-y-3">
            <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Canvas</span>

            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-xs text-foreground">Snap to nodes</span>
              <input
                type="checkbox"
                checked={alignment.enabled}
                onChange={(e) => updateAlignment({ enabled: e.target.checked })}
                className="cursor-pointer accent-primary"
                aria-label="Toggle alignment guides"
              />
            </label>

            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-xs text-foreground">Hide IP addresses</span>
              <input
                type="checkbox"
                checked={hideIp}
                onChange={(e) => setHideIp(e.target.checked)}
                className="cursor-pointer accent-primary"
                aria-label="Toggle IP address masking"
              />
            </label>

            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-xs text-foreground">Highlight links on hover</span>
              <input
                type="checkbox"
                checked={hoverHighlight.enabled}
                onChange={(e) => updateHoverHighlight({ enabled: e.target.checked })}
                className="cursor-pointer accent-primary"
                aria-label="Toggle hover highlight"
              />
            </label>

            <div className={alignment.enabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
              <label className="text-xs text-muted-foreground">Snap distance</label>
              <div className="flex items-center gap-2">
                <input
                  type="range"
                  min={2}
                  max={16}
                  step={1}
                  value={alignment.threshold}
                  onChange={(e) => updateAlignment({ threshold: Number(e.target.value) })}
                  className="flex-1 cursor-pointer accent-primary"
                  aria-label="Alignment snap threshold"
                />
                <span className="font-mono text-[11px] text-foreground w-8 text-right">{alignment.threshold}px</span>
              </div>
              <p className="text-[10px] text-muted-foreground leading-tight">
                Distance at which dragged nodes snap to neighbours. Hold Alt while dragging to disable.
              </p>
            </div>

            <label className="flex items-center justify-between gap-2 cursor-pointer">
              <span className="text-xs text-foreground">Autosave canvas</span>
              <input
                type="checkbox"
                checked={autosave.enabled}
                onChange={(e) => updateAutosave({ enabled: e.target.checked })}
                className="cursor-pointer accent-primary"
                aria-label="Toggle autosave"
              />
            </label>

            <div className={autosave.enabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
              <label className="text-xs text-muted-foreground">Save after</label>
              <div className="flex items-center gap-2">
                <select
                  value={autosave.delay}
                  onChange={(e) => updateAutosave({ delay: Number(e.target.value) })}
                  disabled={!autosave.enabled}
                  className="px-2 py-1 rounded-md text-xs bg-background border border-border text-foreground focus:outline-none focus:border-primary"
                  aria-label="Autosave delay"
                >
                  <option value={3}>3 s</option>
                  <option value={5}>5 s</option>
                  <option value={10}>10 s</option>
                  <option value={30}>30 s</option>
                  <option value={60}>60 s</option>
                </select>
                <span className="text-xs text-muted-foreground">of inactivity</span>
              </div>
              <p className="text-[10px] text-muted-foreground leading-tight">
                Saves silently after this many seconds with no changes. Manual Ctrl+S still works.
              </p>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-xs text-foreground">Getting started tour</span>
              <Button
                variant="outline"
                size="sm"
                className="h-7 text-xs"
                onClick={() => { useWalkthroughStore.getState().start(); onClose() }}
              >
                Restart walkthrough
              </Button>
            </div>
          </div>
          </div>

          {/* Right column */}
          <div className="space-y-5">
          {/* Git sync — reads GIT_SYNC_* and runs a push; nothing to save. */}
          {!STANDALONE && <GitSyncSettings />}

          {/* Zigbee auto-sync */}
          {!STANDALONE && zbConfig && (
            <MeshAutoSync
              title="Zigbee auto-sync"
              accent="#39d353"
              hostConfigured={zbConfig.host_configured}
              envHostVar="ZIGBEE_MQTT_HOST"
              enabled={zbSyncEnabled}
              onEnabledChange={setZbSyncEnabled}
              interval={zbInterval}
              onIntervalChange={setZbInterval}
              description="Re-imports the Zigbee mesh into the pending inventory. Min 300s (5 min)."
              syncing={zbSyncing}
              onSyncNow={handleZbSyncNow}
              options={
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-xs text-foreground">
                    Import mesh links
                    <span className="block text-[10px] text-muted-foreground leading-tight">
                      Neighbour links too, not only the parent tree — many more edges.
                    </span>
                  </span>
                  <input
                    type="checkbox"
                    checked={zbMeshLinks}
                    onChange={(e) => setZbMeshLinks(e.target.checked)}
                    className="cursor-pointer"
                    style={{ accentColor: '#39d353' }}
                    aria-label="Import Zigbee mesh links"
                  />
                </label>
              }
            />
          )}

          {/* Z-Wave auto-sync */}
          {!STANDALONE && zwConfig && (
            <MeshAutoSync
              title="Z-Wave auto-sync"
              accent="#a855f7"
              hostConfigured={zwConfig.host_configured}
              envHostVar="ZWAVE_MQTT_HOST"
              enabled={zwSyncEnabled}
              onEnabledChange={setZwSyncEnabled}
              interval={zwInterval}
              onIntervalChange={setZwInterval}
              description="Re-imports the Z-Wave network into the pending inventory. Min 300s (5 min)."
              syncing={zwSyncing}
              onSyncNow={handleZwSyncNow}
            />
          )}

          {/* Proxmox auto-sync */}
          {!STANDALONE && pmConfig && (
          <div className="pt-3 border-t border-border space-y-2">
            <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Proxmox auto-sync</span>
            {!pmConfig.token_configured ? (
              <p className="text-[10px] text-warning leading-tight">
                No API token configured. Set <span className="font-mono">PROXMOX_TOKEN_ID</span> and{' '}
                <span className="font-mono">PROXMOX_TOKEN_SECRET</span> (or{' '}
                <span className="font-mono">PROXMOX_ENDPOINTS</span>) in the server .env to enable auto-sync.
              </p>
            ) : (
              <>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-xs text-foreground">Auto-sync Proxmox inventory</span>
                  <input
                    type="checkbox"
                    checked={pmSyncEnabled}
                    onChange={(e) => setPmSyncEnabled(e.target.checked)}
                    className="cursor-pointer accent-[#e57000]"
                    aria-label="Toggle Proxmox auto-sync"
                  />
                </label>
                <div className={pmSyncEnabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
                  <label className="text-xs text-muted-foreground">Sync interval (s)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={300}
                      max={86400}
                      value={pmInterval}
                      onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) setPmInterval(v) }}
                      className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-[#e57000]"
                      aria-label="Proxmox sync interval"
                    />
                    <span className="text-xs text-muted-foreground">seconds</span>
                  </div>
                  <p className="text-[10px] text-muted-foreground leading-tight">
                    Re-imports hosts/VMs/LXC into the pending inventory. Min 300s (5 min).
                  </p>
                </div>
                {(pmConfig.endpoints ?? []).length > 0 && (
                  <div className="space-y-1">
                    <span className="text-xs text-muted-foreground">Servers synced</span>
                    <ul className="space-y-0.5" aria-label="Proxmox servers synced">
                      {(pmConfig.endpoints ?? []).map((ep) => (
                        <li key={`${ep.host}:${ep.port}`} className="flex items-center gap-2 text-xs">
                          {ep.name && <span className="text-foreground">{ep.name}</span>}
                          <span className="font-mono text-muted-foreground">{ep.host}:{ep.port}</span>
                        </li>
                      ))}
                    </ul>
                    <p className="text-[10px] text-muted-foreground leading-tight">
                      Servers come from <span className="font-mono">PROXMOX_HOST</span> and{' '}
                      <span className="font-mono">PROXMOX_ENDPOINTS</span> in the server .env.
                    </p>
                  </div>
                )}
                {pmConfig.host || (pmConfig.endpoints ?? []).length > 0 ? (
                  <div className="flex items-center gap-2 pt-1">
                    <Button
                      variant="outline"
                      onClick={handleSyncNow}
                      disabled={pmSyncing}
                      className="h-7 text-xs border-[#e57000] text-[#e57000] hover:bg-[#e57000]/10"
                    >
                      {pmSyncing ? 'Syncing…' : 'Re-sync now'}
                    </Button>
                    <span className="text-[10px] text-muted-foreground leading-tight">
                      Runs one import per server immediately using the server .env config.
                    </span>
                  </div>
                ) : (
                  <p className="text-[10px] text-warning leading-tight pt-1">
                    Set <span className="font-mono">PROXMOX_HOST</span> in the server .env to enable manual re-sync.
                  </p>
                )}
              </>
            )}
          </div>
          )}
          {/* Unraid auto-sync */}
          {!STANDALONE && urConfig && (
          <div className="pt-3 border-t border-border space-y-2">
            <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Unraid auto-sync</span>
            {!(urConfig.api_key_configured && urConfig.host) ? (
              <p className="text-[10px] text-warning leading-tight">
                No Unraid server configured. Set <span className="font-mono">UNRAID_HOST</span> and{' '}
                <span className="font-mono">UNRAID_API_KEY</span> in the server .env to enable auto-sync.
              </p>
            ) : (
              <>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-xs text-foreground">Auto-sync Unraid containers and VMs</span>
                  <input
                    type="checkbox"
                    checked={urSyncEnabled}
                    onChange={(e) => setUrSyncEnabled(e.target.checked)}
                    className="cursor-pointer accent-[#e22828]"
                    aria-label="Toggle Unraid auto-sync"
                  />
                </label>
                <div className={urSyncEnabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
                  <label className="text-xs text-muted-foreground">Sync interval (s)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={300}
                      max={86400}
                      value={urInterval}
                      onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) setUrInterval(v) }}
                      className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-[#e22828]"
                      aria-label="Unraid sync interval"
                    />
                    <span className="text-xs text-muted-foreground">seconds</span>
                  </div>
                  <p className="text-[10px] text-muted-foreground leading-tight">
                    Re-imports the server, its containers and VMs into the pending inventory. Min 300s (5 min).
                  </p>
                </div>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-xs text-foreground">Include stopped containers and VMs</span>
                  <input
                    type="checkbox"
                    checked={urIncludeOffline}
                    onChange={(e) => setUrIncludeOffline(e.target.checked)}
                    className="cursor-pointer accent-[#e22828]"
                    aria-label="Include stopped Unraid containers and VMs"
                  />
                </label>
                <div className="flex items-center gap-2 pt-1">
                  <Button
                    variant="outline"
                    onClick={handleUrSyncNow}
                    disabled={urSyncing}
                    className="h-7 text-xs border-[#e22828] text-[#e22828] hover:bg-[#e22828]/10"
                  >
                    {urSyncing ? 'Syncing...' : 'Re-sync now'}
                  </Button>
                  <span className="text-[10px] text-muted-foreground leading-tight">
                    Runs one import immediately using the server .env config.
                  </span>
                </div>
              </>
            )}
          </div>
          )}
          {/* UniFi auto-sync */}
          {!STANDALONE && unConfig && (
          <div className="pt-3 border-t border-border space-y-2">
            <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">UniFi auto-sync</span>
            {!unConfig.credentials_configured ? (
              <p className="text-[10px] text-warning leading-tight">
                No controller credentials configured. Set <span className="font-mono">UNIFI_API_KEY</span>, or{' '}
                <span className="font-mono">UNIFI_USER</span> and{' '}
                <span className="font-mono">UNIFI_PASS</span>, in the server .env to enable auto-sync.
              </p>
            ) : (
              <>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-xs text-foreground">Auto-sync UniFi inventory</span>
                  <input
                    type="checkbox"
                    checked={unSyncEnabled}
                    onChange={(e) => setUnSyncEnabled(e.target.checked)}
                    className="cursor-pointer accent-[#0559c9]"
                    aria-label="Toggle UniFi auto-sync"
                  />
                </label>
                <div className={unSyncEnabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
                  <label className="text-xs text-muted-foreground">Sync interval (s)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={300}
                      max={86400}
                      value={unInterval}
                      onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) setUnInterval(v) }}
                      className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-[#0559c9]"
                      aria-label="UniFi sync interval"
                    />
                    <span className="text-xs text-muted-foreground">seconds</span>
                  </div>
                </div>
                {/* Which of the controller's three inventories to pull. Applies
                    to auto-sync and to Re-sync now, not to the import modal,
                    which asks each time. */}
                <div className="space-y-1.5 pt-1">
                  <span className="text-xs text-muted-foreground">Import from</span>
                  {UNIFI_SOURCES.map((src) => (
                    <label key={src.key} className="flex items-start justify-between gap-2 cursor-pointer">
                      <span className="min-w-0">
                        <span className="text-xs text-foreground">{src.label}</span>
                        <span className="block text-[10px] text-muted-foreground leading-tight">{src.hint}</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={unModes[src.key]}
                        onChange={(e) => setUnModes((m) => ({ ...m, [src.key]: e.target.checked }))}
                        className="mt-0.5 cursor-pointer accent-[#0559c9]"
                        aria-label={`Import ${src.label}`}
                      />
                    </label>
                  ))}
                  {!anyUnifiSource && (
                    <p className="text-[10px] text-warning leading-tight">
                      Select at least one source, or the sync has nothing to import.
                    </p>
                  )}
                </div>
                {unConfig.host ? (
                  <div className="flex items-center gap-2 pt-1">
                    <Button
                      variant="outline"
                      onClick={handleUnSyncNow}
                      disabled={unSyncing || !anyUnifiSource}
                      className="h-7 text-xs border-[#0559c9] text-[#0559c9] hover:bg-[#0559c9]/10"
                    >
                      {unSyncing ? 'Syncing…' : 'Re-sync now'}
                    </Button>
                    <span className="text-[10px] text-muted-foreground leading-tight">
                      Runs one import immediately using the server .env config.
                    </span>
                  </div>
                ) : (
                  <p className="text-[10px] text-warning leading-tight pt-1">
                    Set <span className="font-mono">UNIFI_HOST</span> in the server .env to enable manual re-sync.
                  </p>
                )}
              </>
            )}
          </div>
          )}
          {/* Omada auto-sync */}
          {!STANDALONE && omConfig && (
          <div className="pt-3 border-t border-border space-y-2">
            <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Omada auto-sync</span>
            {!(omConfig.credentials_configured && omConfig.url) ? (
              <p className="text-[10px] text-warning leading-tight">
                No Omada controller configured. Set <span className="font-mono">OMADA_URL</span>,{' '}
                <span className="font-mono">OMADA_CLIENT_ID</span> and{' '}
                <span className="font-mono">OMADA_CLIENT_SECRET</span> in the server .env to enable auto-sync.
              </p>
            ) : (
              <>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-xs text-foreground">Auto-sync Omada inventory</span>
                  <input
                    type="checkbox"
                    checked={omSyncEnabled}
                    onChange={(e) => setOmSyncEnabled(e.target.checked)}
                    className="cursor-pointer accent-[#21b6c4]"
                    aria-label="Toggle Omada auto-sync"
                  />
                </label>
                <div className={omSyncEnabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
                  <label className="text-xs text-muted-foreground">Sync interval (s)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={300}
                      max={86400}
                      value={omInterval}
                      onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) setOmInterval(v) }}
                      className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-[#21b6c4]"
                      aria-label="Omada sync interval"
                    />
                    <span className="text-xs text-muted-foreground">seconds</span>
                  </div>
                </div>
                {/* Applies to auto-sync and to Re-sync now, not to the import
                    modal, which asks each time. */}
                <div className="space-y-1.5 pt-1">
                  <span className="text-xs text-muted-foreground">Import from</span>
                  {OMADA_SOURCES.map((src) => (
                    <label key={src.key} className="flex items-start justify-between gap-2 cursor-pointer">
                      <span className="min-w-0">
                        <span className="text-xs text-foreground">{src.label}</span>
                        <span className="block text-[10px] text-muted-foreground leading-tight">{src.hint}</span>
                      </span>
                      <input
                        type="checkbox"
                        checked={omModes[src.key]}
                        onChange={(e) => setOmModes((m) => ({ ...m, [src.key]: e.target.checked }))}
                        className="mt-0.5 cursor-pointer accent-[#21b6c4]"
                        aria-label={`Import Omada ${src.label}`}
                      />
                    </label>
                  ))}
                  {!anyOmadaSource && (
                    <p className="text-[10px] text-warning leading-tight">
                      Select at least one source, or the sync has nothing to import.
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <Button
                    variant="outline"
                    onClick={handleOmSyncNow}
                    disabled={omSyncing || !anyOmadaSource}
                    className="h-7 text-xs border-[#21b6c4] text-[#21b6c4] hover:bg-[#21b6c4]/10"
                  >
                    {omSyncing ? 'Syncing…' : 'Re-sync now'}
                  </Button>
                  <span className="text-[10px] text-muted-foreground leading-tight">
                    Runs one import immediately using the server .env config.
                  </span>
                </div>
              </>
            )}
          </div>
          )}
          {/* Tailscale auto-sync */}
          {!STANDALONE && tsConfig && (
          <div className="pt-3 border-t border-border space-y-2">
            <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">Tailscale auto-sync</span>
            {!tsConfig.credentials_configured ? (
              <p className="text-[10px] text-warning leading-tight">
                No Tailscale credential configured. Set{' '}
                <span className="font-mono">TAILSCALE_OAUTH_CLIENT_ID</span> and{' '}
                <span className="font-mono">TAILSCALE_OAUTH_CLIENT_SECRET</span> (or{' '}
                <span className="font-mono">TAILSCALE_API_KEY</span>) in the server .env to enable auto-sync.
              </p>
            ) : (
              <>
                <label className="flex items-center justify-between gap-2 cursor-pointer">
                  <span className="text-xs text-foreground">Auto-sync tailnet devices</span>
                  <input
                    type="checkbox"
                    checked={tsSyncEnabled}
                    onChange={(e) => setTsSyncEnabled(e.target.checked)}
                    className="cursor-pointer accent-[#0d9488]"
                    aria-label="Toggle Tailscale auto-sync"
                  />
                </label>
                <div className={tsSyncEnabled ? 'space-y-1.5' : 'space-y-1.5 opacity-50 pointer-events-none'}>
                  <label className="text-xs text-muted-foreground">Sync interval (s)</label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min={300}
                      max={86400}
                      value={tsInterval}
                      onChange={(e) => { const v = Number(e.target.value); if (!isNaN(v)) setTsInterval(v) }}
                      className="w-24 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-[#0d9488]"
                      aria-label="Tailscale sync interval"
                    />
                    <span className="text-xs text-muted-foreground">seconds</span>
                  </div>
                </div>
                {/* The filters apply to auto-sync and to Re-sync now, not to the
                    import modal, which asks each time. */}
                <div className="space-y-1.5 pt-1">
                  <label className="text-xs text-muted-foreground" htmlFor="ts-sync-tags">Only these tags</label>
                  <input
                    id="ts-sync-tags"
                    value={tsTags}
                    onChange={(e) => setTsTags(e.target.value)}
                    placeholder="tag:server, tag:nas"
                    className="w-full px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none focus:border-[#0d9488]"
                    aria-label="Tailscale tag filter"
                  />
                  <span className="block text-[10px] text-muted-foreground leading-tight">Blank imports every device.</span>
                  <label className="flex items-center justify-between gap-2 cursor-pointer">
                    <span className="text-xs text-foreground">Include devices shared in from other tailnets</span>
                    <input
                      type="checkbox"
                      checked={tsIncludeShared}
                      onChange={(e) => setTsIncludeShared(e.target.checked)}
                      className="cursor-pointer accent-[#0d9488]"
                      aria-label="Include shared-in Tailscale devices"
                    />
                  </label>
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <Button
                    variant="outline"
                    onClick={handleTsSyncNow}
                    disabled={tsSyncing}
                    className="h-7 text-xs border-[#0d9488] text-[#0d9488] hover:bg-[#0d9488]/10"
                  >
                    {tsSyncing ? 'Syncing…' : 'Re-sync now'}
                  </Button>
                  <span className="text-[10px] text-muted-foreground leading-tight">
                    Runs one import immediately with the server .env credential and the saved filters.
                  </span>
                </div>
              </>
            )}
          </div>
          )}
          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            onClick={handleSave}
            disabled={saving || unifiBlocksSave || omadaBlocksSave}
            title={
              unifiBlocksSave ? 'Select at least one UniFi source to import.'
                : omadaBlocksSave ? 'Select at least one Omada source to import.'
                : undefined
            }
            style={{ background: '#00d4ff', color: '#0d1117' }}
          >
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
