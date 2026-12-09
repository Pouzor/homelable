/** Discovery-source bucketing for pending inventory devices.
 *
 * A device may be observed by more than one discovery path (e.g. an IP scan and
 * a Proxmox import); `discovery_sources` holds every one. These helpers map that
 * raw list to the UI's filter/badge buckets so a merged device shows under each
 * matching filter and renders one badge per source.
 */
import type { InventoryEntry } from '@/components/modals/InventoryDeviceModal'
import { IMPORTERS, importerOfSource, type ImporterKey } from '@/utils/importers'

export type SourceBucket = 'ip' | ImporterKey | 'rack' | 'canvas'

export const SOURCE_META: Record<SourceBucket, { color: string; label: string }> = {
  ip: { color: '#a855f7', label: 'IP' },
  ...Object.fromEntries(IMPORTERS.map((i) => [i.key, { color: i.accent, label: i.name.toUpperCase() }])),
  rack: { color: '#39d353', label: 'RACK' },
  // Documented straight on a canvas — no scan ever saw it.
  canvas: { color: '#8b949e', label: 'CANVAS' },
} as Record<SourceBucket, { color: string; label: string }>

// Stable badge order (IP first — it's the primary discovery path).
export const SOURCE_ORDER: readonly SourceBucket[] = ['ip', ...IMPORTERS.map((i) => i.key), 'rack', 'canvas']

/** Every source bucket that has observed this device. A device found by both an
 *  IP scan and a Proxmox import returns {ip, proxmox}. */
export function sourceBuckets(d: InventoryEntry): Set<SourceBucket> {
  const raw = d.discovery_sources && d.discovery_sources.length > 0
    ? d.discovery_sources
    : d.discovery_source ? [d.discovery_source] : []
  const buckets = new Set<SourceBucket>()
  for (const s of raw) {
    const importer = importerOfSource(s)
    if (importer) buckets.add(importer.key)
    // Created from a rack canvas (gear that never lands on a logical canvas),
    // or drawn on a canvas rather than discovered.
    else if (s === 'rack' || s === 'canvas') buckets.add(s)
    else buckets.add('ip') // arp / mdns / anything else → IP scan
  }
  if (buckets.size === 0) {
    // No source recorded — legacy heuristic (mesh rows carry a non-pve ieee).
    if (d.ieee_address && !d.ieee_address.startsWith('pve-')) buckets.add('zigbee')
    else buckets.add('ip')
  }
  return buckets
}

/**
 * Created from a rack canvas. Such an entry describes a mount (a chassis, a
 * patch panel, a shelf), so it is never placed on a logical canvas — the
 * approve paths refuse it on both sides of the wire.
 */
export function isRackDevice(d: InventoryEntry): boolean {
  return sourceBuckets(d).has('rack')
}

/** Ordered bucket list for badge rendering. */
export function orderedSources(d: InventoryEntry): SourceBucket[] {
  const buckets = sourceBuckets(d)
  return SOURCE_ORDER.filter((b) => buckets.has(b))
}
