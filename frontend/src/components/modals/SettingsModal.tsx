import { useState, useEffect } from 'react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { settingsApi } from '@/api/client'
import { useCanvasStore } from '@/stores/canvasStore'
import { useWalkthroughStore } from '@/stores/walkthroughStore'
import { toast } from 'sonner'
import { DEMO } from '@/demo/mode'
import { DemoInlineNote } from '@/demo/DemoInlineNote'
import { GitSyncSettings } from './GitSyncSettings'
import { AutoSyncSection, SyncOption } from './settings/AutoSyncSection'
import { useAutoSync } from './settings/useAutoSync'
import {
  PROXMOX_SYNC, UNRAID_SYNC, ZIGBEE_SYNC, ZWAVE_SYNC, UNIFI_SYNC, OMADA_SYNC, OPNSENSE_SYNC, PFSENSE_SYNC, TAILSCALE_SYNC, SNMP_SYNC,
  UNIFI_SOURCES, OMADA_SOURCES, OPNSENSE_SOURCES, PFSENSE_SOURCES,
} from './settings/autoSyncSpecs'
import { IMPORTER } from '@/utils/importers'
import { MAX_MACS_LIMIT } from '@/utils/snmpForm'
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

const COLUMN = 'space-y-4 min-w-0 [&>*:first-child]:border-t-0 [&>*:first-child]:pt-0'

interface SettingsModalProps {
  open: boolean
  onClose: () => void
}

/** Which of a controller's inventories to pull; at least one, or nothing syncs. */
function SourcePicker<K extends string>({
  sources, modes, onChange, ariaPrefix, accent,
}: {
  sources: { key: K; label: string; hint: string }[]
  modes: Record<K, boolean>
  onChange: (key: K, value: boolean) => void
  ariaPrefix: string
  accent: string
}) {
  return (
    <div className="space-y-1.5 pt-1">
      <span className="text-xs text-muted-foreground">Import from</span>
      {sources.map((src) => (
        <SyncOption
          key={src.key}
          label={src.label}
          hint={src.hint}
          checked={modes[src.key]}
          onChange={(v) => onChange(src.key, v)}
          ariaLabel={`${ariaPrefix} ${src.label}`}
          accent={accent}
        />
      ))}
      {!sources.some((s) => modes[s.key]) && (
        <p className="text-[10px] text-warning leading-tight">
          Select at least one source, or the sync has nothing to import.
        </p>
      )}
    </div>
  )
}

export function SettingsModal({ open, onClose }: SettingsModalProps) {
  const [interval, setIntervalValue] = useState(60)
  const [serviceCheckEnabled, setServiceCheckEnabled] = useState(false)
  const [serviceInterval, setServiceInterval] = useState(300)
  // STATUS_CHECKER_ENABLED=false on the server: no check job runs, so the
  // controls below would change nothing until it is switched back on.
  const [checkerEnabled, setCheckerEnabled] = useState(true)
  const [saving, setSaving] = useState(false)
  const pm = useAutoSync(open, PROXMOX_SYNC)
  const ur = useAutoSync(open, UNRAID_SYNC)
  const zb = useAutoSync(open, ZIGBEE_SYNC)
  const zw = useAutoSync(open, ZWAVE_SYNC)
  const un = useAutoSync(open, UNIFI_SYNC)
  const om = useAutoSync(open, OMADA_SYNC)
  const op = useAutoSync(open, OPNSENSE_SYNC)
  const pf = useAutoSync(open, PFSENSE_SYNC)
  const ts = useAutoSync(open, TAILSCALE_SYNC)
  const sn = useAutoSync(open, SNMP_SYNC)
  const [alignment, setAlignment] = useState<AlignmentSettings>(readAlignmentSettings)
  const [autosave, setAutosave] = useState<AutosaveSettings>(readAutosaveSettings)
  const [hoverHighlight, setHoverHighlight] = useState<HoverHighlightSettings>(readHoverHighlightSettings)
  const anyUnifiSource = Object.values(un.extra.modes).some(Boolean)
  // Saving with every source unticked 422s on the backend, aborting the save
  // after the other configs already persisted — refuse it up front instead.
  const unifiBlocksSave = !STANDALONE && un.config !== null && !anyUnifiSource
  const anyOmadaSource = Object.values(om.extra.modes).some(Boolean)
  const omadaBlocksSave = !STANDALONE && om.config !== null && !anyOmadaSource
  const anyOpnsenseSource = Object.values(op.extra.modes).some(Boolean)
  const opnsenseBlocksSave = !STANDALONE && op.config !== null && !anyOpnsenseSource
  const anyPfsenseSource = Object.values(pf.extra.modes).some(Boolean)
  const pfsenseBlocksSave = !STANDALONE && pf.config !== null && !anyPfsenseSource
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
      // In turn: one failing stops the rest, and the toast reports it.
      for (const sync of [pm, ur, zb, zw, un, om, op, pf, ts, sn]) await sync.save()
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
      <DialogContent className="bg-popover border-border max-w-[calc(100%-2rem)] sm:max-w-3xl lg:max-w-6xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-foreground">Settings</DialogTitle>
        </DialogHeader>

        {/* Three columns by kind: this app, backup + home automation, servers and
            networks. A column's first section drops the divider it would draw on top. */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-x-8 gap-y-5 py-1">
          {/* App: status checks and canvas */}
          <div className={COLUMN} data-settings-column="app">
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

          {/* Backup, then home automation: Zigbee, Z-Wave */}
          <div className={COLUMN} data-settings-column="home">
          {/* Git sync — reads GIT_SYNC_* and runs a push; nothing to save. */}
          {!STANDALONE && <GitSyncSettings />}
          {DEMO && <div><DemoInlineNote features={['status-checks', 'auto-sync', 'git-sync']} /></div>}

          {/* Importer auto-sync. Each renders once its config has loaded. */}
          <AutoSyncSection
            importer="zigbee"
            sync={zb}
            ready={zb.config?.host_configured ?? false}
            missing={<>No MQTT host configured. Set <span className="font-mono">ZIGBEE_MQTT_HOST</span> in the server .env to enable auto-sync.</>}
            description="Re-imports the Zigbee mesh into the pending inventory. Min 300s (5 min)."
          >
            <SyncOption
              label="Import mesh links"
              hint="Neighbour links too, not only the parent tree — many more edges."
              checked={zb.extra.include_mesh_links}
              onChange={(v) => zb.setExtra((e) => ({ ...e, include_mesh_links: v }))}
              ariaLabel="Import Zigbee mesh links"
              accent={IMPORTER.zigbee.accent}
            />
          </AutoSyncSection>

          <AutoSyncSection
            importer="zwave"
            sync={zw}
            ready={zw.config?.host_configured ?? false}
            missing={<>No MQTT host configured. Set <span className="font-mono">ZWAVE_MQTT_HOST</span> in the server .env to enable auto-sync.</>}
            description="Re-imports the Z-Wave network into the pending inventory. Min 300s (5 min)."
          />
          </div>

          {/* Servers and networks */}
          <div className={COLUMN} data-settings-column="servers">

          <AutoSyncSection
            importer="proxmox"
            sync={pm}
            ready={pm.config?.token_configured ?? false}
            missing={<>
              No API token configured. Set <span className="font-mono">PROXMOX_TOKEN_ID</span> and{' '}
              <span className="font-mono">PROXMOX_TOKEN_SECRET</span> (or{' '}
              <span className="font-mono">PROXMOX_ENDPOINTS</span>) in the server .env to enable auto-sync.
            </>}
            description="Re-imports hosts/VMs/LXC into the pending inventory. Min 300s (5 min)."
            syncNote="Runs one import per server immediately using the server .env config."
            syncBlocked={pm.config && !pm.config.host && (pm.config.endpoints ?? []).length === 0 ? (
              <p className="text-[10px] text-warning leading-tight pt-1">
                Set <span className="font-mono">PROXMOX_HOST</span> in the server .env to enable manual re-sync.
              </p>
            ) : undefined}
          >
            <SyncOption
              label="Import bridges, VLANs and storage"
              hint="Each host's bridges as switches, guests wired to them with their VLAN tag, storage as properties."
              checked={pm.extra.include_network}
              onChange={(v) => pm.setExtra((e) => ({ ...e, include_network: v }))}
              ariaLabel="Import Proxmox bridges, VLANs and storage"
              accent={IMPORTER.proxmox.accent}
            />
            {(pm.config?.endpoints ?? []).length > 0 && (
              <div className="space-y-1">
                <span className="text-xs text-muted-foreground">Servers synced</span>
                <ul className="space-y-0.5" aria-label="Proxmox servers synced">
                  {(pm.config?.endpoints ?? []).map((ep) => (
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
          </AutoSyncSection>

          <AutoSyncSection
            importer="unraid"
            sync={ur}
            ready={Boolean(ur.config?.api_key_configured && ur.config.host)}
            missing={<>
              No Unraid server configured. Set <span className="font-mono">UNRAID_HOST</span> and{' '}
              <span className="font-mono">UNRAID_API_KEY</span> in the server .env to enable auto-sync.
            </>}
            toggleLabel="Auto-sync Unraid containers and VMs"
            description="Re-imports the server, its containers and VMs into the pending inventory. Min 300s (5 min)."
          >
            <SyncOption
              label="Include stopped containers and VMs"
              checked={ur.extra.include_offline}
              onChange={(v) => ur.setExtra((e) => ({ ...e, include_offline: v }))}
              ariaLabel="Include stopped Unraid containers and VMs"
              accent={IMPORTER.unraid.accent}
            />
          </AutoSyncSection>

          <AutoSyncSection
            importer="unifi"
            sync={un}
            ready={un.config?.credentials_configured ?? false}
            missing={<>
              No controller credentials configured. Set <span className="font-mono">UNIFI_API_KEY</span>, or{' '}
              <span className="font-mono">UNIFI_USER</span> and{' '}
              <span className="font-mono">UNIFI_PASS</span>, in the server .env to enable auto-sync.
            </>}
            syncDisabled={!anyUnifiSource}
            syncBlocked={un.config && !un.config.host ? (
              <p className="text-[10px] text-warning leading-tight pt-1">
                Set <span className="font-mono">UNIFI_HOST</span> in the server .env to enable manual re-sync.
              </p>
            ) : undefined}
          >
            <SourcePicker
              sources={UNIFI_SOURCES}
              modes={un.extra.modes}
              onChange={(key, v) => un.setExtra((e) => ({ modes: { ...e.modes, [key]: v } }))}
              ariaPrefix="Import"
              accent={IMPORTER.unifi.accent}
            />
          </AutoSyncSection>

          <AutoSyncSection
            importer="omada"
            sync={om}
            ready={Boolean(om.config?.credentials_configured && om.config.url)}
            missing={<>
              No Omada controller configured. Set <span className="font-mono">OMADA_URL</span>,{' '}
              <span className="font-mono">OMADA_CLIENT_ID</span> and{' '}
              <span className="font-mono">OMADA_CLIENT_SECRET</span> in the server .env to enable auto-sync.
            </>}
            syncDisabled={!anyOmadaSource}
          >
            <SourcePicker
              sources={OMADA_SOURCES}
              modes={om.extra.modes}
              onChange={(key, v) => om.setExtra((e) => ({ modes: { ...e.modes, [key]: v } }))}
              ariaPrefix="Import Omada"
              accent={IMPORTER.omada.accent}
            />
          </AutoSyncSection>

          <AutoSyncSection
            importer="opnsense"
            sync={op}
            ready={Boolean(op.config?.credentials_configured && op.config.url)}
            missing={<>
              No OPNsense firewall configured. Set <span className="font-mono">OPNSENSE_URL</span>,{' '}
              <span className="font-mono">OPNSENSE_API_KEY</span> and{' '}
              <span className="font-mono">OPNSENSE_API_SECRET</span> in the server .env to enable auto-sync.
            </>}
            syncDisabled={!anyOpnsenseSource}
          >
            <SourcePicker
              sources={OPNSENSE_SOURCES}
              modes={op.extra.modes}
              onChange={(key, v) => op.setExtra((e) => ({ modes: { ...e.modes, [key]: v } }))}
              ariaPrefix="Import OPNsense"
              accent={IMPORTER.opnsense.accent}
            />
          </AutoSyncSection>

          <AutoSyncSection
            importer="pfsense"
            sync={pf}
            ready={Boolean(pf.config?.credentials_configured && pf.config.url)}
            missing={<>
              No pfSense firewall configured. Set <span className="font-mono">PFSENSE_URL</span> and{' '}
              <span className="font-mono">PFSENSE_API_KEY</span> in the server .env to enable auto-sync.
            </>}
            syncDisabled={!anyPfsenseSource}
          >
            <SourcePicker
              sources={PFSENSE_SOURCES}
              modes={pf.extra.modes}
              onChange={(key, v) => pf.setExtra((e) => ({ modes: { ...e.modes, [key]: v } }))}
              ariaPrefix="Import pfSense"
              accent={IMPORTER.pfsense.accent}
            />
          </AutoSyncSection>

          <AutoSyncSection
            importer="snmp"
            sync={sn}
            ready={Boolean(sn.config?.credentials_configured && sn.config.hosts.length)}
            missing={<>
              No SNMP switches configured. Set <span className="font-mono">SNMP_HOSTS</span> and{' '}
              <span className="font-mono">SNMP_COMMUNITY</span> (or{' '}
              <span className="font-mono">SNMP_V3_USER</span> and its keys) in the server .env to enable auto-sync.
            </>}
            toggleLabel="Auto-sync switches and LLDP links"
            description="Re-walks SNMP_HOSTS and refreshes the inventory and its links. Never edits a canvas. Min 300s (5 min)."
          >
            <SyncOption
              label="Place hosts from the MAC tables"
              hint="Hosts that send no LLDP, linked to the switch port they sit on."
              checked={sn.extra.modes.endpoint_links}
              onChange={(v) => sn.setExtra((e) => ({ modes: { ...e.modes, endpoint_links: v } }))}
              ariaLabel="Place SNMP hosts from the MAC tables"
              accent={IMPORTER.snmp.accent}
            />
            <div className={sn.extra.modes.endpoint_links ? 'space-y-2 pl-3' : 'space-y-2 pl-3 opacity-50 pointer-events-none'}>
              <SyncOption
                label="Add hosts the inventory does not know"
                hint="Off: only link devices already found by a scan or another import."
                checked={sn.extra.modes.unknown_endpoints}
                onChange={(v) => sn.setExtra((e) => ({ modes: { ...e.modes, unknown_endpoints: v } }))}
                ariaLabel="Add unknown SNMP MAC-table hosts"
                accent={IMPORTER.snmp.accent}
              />
              <label className="flex items-center justify-between gap-2">
                <span className="text-xs text-foreground">Max MACs on an edge port</span>
                <input
                  type="number"
                  min={1}
                  max={MAX_MACS_LIMIT}
                  value={sn.extra.modes.edge_port_max_macs}
                  onChange={(ev) => {
                    const v = Number(ev.target.value)
                    if (!isNaN(v)) sn.setExtra((e) => ({ modes: { ...e.modes, edge_port_max_macs: v } }))
                  }}
                  className="w-16 px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none"
                  aria-label="SNMP max MACs on an edge port"
                />
              </label>
            </div>
          </AutoSyncSection>

          <AutoSyncSection
            importer="tailscale"
            sync={ts}
            ready={ts.config?.credentials_configured ?? false}
            missing={<>
              No Tailscale credential configured. Set{' '}
              <span className="font-mono">TAILSCALE_OAUTH_CLIENT_ID</span> and{' '}
              <span className="font-mono">TAILSCALE_OAUTH_CLIENT_SECRET</span> (or{' '}
              <span className="font-mono">TAILSCALE_API_KEY</span>) in the server .env to enable auto-sync.
            </>}
            toggleLabel="Auto-sync tailnet devices"
            syncNote="Runs one import immediately with the server .env credential and the saved filters."
          >
            {/* The filters apply to auto-sync and to Re-sync now, not to the
                import modal, which asks each time. */}
            <div className="space-y-1.5 pt-1">
              <label className="text-xs text-muted-foreground" htmlFor="ts-sync-tags">Only these tags</label>
              <input
                id="ts-sync-tags"
                value={ts.extra.tags}
                onChange={(ev) => { const tags = ev.target.value; ts.setExtra((e) => ({ ...e, tags })) }}
                placeholder="tag:server, tag:nas — blank imports every device"
                className="w-full px-2 py-1 rounded-md text-xs font-mono bg-background border border-border text-foreground focus:outline-none"
                aria-label="Tailscale tag filter"
              />
              <SyncOption
                label="Include devices shared in from other tailnets"
                checked={ts.extra.include_shared}
                onChange={(v) => ts.setExtra((e) => ({ ...e, include_shared: v }))}
                ariaLabel="Include shared-in Tailscale devices"
                accent={IMPORTER.tailscale.accent}
              />
            </div>
          </AutoSyncSection>

          </div>
        </div>

        <DialogFooter className="gap-2">
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            onClick={handleSave}
            disabled={saving || unifiBlocksSave || omadaBlocksSave || opnsenseBlocksSave || pfsenseBlocksSave}
            title={
              unifiBlocksSave ? 'Select at least one UniFi source to import.'
                : omadaBlocksSave ? 'Select at least one Omada source to import.'
                : opnsenseBlocksSave ? 'Select at least one OPNsense source to import.'
                : pfsenseBlocksSave ? 'Select at least one pfSense source to import.'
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
