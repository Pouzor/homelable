import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { apiErrorDetail } from '@/utils/apiError'
import { IMPORTER, type ImporterKey } from '@/utils/importers'

const STANDALONE = import.meta.env.VITE_STANDALONE === 'true'

// Every importer's `*SyncConfig.sync_interval` on the backend accepts this range.
export const MIN_SYNC_INTERVAL = 300
export const MAX_SYNC_INTERVAL = 86400

/** The input's min/max never stop a typed value, and a value out of range
 *  422s — which would abort the save after the configs before it persisted. */
export function clampSyncInterval(seconds: number): number {
  return Math.min(MAX_SYNC_INTERVAL, Math.max(MIN_SYNC_INTERVAL, Math.round(seconds)))
}

interface SyncConfig {
  sync_enabled: boolean
  sync_interval: number
}

/**
 * How Settings drives one importer's auto-sync. Define it once, at module
 * level: the hook reloads when its identity changes.
 *
 * `E` is what the importer persists beyond the activation and the interval
 * (UniFi's modes, Tailscale's filters…), as the form holds it.
 */
export interface AutoSyncSpec<C extends SyncConfig, R, E extends object> {
  key: ImporterKey
  // Method syntax on purpose: each API's saveConfig takes its own payload type.
  api: {
    getConfig(): Promise<{ data: C }>
    saveConfig(data: SyncConfig): Promise<unknown>
    syncNow(): Promise<{ data: R }>
  }
  initial: E
  /** The form's extras, from the loaded config. */
  extra: (config: C) => E
  /** The extras as the API takes them. Default: as they are. */
  payload?: (extra: E) => Record<string, unknown>
  /** The toast after a successful Re-sync now. */
  synced: (result: R) => string
}

/** What the shared Settings section drives, whatever the importer. */
export interface AutoSyncControls {
  /** The loaded config; null until loaded, and when the importer is unavailable. */
  config: unknown
  enabled: boolean
  setEnabled: (v: boolean) => void
  interval: number
  setInterval: (v: number) => void
  syncing: boolean
  syncNow: () => Promise<void>
}

export interface AutoSync<C extends SyncConfig, E extends object> extends AutoSyncControls {
  config: C | null
  extra: E
  setExtra: (update: (e: E) => E) => void
  /** Persist the activation, the (clamped) interval and the extras. No-op until loaded. */
  save: () => Promise<void>
}

export function useAutoSync<C extends SyncConfig, R, E extends object>(
  open: boolean,
  spec: AutoSyncSpec<C, R, E>,
): AutoSync<C, E> {
  const [config, setConfig] = useState<C | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [interval, setInterval] = useState(3600)
  const [extra, setExtraState] = useState<E>(spec.initial)
  const [syncing, setSyncing] = useState(false)

  useEffect(() => {
    if (!open || STANDALONE) return
    spec.api.getConfig()
      .then((res) => {
        setConfig(res.data)
        setEnabled(res.data.sync_enabled)
        setInterval(res.data.sync_interval)
        setExtraState(spec.extra(res.data))
      })
      .catch(() => {/* importer not configured: its section stays hidden */})
  }, [open, spec])

  const syncNow = async () => {
    setSyncing(true)
    try {
      const res = await spec.api.syncNow()
      toast.success(spec.synced(res.data))
    } catch (e) {
      toast.error(`Failed to run ${IMPORTER[spec.key].name} sync — ${apiErrorDetail(e, 'unknown error')}`)
    } finally {
      setSyncing(false)
    }
  }

  const save = async () => {
    if (!config) return
    const clamped = clampSyncInterval(interval)
    if (clamped !== interval) setInterval(clamped)
    await spec.api.saveConfig({
      sync_enabled: enabled,
      sync_interval: clamped,
      ...(spec.payload ? spec.payload(extra) : extra),
    })
  }

  return {
    config, enabled, setEnabled, interval, setInterval,
    extra, setExtra: setExtraState, syncing, syncNow, save,
  }
}
