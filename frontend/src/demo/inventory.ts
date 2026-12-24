/**
 * The fictional homelab of the live demo. One inventory, drawn on the three demo
 * canvases (`seed.ts`): a device keeps its id, address and services on each.
 */
import type { CheckMethod, InventoryEntry, NodeProperty, NodeStatus, NodeType, ServiceInfo } from '@/types'

export interface DemoDevice {
  key: string
  label: string
  type: NodeType
  ip?: string
  os?: string
  vendor?: string
  /** How it was found; `arp`, the IP scan, when left out. */
  source?: string
  status: NodeStatus
  check?: CheckMethod
  services?: ServiceInfo[]
  properties?: NodeProperty[]
  notes?: string
  /** Inventory lifecycle; `approved`, so already in use, when left out. */
  lifecycle?: 'pending' | 'hidden'
  /** Days since it was found. */
  age?: number
  /** Nobody named it yet: the scan knows its hostname, or nothing at all. */
  unnamed?: 'hostname' | 'nothing'
}

const web = (port: number, service_name: string, category: string): ServiceInfo => ({ port, protocol: 'tcp', service_name, category })
const fact = (key: string, value: string): NodeProperty => ({ key, value, icon: null, visible: true })

// Marked pure so that builds without the demo drop it.
export const DEMO_DEVICES: readonly DemoDevice[] = /* @__PURE__ */ (() => [
  // Network
  { key: 'isp', label: 'Fiber ONT', type: 'isp', ip: '192.168.1.254', status: 'online', check: 'ping' },
  { key: 'fw', label: 'opnsense', type: 'firewall', ip: '192.168.1.1', os: 'OPNsense 26.7', vendor: 'Protectli', source: 'opnsense', status: 'online', check: 'https', services: [web(443, 'OPNsense', 'network')], notes: 'Routes the LAN and the IoT VLAN. WireGuard is on for remote access.' },
  { key: 'sw-core', label: 'sw-core-24', type: 'switch', ip: '192.168.1.2', vendor: 'Ubiquiti', source: 'unifi', status: 'online', check: 'ping', properties: [fact('Uplink', '10G SFP+')] },
  { key: 'sw-lab', label: 'sw-lab-8', type: 'switch', ip: '192.168.1.3', vendor: 'Ubiquiti', source: 'unifi', status: 'online', check: 'ping' },
  { key: 'ap-living', label: 'ap-living', type: 'ap', ip: '192.168.1.5', vendor: 'Ubiquiti', source: 'unifi', status: 'online', check: 'ping' },
  { key: 'ap-office', label: 'ap-office', type: 'ap', ip: '192.168.1.6', vendor: 'Ubiquiti', source: 'unifi', status: 'online', check: 'ping' },
  // Compute and storage
  { key: 'pve1', label: 'pve-01', type: 'proxmox', ip: '192.168.1.10', os: 'Proxmox VE 9', vendor: 'Dell', source: 'proxmox', status: 'online', check: 'https', services: [web(8006, 'Proxmox VE', 'hypervisor')], properties: [fact('CPU', '16 cores'), fact('RAM', '64 GB')] },
  { key: 'pve2', label: 'pve-02', type: 'proxmox', ip: '192.168.1.11', os: 'Proxmox VE 9', vendor: 'Dell', source: 'proxmox', status: 'online', check: 'https', services: [web(8006, 'Proxmox VE', 'hypervisor')], properties: [fact('CPU', '8 cores'), fact('RAM', '32 GB')] },
  { key: 'nas', label: 'nas-truenas', type: 'nas', ip: '192.168.1.20', os: 'TrueNAS SCALE', vendor: 'Supermicro', status: 'online', check: 'https', services: [web(443, 'TrueNAS', 'nas'), web(445, 'SMB', 'nas')], properties: [fact('Pool', '4 x 12 TB RAIDZ1')] },
  { key: 'docker', label: 'docker-01', type: 'docker_host', ip: '192.168.1.21', os: 'Debian 13', status: 'online', check: 'ssh', services: [web(9443, 'Portainer', 'containers')] },
  { key: 'ai', label: 'ai-box', type: 'ai_server', ip: '192.168.1.40', os: 'Ubuntu 26.04', status: 'online', check: 'http', services: [web(11434, 'Ollama', 'ai')] },
  { key: 'dns', label: 'pi-dns', type: 'server', ip: '192.168.1.31', os: 'Raspberry Pi OS', vendor: 'Raspberry Pi', status: 'online', check: 'http', services: [web(80, 'Pi-hole', 'network')] },
  { key: 'backup', label: 'pi-backup', type: 'server', ip: '192.168.1.32', os: 'Raspberry Pi OS', vendor: 'Raspberry Pi', status: 'offline', check: 'ping', notes: 'Powered on at night only, for the off-site backup.' },
  { key: 'ups', label: 'ups-rack', type: 'ups', ip: '192.168.1.50', vendor: 'Eaton', status: 'online', check: 'ping' },
  // Guests and containers
  { key: 'ha', label: 'home-assistant', type: 'vm', ip: '192.168.1.60', source: 'proxmox', status: 'online', check: 'http', services: [web(8123, 'Home Assistant', 'automation')] },
  { key: 'k3s', label: 'k3s-node', type: 'vm', ip: '192.168.1.61', source: 'proxmox', status: 'online', check: 'ssh' },
  { key: 'vault', label: 'vaultwarden', type: 'lxc', ip: '192.168.1.62', source: 'proxmox', status: 'online', check: 'https', services: [web(443, 'Vaultwarden', 'security')] },
  { key: 'grafana', label: 'grafana', type: 'lxc', ip: '192.168.1.63', source: 'proxmox', status: 'online', check: 'http', services: [web(3000, 'Grafana', 'monitoring')] },
  { key: 'jellyfin', label: 'jellyfin', type: 'lxc', ip: '192.168.1.64', source: 'proxmox', status: 'online', check: 'http', services: [web(8096, 'Jellyfin', 'media')] },
  { key: 'immich', label: 'immich', type: 'docker_container', ip: '192.168.1.21', status: 'online', check: 'http', services: [web(2283, 'Immich', 'media')] },
  { key: 'paperless', label: 'paperless', type: 'docker_container', ip: '192.168.1.21', status: 'online', check: 'http', services: [web(8000, 'Paperless-ngx', 'documents')] },
  // Clients
  { key: 'desktop', label: 'desktop', type: 'computer', ip: '192.168.1.101', status: 'online', check: 'ping' },
  { key: 'laptop', label: 'laptop', type: 'laptop', ip: '192.168.1.102', status: 'online', check: 'ping' },
  { key: 'printer', label: 'printer', type: 'printer', ip: '192.168.1.110', status: 'unknown', check: 'none' },
  // IoT VLAN
  { key: 'zigbee', label: 'zigbee-hub', type: 'zigbee_coordinator', ip: '192.168.20.10', source: 'zigbee', status: 'online', check: 'tcp' },
  { key: 'plug', label: 'desk-plug', type: 'zigbee_router', source: 'zigbee', status: 'online' },
  { key: 'motion', label: 'hall-motion', type: 'zigbee_enddevice', source: 'zigbee', status: 'online' },
  { key: 'cam-door', label: 'cam-door', type: 'camera', ip: '192.168.20.21', status: 'online', check: 'tcp' },
  { key: 'cam-garage', label: 'cam-garage', type: 'camera', ip: '192.168.20.22', status: 'online', check: 'tcp' },
  { key: 'tv', label: 'living-tv', type: 'iot', ip: '192.168.20.30', status: 'online', check: 'ping' },
  // In the rack only
  { key: 'patch', label: 'patch-house', type: 'generic', source: 'manual', status: 'unknown' },
  { key: 'pdu', label: 'pdu-main', type: 'generic', source: 'manual', status: 'unknown' },
  // Waiting for the visitor in the inventory: to place, mount, merge or hide
  { key: 'spare', label: 'spare-server', type: 'server', ip: '192.168.1.45', vendor: 'Dell', status: 'unknown', check: 'ping', lifecycle: 'pending', age: 6 },
  { key: 'nas-ipmi', label: 'nas-ipmi', type: 'generic', ip: '192.168.1.24', vendor: 'Supermicro', status: 'online', services: [web(443, 'Supermicro IPMI', 'management')], lifecycle: 'pending', age: 2, unnamed: 'hostname' },
  { key: 'phone', label: 'pixel-phone', type: 'mobile', ip: '192.168.1.120', vendor: 'Google', status: 'online', lifecycle: 'pending', age: 1, unnamed: 'hostname' },
  { key: 'garden', label: 'esp-garden', type: 'iot', ip: '192.168.20.41', vendor: 'Espressif', status: 'online', services: [web(80, 'ESPHome', 'iot')], lifecycle: 'pending', age: 1, unnamed: 'hostname' },
  { key: 'stranger', label: 'unknown', type: 'generic', ip: '192.168.1.133', status: 'online', lifecycle: 'pending', age: 0, unnamed: 'nothing' },
  // Hidden on purpose
  { key: 'guest-phone', label: 'guest-phone', type: 'mobile', ip: '192.168.1.140', status: 'offline', lifecycle: 'hidden', age: 30, unnamed: 'hostname' },
  { key: 'guest-laptop', label: 'guest-laptop', type: 'laptop', ip: '192.168.1.141', status: 'offline', lifecycle: 'hidden', age: 30, unnamed: 'hostname' },
])()

export const demoDeviceId = (key: string): string => `demo-${key}`
// Functions rather than module-level lookups, which would survive tree-shaking.
export const isDemoDevice = (id: string): boolean => DEMO_DEVICES.some((d) => demoDeviceId(d.key) === id)
/** Goes up and down while the demo runs. */
export const FLAPPING_DEVICE_ID = 'demo-cam-door'

export function demoDevice(key: string): DemoDevice {
  const device = DEMO_DEVICES.find((d) => d.key === key)
  if (!device) throw new Error(`Unknown demo device: ${key}`)
  return device
}

export const demoHostname = (d: DemoDevice): string => `${d.label.toLowerCase().replace(/ /g, '-')}.lan`

/** Stable fake MAC, in the locally administered range. */
export function demoMac(key: string): string {
  const index = DEMO_DEVICES.findIndex((d) => d.key === key)
  const pair = (n: number) => (n % 256).toString(16).padStart(2, '0')
  return `02:00:5e:${pair(index)}:${pair(index * 7 + 1)}:${pair(index * 13 + 2)}`
}

/** The inventory as the API would list it. */
export function demoInventoryEntries(now: number = Date.now()): InventoryEntry[] {
  return DEMO_DEVICES.map((d) => ({
    id: demoDeviceId(d.key),
    label: d.unnamed ? null : d.label,
    type: d.lifecycle ? null : d.type,
    suggested_type: d.type,
    ip: d.ip ?? null,
    mac: d.ip ? demoMac(d.key) : null,
    hostname: d.ip && d.unnamed !== 'nothing' ? demoHostname(d) : null,
    os: d.os ?? null,
    vendor: d.vendor ?? null,
    services: d.services ?? [],
    properties: d.properties ?? [],
    notes: d.notes ?? null,
    check_method: d.check ?? null,
    status: d.lifecycle ?? 'approved',
    status_live: d.status,
    discovery_source: d.source ?? 'arp',
    discovery_sources: [d.source ?? 'arp'],
    discovered_at: new Date(now - (d.age ?? 230) * 86_400_000).toISOString(),
  }))
}
