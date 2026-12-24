/** The three canvases a visitor of the live demo starts with. */
import type { Edge, Node } from '@xyflow/react'
import { getFaceplate, suggestFaceplate } from '@/rack/faceplates'
import { CABLE_COLORS, DEFAULT_RACK_STYLE } from '@/rack/rackDefaults'
import type { Cable, CableType, Design, EdgeData, EdgeType, InventoryDevice, InventoryEntry, NodeData, RackDevice } from '@/types'
import { applyDagreLayout } from '@/utils/layout'
import { buildLegendNode, buildTextNode, buildZoneNode } from '@/utils/canvasNodeFactories'
import type { DeviceContext } from './docs/templates'
import * as storage from '@/utils/standaloneStorage'
import { DEMO_DEVICES, demoDevice, demoDeviceId, demoHostname, demoInventoryEntries, demoMac } from './inventory'

/** Fixed, so the site can link straight to one: `/demo/?design=demo-rack`. */
export const DEMO_DESIGN_IDS = { network: 'demo-network', radial: 'demo-radial', rack: 'demo-rack' } as const

type Point = { x: number; y: number }

const IOT_ZONE = 'IoT - VLAN 20'
const IOT_KEYS = ['tv', 'cam-door', 'cam-garage']

/** Who is plugged into what. A canvas draws the links whose two ends it shows. */
const LINKS: [from: string, to: string, type: EdgeType, extra?: Partial<EdgeData>][] = [
  ['isp', 'fw', 'ethernet', { label: 'WAN 2.5G' }],
  ['fw', 'sw-core', 'fibre', { label: '10G' }],
  ['sw-core', 'pve1', 'ethernet'],
  ['sw-core', 'pve2', 'ethernet'],
  ['sw-core', 'nas', 'fibre', { label: '10G' }],
  ['sw-core', 'docker', 'ethernet'],
  ['sw-core', 'sw-lab', 'ethernet'],
  ['sw-core', 'ap-living', 'ethernet'],
  ['sw-core', 'zigbee', 'vlan', { label: 'VLAN 20', vlan_id: 20 }],
  ['sw-lab', 'ap-office', 'ethernet'],
  ['sw-lab', 'ai', 'ethernet'],
  ['sw-lab', 'desktop', 'ethernet'],
  ['sw-lab', 'dns', 'ethernet'],
  ['sw-lab', 'backup', 'ethernet'],
  ['sw-lab', 'printer', 'ethernet'],
  ['ap-office', 'laptop', 'wifi'],
  ['ap-living', 'tv', 'wifi'],
  ['ap-living', 'cam-door', 'wifi'],
  ['ap-living', 'cam-garage', 'wifi'],
  ['pve1', 'ha', 'virtual'],
  ['pve1', 'vault', 'virtual'],
  ['pve1', 'grafana', 'virtual'],
  ['pve2', 'k3s', 'virtual'],
  ['pve2', 'jellyfin', 'virtual'],
  ['docker', 'immich', 'virtual'],
  ['docker', 'paperless', 'virtual'],
  ['zigbee', 'plug', 'zigbee_mesh'],
  ['plug', 'motion', 'zigbee_mesh'],
]

function deviceNode(canvas: string, key: string, position: Point, data: Partial<NodeData> = {}): Node<NodeData> {
  const device = demoDevice(key)
  return {
    id: `${canvas}-${key}`,
    type: device.type,
    position,
    data: {
      label: device.label,
      type: device.type,
      device_id: demoDeviceId(key),
      status: device.status,
      services: device.services ?? [],
      ...(device.ip ? { ip: device.ip, hostname: demoHostname(device), mac: demoMac(key) } : {}),
      ...(device.os ? { os: device.os } : {}),
      ...(device.check ? { check_method: device.check } : {}),
      ...(device.properties ? { properties: device.properties } : {}),
      ...(device.notes ? { notes: device.notes } : {}),
      ...data,
    },
  }
}

/** The links between the devices of a canvas, but not from a host to a guest nested in it. */
function linksBetween(canvas: string, nodes: Node<NodeData>[]): Edge<EdgeData>[] {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  return LINKS.flatMap(([from, to, type, extra]) => {
    const source = `${canvas}-${from}`
    const target = `${canvas}-${to}`
    const child = byId.get(target)
    if (!byId.has(source) || !child || child.parentId === source) return []
    return [{
      id: `${canvas}-${from}-${to}`,
      source, target, sourceHandle: 'bottom', targetHandle: 'top',
      type, data: { type, ...extra },
    }]
  })
}

function hostNode(key: string, position: Point, size: { width: number; height: number }, guests: [key: string, position: Point][]): Node<NodeData>[] {
  const host = { ...deviceNode('net', key, position, { container_mode: true }), ...size }
  return [
    host,
    ...guests.map(([guest, at]) => ({
      ...deviceNode('net', guest, at, { parent_id: host.id }),
      parentId: host.id,
      extent: 'parent' as const,
    })),
  ]
}

export function demoNetworkCanvas(): storage.StandaloneCanvas {
  const at = (x: number, y: number): Point => ({ x, y })
  const iotZone = {
    ...buildZoneNode('net-zone-iot', {
      label: IOT_ZONE, description: 'Isolated from the LAN: only Home Assistant may reach it.',
      font: 'inter', text_color: '#e6edf3', text_position: 'top-left', text_size: 12, label_position: 'inside',
      border_color: '#a855f7', border_style: 'dashed', border_width: 2, background_color: '#a855f70d', z_order: 1,
    }, at(1180, 580)),
    width: 540, height: 150,
  }
  const nodes = [
    iotZone,
    buildTextNode('net-hint', {
      text: 'Drag, edit, link: this canvas is yours to play with',
      font: 'inter', text_color: '#e6edf3', text_size: 14,
      border_color: '#00d4ff', border_style: 'dashed', border_width: 1, background_color: '#00d4ff14',
    }, at(20, 20)),
    deviceNode('net', 'isp', at(700, 0)),
    deviceNode('net', 'fw', at(700, 120)),
    deviceNode('net', 'sw-core', at(700, 240)),
    ...hostNode('pve1', at(20, 420), { width: 380, height: 310 }, [['ha', at(20, 100)], ['vault', at(205, 100)], ['grafana', at(20, 205)]]),
    ...hostNode('pve2', at(440, 420), { width: 200, height: 310 }, [['k3s', at(25, 100)], ['jellyfin', at(25, 205)]]),
    deviceNode('net', 'nas', at(690, 420)),
    deviceNode('net', 'sw-lab', at(920, 420)),
    deviceNode('net', 'dns', at(700, 610)),
    deviceNode('net', 'ai', at(850, 610)),
    deviceNode('net', 'desktop', at(1000, 610)),
    deviceNode('net', 'ap-living', at(1380, 420)),
    ...IOT_KEYS.map((key, i) => ({
      ...deviceNode('net', key, at(20 + i * 180, 60), { parent_id: iotZone.id }),
      parentId: iotZone.id,
      extent: 'parent' as const,
    })),
    buildLegendNode('net-legend', { title: 'Legend', auto: true, columns: 2 }, at(1300, 0)),
  ]
  return { nodes, edges: linksBetween('net', nodes), theme_id: 'default', custom_style: null }
}

/** Drawn as a snowflake; the hand layout behind it is a plain hierarchy. */
export function demoRadialCanvas(): storage.StandaloneCanvas {
  const linked = new Set(LINKS.flatMap(([from, to]) => [from, to]))
  const nodes = DEMO_DEVICES.filter((d) => linked.has(d.key)).map((d) => deviceNode('rad', d.key, { x: 0, y: 0 }))
  const edges = linksBetween('rad', nodes)
  return {
    nodes: applyDagreLayout(nodes, edges),
    edges,
    theme_id: 'default',
    custom_style: null,
    radial: { enabled: true, spacing: 'symmetric', root_id: 'rad-sw-core' },
  }
}

interface Mount { key: string; label?: string; plate: string; u: number; col?: number }

/** Top (18U) down to the bottom. A key that is not in the inventory is a rack accessory. */
const MOUNTS: Mount[] = [
  { key: 'patch', plate: 'patch-24', u: 18 },
  { key: 'sw-core', plate: 'switch-24', u: 17 },
  { key: 'manager', label: 'Cable manager', plate: 'cable-manager-1u', u: 16 },
  { key: 'fw', plate: 'router-1u', u: 15 },
  { key: 'docker', plate: 'sff-half', u: 14, col: 0 },
  { key: 'ai', plate: 'sff-half', u: 14, col: 6 },
  { key: 'dns', plate: 'mini-third', u: 13, col: 0 },
  { key: 'backup', plate: 'mini-third', u: 13, col: 4 },
  { key: 'zigbee', plate: 'mini-third', u: 13, col: 8 },
  { key: 'pve1', plate: 'server-2u-bays', u: 11 },
  { key: 'pve2', plate: 'server-1u-bays', u: 10 },
  { key: 'nas', plate: 'nas-2u', u: 8 },
  { key: 'shelf', label: 'Shelf', plate: 'shelf-1u', u: 7 },
  { key: 'pdu', plate: 'pdu-1u', u: 3 },
  { key: 'ups', plate: 'ups-2u', u: 1 },
]

/** Ports are indexes into the faceplate's list; on the switch, 24 and 25 are SFP. */
const CABLES: [from: string, fromPort: number, to: string, toPort: number, type: CableType, label?: string][] = [
  ['fw', 0, 'sw-core', 0, 'ethernet', 'LAN uplink'],
  ['sw-core', 1, 'pve1', 0, 'ethernet'],
  ['sw-core', 2, 'pve2', 0, 'ethernet'],
  ['sw-core', 3, 'docker', 0, 'ethernet'],
  ['sw-core', 4, 'ai', 0, 'ethernet'],
  ['sw-core', 5, 'dns', 0, 'ethernet'],
  ['sw-core', 6, 'backup', 0, 'ethernet'],
  ['sw-core', 7, 'zigbee', 0, 'ethernet', 'VLAN 20'],
  ['sw-core', 24, 'nas', 2, 'fiber', '10G storage'],
  ['patch', 0, 'sw-core', 12, 'ethernet', 'ap-living'],
  ['patch', 1, 'sw-core', 13, 'ethernet', 'office'],
]

/** In the rack's inventory, waiting to be mounted. */
const UNRACKED: Record<string, string> = { 'sw-lab': 'switch-8', spare: 'server-1u' }

const rackStatus = (status: string): InventoryDevice['status'] =>
  status === 'online' || status === 'offline' ? status : 'unknown'

/** An inventory row as the rack canvas sees it. */
export function toRackItem(row: InventoryEntry): InventoryDevice {
  const plate = MOUNTS.find((m) => demoDeviceId(m.key) === row.id)?.plate
    ?? Object.entries(UNRACKED).find(([key]) => demoDeviceId(key) === row.id)?.[1]
  const type = row.type ?? row.suggested_type
  return {
    id: row.id,
    label: row.label ?? row.hostname ?? row.ip ?? 'device',
    type,
    discoverySource: row.discovery_source ?? null,
    ip: row.ip, mac: row.mac, hostname: row.hostname, os: row.os,
    services: row.services.map((s) => ({ port: s.port ?? null, name: s.service_name })),
    status: rackStatus(row.status_live ?? 'unknown'),
    nodeId: null,
    racked: MOUNTS.some((m) => demoDeviceId(m.key) === row.id),
    suggestedFaceplateId: plate ?? suggestFaceplate(type),
  }
}

/** `LINKS`, between inventory rows. */
export const demoLinks = () => LINKS.map(([from, to, type, extra]) => ({ from: demoDeviceId(from), to: demoDeviceId(to), type, label: extra?.label, vlan_id: extra?.vlan_id }))

export function demoRackCanvas(): storage.StandaloneRackCanvas {
  const keys = [...MOUNTS.map((m) => m.key), ...Object.keys(UNRACKED)]
  const inventory = demoInventoryEntries().filter((d) => keys.some((key) => demoDeviceId(key) === d.id)).map(toRackItem)

  const devices: RackDevice[] = MOUNTS.map((mount) => {
    const plate = getFaceplate(mount.plate)
    const entry = inventory.find((i) => i.id === demoDeviceId(mount.key))
    return {
      id: `mount-${mount.key}`,
      rackId: 'demo-rack-main',
      deviceId: entry?.id ?? null,
      nodeId: null,
      label: entry?.label ?? mount.label ?? mount.key,
      uStart: mount.u,
      uHeight: plate.uHeight,
      colStart: mount.col ?? 0,
      colSpan: plate.colSpan,
      faceplateId: mount.plate,
      status: entry?.status ?? 'unknown',
      ports: plate.ports.map((port, i) => ({ ...port, id: `mount-${mount.key}-p${i}` })),
    }
  })

  const cables: Cable[] = CABLES.map(([from, fromPort, to, toPort, type, label], i) => ({
    id: `demo-cable-${i}`,
    type,
    color: CABLE_COLORS[type],
    ...(label ? { label } : {}),
    from: { deviceId: `mount-${from}`, portId: `mount-${from}-p${fromPort}` },
    to: { deviceId: `mount-${to}`, portId: `mount-${to}-p${toPort}` },
  }))

  return {
    racks: [{
      id: 'demo-rack-main', name: 'Main rack', location: 'Garage', uHeight: 18, widthStandard: '19',
      numbering: 'bottom-up', style: { ...DEFAULT_RACK_STYLE }, position: { x: 120, y: 60 },
    }],
    devices, cables, inventory,
  }
}

/** Where a device sits and what it is plugged into, as its document prints it. */
export function demoDeviceContext(deviceId: string): DeviceContext {
  const key = DEMO_DEVICES.find((d) => demoDeviceId(d.key) === deviceId)?.key
  const mount = MOUNTS.find((m) => m.key === key)
  const top = mount ? mount.u + getFaceplate(mount.plate).uHeight - 1 : 0
  return {
    connections: LINKS.flatMap(([from, to]) => (from === key ? [to] : to === key ? [from] : [])).map((k) => demoDevice(k).label),
    ...(mount ? { rack: `Rack **Main rack**, U${mount.u}${top > mount.u ? `–U${top}` : ''}` } : {}),
    ...(key && IOT_KEYS.includes(key) ? { zone: IOT_ZONE } : {}),
  }
}

/** Write the demo canvases, unless this browser already holds some. */
export function seedDemo(): void {
  if (storage.listDesigns().length > 0) return
  const now = new Date().toISOString()
  const design = (id: string, name: string, icon: string, design_type: Design['design_type']): Design =>
    ({ id, name, icon, design_type, created_at: now, updated_at: now })
  try {
    storage.saveCanvas(DEMO_DESIGN_IDS.network, demoNetworkCanvas())
    storage.saveCanvas(DEMO_DESIGN_IDS.radial, demoRadialCanvas())
    storage.saveRackCanvas(DEMO_DESIGN_IDS.rack, demoRackCanvas())
    storage.writeDesigns([
      design(DEMO_DESIGN_IDS.network, 'Home network', 'network', 'network'),
      design(DEMO_DESIGN_IDS.radial, 'Radial view', 'boxes', 'network'),
      design(DEMO_DESIGN_IDS.rack, 'Garage rack', 'server', 'rack'),
    ])
  } catch {
    // Storage blocked or full: the app then falls back to its built-in sample.
  }
}

/** Forget everything the visitor did, preferences included, and start over. */
export function resetDemo(): void {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith('homelable')) localStorage.removeItem(key)
  }
  seedDemo()
}
