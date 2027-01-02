/** What each importer's auto-sync persists from Settings, and how a manual
 *  Re-sync now reports. Connection config is env-only everywhere. */
import {
  proxmoxApi,
  unraidApi,
  zigbeeApi,
  zwaveApi,
  unifiApi,
  omadaApi,
  opnsenseApi,
  pfsenseApi,
  tailscaleApi,
  snmpApi,
  type SnmpImportModes,
  type UnifiImportModes,
  type OmadaImportModes,
  type OpnsenseImportModes,
  type PfsenseImportModes,
} from '@/api/client'
import { clampMaxMacs, syncSummary } from '@/utils/snmpForm'
import type { AutoSyncSpec } from './useAutoSync'

function defineAutoSync<C extends { sync_enabled: boolean; sync_interval: number }, R, E extends object>(
  spec: AutoSyncSpec<C, R, E>,
): AutoSyncSpec<C, R, E> {
  return spec
}

// The background importers report in Scan History; the controllers answer at once.
export const PROXMOX_SYNC = defineAutoSync({
  key: 'proxmox', api: proxmoxApi,
  initial: { include_network: false },
  extra: (c) => ({ include_network: c.include_network }),
  synced: () => 'Proxmox sync started',
})

export const UNRAID_SYNC = defineAutoSync({
  key: 'unraid', api: unraidApi,
  initial: { include_offline: true },
  extra: (c) => ({ include_offline: c.include_offline }),
  synced: () => 'Unraid sync started',
})

export const ZIGBEE_SYNC = defineAutoSync({
  key: 'zigbee', api: zigbeeApi,
  initial: { include_mesh_links: false },
  extra: (c) => ({ include_mesh_links: c.include_mesh_links }),
  synced: () => 'Zigbee sync started',
})

export const ZWAVE_SYNC = defineAutoSync({
  key: 'zwave', api: zwaveApi, initial: {}, extra: () => ({}),
  synced: () => 'Z-Wave sync started',
})

export const UNIFI_SYNC = defineAutoSync({
  key: 'unifi', api: unifiApi,
  initial: { modes: { infrastructure: true, known_clients: false, active_clients: false } as UnifiImportModes },
  extra: (c) => ({ modes: c.modes }),
  synced: (r) => `UniFi sync done — ${r.infra_count} device(s), ${r.client_count} client(s)`,
})

export const OMADA_SYNC = defineAutoSync({
  key: 'omada', api: omadaApi,
  initial: { modes: { infrastructure: true, clients: false } as OmadaImportModes },
  extra: (c) => ({ modes: c.modes }),
  synced: (r) => `Omada sync done — ${r.infra_count} device(s), ${r.client_count} client(s)`,
})

export const OPNSENSE_SYNC = defineAutoSync({
  key: 'opnsense', api: opnsenseApi,
  initial: { modes: { infrastructure: true, dhcp_clients: true, arp_clients: false } as OpnsenseImportModes },
  extra: (c) => ({ modes: c.modes }),
  synced: (r) => `OPNsense sync done — ${r.infra_count} firewall, ${r.client_count} client(s)`,
})

export const PFSENSE_SYNC = defineAutoSync({
  key: 'pfsense', api: pfsenseApi,
  initial: { modes: { infrastructure: true, dhcp_clients: true, arp_clients: false } as PfsenseImportModes },
  extra: (c) => ({ modes: c.modes }),
  synced: (r) => `pfSense sync done — ${r.infra_count} firewall, ${r.client_count} client(s)`,
})

export const TAILSCALE_SYNC = defineAutoSync({
  key: 'tailscale', api: tailscaleApi,
  // Tags are comma-separated in the input, a list on the wire.
  initial: { include_shared: false, tags: '' },
  extra: (c) => ({ include_shared: c.include_shared, tags: c.tags.join(', ') }),
  payload: (e) => ({ include_shared: e.include_shared, tags: e.tags.split(',').map((t) => t.trim()).filter(Boolean) }),
  synced: (r) => `Tailscale sync done — ${r.device_count} device(s), ${r.online_count} online`,
})

export const SNMP_SYNC = defineAutoSync({
  key: 'snmp', api: snmpApi,
  initial: { modes: { endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 1 } as SnmpImportModes },
  extra: (c) => ({ modes: c.modes }),
  // The limit input holds what is typed; the server 422s outside 1–64.
  payload: (e) => ({
    modes: {
      ...e.modes,
      unknown_endpoints: e.modes.endpoint_links && e.modes.unknown_endpoints,
      edge_port_max_macs: clampMaxMacs(e.modes.edge_port_max_macs),
    },
  }),
  synced: syncSummary,
})

/** The controller's inventories, described where the user ticks them. */
export const UNIFI_SOURCES: { key: keyof UnifiImportModes; label: string; hint: string }[] = [
  { key: 'infrastructure', label: 'Infrastructure', hint: 'stat/device — adopted APs, switches, gateways.' },
  { key: 'known_clients', label: 'Known clients', hint: 'list/user — every client ever recorded. No IP, and long on a busy site.' },
  { key: 'active_clients', label: 'Active clients', hint: 'stat/sta — connected right now, with IP and switch port.' },
]

export const OMADA_SOURCES: { key: keyof OmadaImportModes; label: string; hint: string }[] = [
  { key: 'infrastructure', label: 'Infrastructure', hint: 'Adopted gateways, switches and APs.' },
  { key: 'clients', label: 'Clients', hint: 'Connected right now, with IP and switch port or AP.' },
]

export const PFSENSE_SOURCES: { key: keyof PfsenseImportModes; label: string; hint: string }[] = [
  { key: 'infrastructure', label: 'Firewall', hint: 'The firewall itself, with its interfaces.' },
  { key: 'dhcp_clients', label: 'DHCP clients', hint: 'Every device holding a lease, with its name.' },
  { key: 'arp_clients', label: 'ARP-only hosts', hint: 'Fixed-address hosts the firewall talked to recently. No name.' },
]

export const OPNSENSE_SOURCES: { key: keyof OpnsenseImportModes; label: string; hint: string }[] = [
  { key: 'infrastructure', label: 'Firewall', hint: 'The firewall itself, with its interfaces.' },
  { key: 'dhcp_clients', label: 'DHCP clients', hint: 'Every device holding a lease, with its name.' },
  { key: 'arp_clients', label: 'ARP-only hosts', hint: 'Fixed-address hosts the firewall talked to recently. No name.' },
]
