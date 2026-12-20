/**
 * Every importer, once. The import picker, the inventory source filter and
 * badges, Scan History and Settings all read this list, so a new importer is
 * one entry here (plus its import modal and its Settings controls).
 *
 * The order is the picker's, and the order of every list derived from it.
 */
import { Network, RadioTower, Server, HardDrive, Wifi, Router, Waypoints, EthernetPort, BrickWallShield } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'

export type ImporterKey =
  | 'zigbee' | 'zwave' | 'proxmox' | 'unraid' | 'unifi' | 'omada' | 'opnsense' | 'pfsense' | 'tailscale' | 'snmp'

export interface Importer {
  /** Also its Scan History `kind`, its API prefix and its Settings key. */
  key: ImporterKey
  /** Short name: filters, badges, Scan History, Settings. */
  name: string
  /** Product name on the picker tile — what the user runs. */
  product: string
  icon: LucideIcon
  accent: string
  /** Text drawn on an `accent` fill (the import button): whichever reads on it. */
  onAccent: string
  /** Every `discovery_source` it writes; they share one inventory bucket. */
  sources: readonly string[]
  /** Tooltip of its inventory source filter. */
  filterTitle?: string
  tile: {
    /**
     * dashboard-icons slug; `icon` is the fallback when it fails to load.
     * Omitted for a protocol with no brand (SNMP): `icon` is drawn directly.
     */
    brandSlug?: string
    description: string
    /** Rough wall-clock for a typical homelab — sets the expectation, not a promise. */
    duration: string
    /** What makes the range a range, when the spread is wide enough to explain. */
    durationNote?: string
    /** What lands in the inventory / on the canvas. */
    imports: string[]
    dataTour?: string
  }
}

export const IMPORTERS: readonly Importer[] = [
  {
    key: 'zigbee',
    name: 'Zigbee',
    product: 'Zigbee2MQTT',
    icon: Network,
    accent: '#00d4ff',
    onAccent: '#0d1117',
    sources: ['zigbee'],
    tile: {
      brandSlug: 'zigbee2mqtt',
      description: 'Reads the coordinator over MQTT and brings the whole mesh in, routers and end devices alike.',
      duration: '30 s – a few min',
      durationNote: 'with the mesh size',
      imports: ['Devices', 'Mesh links'],
      dataTour: 'import-zigbee',
    },
  },
  {
    key: 'zwave',
    name: 'Z-Wave',
    product: 'Z-Wave JS',
    icon: RadioTower,
    accent: '#ff6e00',
    onAccent: '#0d1117',
    sources: ['zwave'],
    tile: {
      brandSlug: 'z-wave-js-ui',
      description: 'Pulls the Z-Wave JS UI node list with each node’s neighbours, so the mesh keeps its shape.',
      duration: '30 s – a few min',
      durationNote: 'with the mesh size',
      imports: ['Nodes', 'Neighbours'],
    },
  },
  {
    key: 'proxmox',
    name: 'Proxmox',
    product: 'Proxmox VE',
    icon: Server,
    accent: '#e57000',
    onAccent: '#0d1117',
    sources: ['proxmox'],
    tile: {
      brandSlug: 'proxmox',
      description: 'Queries the API for every node of the cluster and the guests running on them.',
      duration: '~10 s',
      imports: ['Hosts', 'VMs', 'LXC'],
    },
  },
  {
    key: 'unraid',
    name: 'Unraid',
    product: 'Unraid',
    icon: HardDrive,
    accent: '#e22828',
    onAccent: '#0d1117',
    sources: ['unraid'],
    filterTitle: 'Imported from an Unraid server - Docker containers',
    tile: {
      brandSlug: 'unraid',
      description: 'Reads the Unraid API for the server and every Docker container and VM it runs.',
      duration: '~5 s',
      imports: ['Server', 'Containers', 'VMs'],
    },
  },
  {
    key: 'unifi',
    name: 'UniFi',
    product: 'UniFi',
    icon: Wifi,
    accent: '#0559c9',
    onAccent: '#ffffff',
    // Gear and clients share one bucket: the type filter already separates
    // ap/switch/router from hosts.
    sources: ['unifi', 'unifi-client'],
    filterTitle: 'Imported from a UniFi controller — gear and clients',
    tile: {
      brandSlug: 'unifi',
      description: 'Talks to the controller for adopted gear, and optionally for the clients it sees.',
      duration: '~20 s',
      imports: ['Gateways', 'Switches', 'APs', 'Clients'],
    },
  },
  {
    key: 'omada',
    name: 'Omada',
    product: 'Omada',
    icon: Router,
    accent: '#21b6c4',
    onAccent: '#ffffff',
    sources: ['omada', 'omada-client'],
    filterTitle: 'Imported from an Omada controller — gear and clients',
    tile: {
      brandSlug: 'omada',
      description: 'Reads the Omada controller’s Open API, local or cloud, for adopted gear and online clients.',
      duration: '~10 s',
      imports: ['Gateways', 'Switches', 'APs', 'Clients'],
    },
  },
  {
    key: 'opnsense',
    name: 'OPNsense',
    product: 'OPNsense',
    icon: BrickWallShield,
    accent: '#d94f00',
    onAccent: '#ffffff',
    // The firewall and what it sees share one bucket.
    sources: ['opnsense', 'opnsense-client'],
    filterTitle: 'Imported from an OPNsense firewall — the firewall and its DHCP / ARP clients',
    tile: {
      brandSlug: 'opnsense',
      description: 'Reads the OPNsense API for the firewall, its DHCP leases and its ARP table.',
      duration: '~3 s',
      imports: ['Firewall', 'Interfaces', 'DHCP clients', 'ARP hosts'],
    },
  },
  {
    key: 'pfsense',
    name: 'pfSense',
    product: 'pfSense',
    icon: BrickWallShield,
    accent: '#2f6fd1',
    onAccent: '#ffffff',
    // The firewall and what it sees share one bucket.
    sources: ['pfsense', 'pfsense-client'],
    filterTitle: 'Imported from a pfSense firewall — the firewall and its DHCP / ARP clients',
    tile: {
      brandSlug: 'pfsense',
      description: 'Reads the pfSense REST API for the firewall, its DHCP leases and its ARP table.',
      duration: '~3 s',
      imports: ['Firewall', 'Interfaces', 'DHCP clients', 'ARP hosts'],
    },
  },
  {
    key: 'tailscale',
    name: 'Tailscale',
    product: 'Tailscale',
    icon: Waypoints,
    accent: '#0d9488',
    onAccent: '#ffffff',
    sources: ['tailscale'],
    filterTitle: 'Imported from a Tailscale tailnet',
    tile: {
      // The light logo: the tile sits on the dark default surface.
      brandSlug: 'tailscale-light',
      description: 'Reads the Tailscale API for every device on the tailnet, with its tailnet address and routes.',
      duration: '~2 s',
      imports: ['Devices', 'Tailnet IPs', 'Routes'],
    },
  },
  {
    key: 'snmp',
    name: 'SNMP',
    product: 'SNMP / LLDP',
    icon: EthernetPort,
    accent: '#a855f7',
    onAccent: '#ffffff',
    // LLDP gear and the hosts placed from the MAC tables share one bucket.
    sources: ['snmp', 'snmp-endpoint'],
    filterTitle: 'Found through SNMP — switches, LLDP neighbours and hosts on their ports',
    tile: {
      description: 'Walks your switches over SNMP — LLDP neighbours and MAC tables: who is plugged into which port.',
      duration: '~2 – 15 s',
      durationNote: 'with the number of switches',
      imports: ['Switches', 'Neighbours', 'Hosts', 'Port links'],
    },
  },
]

export const IMPORTER: Readonly<Record<ImporterKey, Importer>> = Object.fromEntries(
  IMPORTERS.map((i) => [i.key, i]),
) as Record<ImporterKey, Importer>

const BY_SOURCE = new Map(IMPORTERS.flatMap((i) => i.sources.map((s) => [s, i] as const)))

/** The importer that writes this `discovery_source`, if any. */
export function importerOfSource(source: string): Importer | undefined {
  return BY_SOURCE.get(source)
}

/** The importer a Scan History run belongs to; undefined for an IP scan. */
export function importerOfRun(kind: string | undefined): Importer | undefined {
  return IMPORTERS.find((i) => i.key === kind)
}
