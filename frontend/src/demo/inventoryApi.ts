/**
 * The Device Inventory of the live demo, answered from localStorage. Mirrors
 * the `/scan/pending` routes of `backend/app/api/routes/scan.py`.
 *
 * A canvas stores its own copy of the devices it draws (`standaloneStorage`),
 * while a real installation has one row per device. The rows here are that
 * single truth: an inventory edit is written through to every saved canvas, and
 * `absorbCanvas` brings a canvas' own edits back when it is saved.
 */
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import type { InventoryDevice, InventoryEntry, NodeData } from '@/types'
import type { AutoEdge } from '@/utils/autoEdges'
import { changedFactFields, deviceFactsToNodeData, factsBaselineOf, listArrangedForNode } from '@/utils/deviceFacts'
import { isRackDevice } from '@/utils/deviceSources'
import { isRackable } from '@/utils/rackable'
import * as storage from '@/utils/standaloneStorage'
import { generateUUID } from '@/utils/uuid'
import type { Node } from '@xyflow/react'
import { unlinkDocs } from './docs/localApi'
import { DemoApiError } from './errors'
import { demoInventoryEntries } from './inventory'
import { demoLinks, toRackItem } from './seed'

const KEY = 'homelable_demo_inventory'

/** Only used when the browser refuses to store: edits then last as long as the page. */
let memory: InventoryEntry[] | null = null

function read(): InventoryEntry[] {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) return JSON.parse(raw) as InventoryEntry[]
  } catch {
    // Blocked or corrupted: start from the seed below.
  }
  if (memory) return memory
  write(demoInventoryEntries())
  // Canvases saved before this inventory existed may hold edits of their own.
  for (const design of storage.listDesigns()) absorbCanvas(design.id)
  return read()
}

function write(rows: InventoryEntry[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(rows))
    memory = null
  } catch {
    memory = rows
  }
}

/** Every device that is not hidden. */
export const demoDevices = (): InventoryEntry[] => read().filter((d) => d.status !== 'hidden')

const nameOf = (d: InventoryEntry): string => d.label || d.friendly_name || d.hostname || d.ip || 'device'

function find(rows: InventoryEntry[], id: string): InventoryEntry {
  const row = rows.find((d) => d.id === id)
  if (!row) throw new DemoApiError(404, 'Device not found')
  return row
}

// ── canvases ──────────────────────────────────────────────────────────────

const activeDesign = () => {
  const { activeDesignId, activeDesignType } = useDesignStore.getState()
  return { id: activeDesignId, isRack: activeDesignType === 'rack' }
}

/** What a design draws: the canvas on screen as it is now, the others as saved. */
function nodesOf(designId: string): Node<NodeData>[] {
  const active = activeDesign()
  if (designId === active.id && !active.isRack) return useCanvasStore.getState().nodes
  return storage.loadCanvas(designId)?.nodes ?? []
}

function withCanvasCounts(rows: InventoryEntry[]): InventoryEntry[] {
  const drawn = storage.listDesigns().map((d) => new Set(nodesOf(d.id).map((n) => n.data.device_id)))
  return rows.map((row) => ({ ...row, canvas_count: drawn.filter((ids) => ids.has(row.id)).length }))
}

function withFacts(node: Node<NodeData>, row: InventoryEntry): Node<NodeData> {
  const facts = deviceFactsToNodeData(row)
  const data = { ...node.data, ...facts }
  data.services = listArrangedForNode(node.data.services as unknown as Record<string, unknown>[], (row.services ?? []) as unknown as Record<string, unknown>[]) as unknown as NodeData['services']
  return { ...node, type: data.type, data }
}

/** Write these rows to every saved canvas that draws them, but `except`. */
function writeThrough(rows: InventoryEntry[], except?: string): void {
  const changed = new Map(rows.map((r) => [r.id, r]))
  for (const design of storage.listDesigns()) {
    if (design.id === except) continue
    const canvas = storage.loadCanvas(design.id)
    if (!canvas?.nodes.some((n) => n.data.device_id && changed.has(n.data.device_id))) continue
    storage.saveCanvas(design.id, {
      ...canvas,
      nodes: canvas.nodes.map((n) => {
        const row = n.data.device_id ? changed.get(n.data.device_id) : undefined
        return row ? withFacts(n, row) : n
      }),
      devices: canvas.devices?.map((d) => (changed.has(d.id) ? { ...d, ...changed.get(d.id) } : d)),
    })
  }
}

/** Bring what was edited on a canvas that has just been saved into the inventory. */
export function absorbCanvas(designId: string): void {
  const canvas = storage.loadCanvas(designId)
  if (!canvas) return
  const rows = read()
  const edited: InventoryEntry[] = []
  for (const node of canvas.nodes) {
    const id = node.data.device_id
    if (!id) continue
    const row = rows.find((d) => d.id === id)
    if (!row) {
      const drawn = canvas.devices?.find((d) => d.id === id)
      if (drawn) {
        rows.push({ ...drawn, services: drawn.services ?? [], suggested_type: drawn.type ?? null, status: 'approved', discovery_source: 'canvas' })
      }
      continue
    }
    // A blank is not an edit: a card placed from the inventory carries no OS or notes.
    const fields = changedFactFields(node.data, factsBaselineOf(deviceFactsToNodeData(row)))
      .filter((f) => node.data[f] !== undefined && node.data[f] !== null && node.data[f] !== '')
    if (!fields.length) continue
    Object.assign(row, Object.fromEntries(fields.map((f) => [f, node.data[f]])))
    edited.push(row)
  }
  write(rows)
  writeThrough(edited, designId)
}

/** Point every node and rack mount of these devices at another one. */
function repoint(from: string[], to: InventoryEntry): void {
  const moved = (n: Node<NodeData>) => (from.includes(n.data.device_id ?? '') ? { ...n, data: { ...n.data, device_id: to.id } } : n)
  for (const design of storage.listDesigns()) {
    const canvas = storage.loadCanvas(design.id)
    if (canvas) {
      const devices = canvas.devices?.filter((d) => !from.includes(d.id))
      storage.saveCanvas(design.id, { ...canvas, nodes: canvas.nodes.map(moved), devices })
    }
    const rack = storage.loadRackCanvas(design.id)
    if (rack) {
      storage.saveRackCanvas(design.id, {
        ...rack,
        devices: rack.devices.map((m) => (m.deviceId && from.includes(m.deviceId) ? { ...m, deviceId: to.id } : m)),
      })
    }
  }
  useCanvasStore.setState((s) => ({ nodes: s.nodes.map(moved) }))
}

const mountedIds = () => new Set(storage.listDesigns().flatMap((d) => storage.loadRackCanvas(d.id)?.devices ?? []).map((m) => m.deviceId))

/** What a rack offers to mount: the rackable part of the inventory, and what the rack itself created. */
export function demoRackInventory(rack: storage.StandaloneRackCanvas | null): InventoryDevice[] {
  const mounted = new Set(rack?.devices.map((m) => m.deviceId))
  const rows = read()
  const known = new Set(rows.map((d) => d.id))
  return [
    ...rows.filter((d) => mounted.has(d.id) || (d.status !== 'hidden' && isRackable(d))).map(toRackItem),
    ...(rack?.inventory ?? []).filter((i) => !known.has(i.id) && (mounted.has(i.id) || i.discoverySource === 'rack')),
  ]
}

// ── actions ───────────────────────────────────────────────────────────────

interface Placement { device: InventoryEntry; nodeId: string }

/** The links between what was just placed and what the canvas draws. */
function edgesFor(placed: Placement[]): AutoEdge[] {
  const { nodes, edges } = useCanvasStore.getState()
  const nodeOf = new Map<string, string>()
  for (const n of nodes) if (n.data.device_id) nodeOf.set(n.data.device_id, n.id)
  for (const p of placed) nodeOf.set(p.device.id, p.nodeId)
  const fresh = new Set(placed.map((p) => p.nodeId))
  const linked = new Set(edges.flatMap((e) => [`${e.source}|${e.target}`, `${e.target}|${e.source}`]))
  return demoLinks().flatMap((link) => {
    const source = nodeOf.get(link.from)
    const target = nodeOf.get(link.to)
    if (!source || !target || !(fresh.has(source) || fresh.has(target)) || linked.has(`${source}|${target}`)) return []
    return [{ id: generateUUID(), source, target, type: link.type, source_handle: 'bottom', target_handle: 'top', label: link.label ?? null, vlan_id: link.vlan_id ?? null }]
  })
}

function assertCanvas(): void {
  if (activeDesign().isRack) throw new DemoApiError(409, 'Open a network canvas first')
}

const existingNode = (device: InventoryEntry) => useCanvasStore.getState().nodes.find((n) => n.data.device_id === device.id)

function matchOf(device: InventoryEntry): { match: 'ip' | 'mac'; value: string } {
  return device.ip ? { match: 'ip', value: device.ip } : { match: 'mac', value: device.mac ?? '' }
}

type Payload = Record<string, unknown>

function approve(rows: InventoryEntry[], id: string, data: Payload) {
  assertCanvas()
  const device = find(rows, id)
  if (device.status === 'hidden') throw new DemoApiError(409, 'Device is hidden')
  if (isRackDevice(device)) throw new DemoApiError(409, 'Rack devices cannot be placed on a logical canvas')
  const there = data.force ? undefined : existingNode(device)
  if (there) throw new DemoApiError(409, { duplicate: true, existing_node_id: there.id, existing_label: there.data.label, ...matchOf(device) })
  Object.assign(device, { status: 'approved', label: data.label ?? device.label, type: data.type ?? device.type })
  const nodeId = generateUUID()
  const edges = edgesFor([{ device, nodeId }])
  return { approved: true, node_id: nodeId, edges_created: edges.length, edges }
}

function bulkApprove(rows: InventoryEntry[], ids: string[]) {
  assertCanvas()
  const placed: Placement[] = []
  const skipped: Payload[] = []
  for (const device of rows.filter((d) => ids.includes(d.id) && d.status !== 'hidden')) {
    const there = existingNode(device)
    if (there || isRackDevice(device)) {
      skipped.push({ device_id: device.id, label: nameOf(device), existing_node_id: there?.id ?? null, ...matchOf(device) })
      continue
    }
    Object.assign(device, { status: 'approved', label: nameOf(device), type: device.type ?? device.suggested_type ?? 'generic' })
    placed.push({ device, nodeId: generateUUID() })
  }
  const edges = edgesFor(placed)
  return {
    approved: placed.length, node_ids: placed.map((p) => p.nodeId), device_ids: placed.map((p) => p.device.id),
    edges_created: edges.length, edges, skipped: ids.length - placed.length, skipped_devices: skipped,
  }
}

function duplicate(rows: InventoryEntry[], id: string): InventoryEntry {
  const source = find(rows, id)
  const copy: InventoryEntry = {
    ...structuredClone(source),
    id: generateUUID(), label: `${nameOf(source)} (copy)`, status: 'pending', status_live: 'unknown',
    // Never the addresses: the copy would be the same device.
    ip: null, mac: null, hostname: null, services: [], discovery_source: 'manual', discovery_sources: ['manual'],
    discovered_at: new Date().toISOString(),
  }
  rows.push(copy)
  return copy
}

function merge(rows: InventoryEntry[], winnerId: string, loserIds: string[]): InventoryEntry[] {
  const winner = find(rows, winnerId)
  const losers = loserIds.filter((id) => id !== winnerId).map((id) => find(rows, id))
  if (!losers.length) throw new DemoApiError(400, 'Select at least two devices to merge')
  const union = <T,>(a: T[], b: T[], key: (item: T) => string) => [...a, ...b.filter((x) => !a.some((y) => key(y) === key(x)))]
  for (const loser of losers) {
    winner.ip = [...new Set([winner.ip, loser.ip].flatMap((ip) => ip?.split(', ') ?? []))].join(', ') || null
    winner.services = union(winner.services, loser.services, (s) => `${s.port}|${s.protocol}`)
    winner.properties = union(winner.properties ?? [], loser.properties ?? [], (p) => p.key.toLowerCase())
    winner.discovery_sources = [...new Set([winner, loser].flatMap((d) => d.discovery_sources ?? [d.discovery_source ?? 'arp']))]
    if (loser.status === 'approved') winner.status = 'approved'
    for (const field of ['mac', 'hostname', 'os', 'label', 'type', 'suggested_type', 'vendor', 'model', 'notes', 'check_method'] as const) {
      if (!winner[field]) Object.assign(winner, { [field]: loser[field] })
    }
  }
  const gone = losers.map((l) => l.id)
  const kept = rows.filter((d) => !gone.includes(d.id))
  write(kept)
  repoint(gone, winner)
  writeThrough([winner])
  useCanvasStore.getState().applyDeviceFacts(winner.id, deviceFactsToNodeData(winner))
  unlinkDocs(gone, winner.id)
  return kept
}

function remove(rows: InventoryEntry[], gone: string[]): InventoryEntry[] {
  unlinkDocs(gone)
  return rows.filter((d) => !gone.includes(d.id))
}

/** The guests of a host, for "bring them along" when it is placed. */
function guestsOf(rows: InventoryEntry[], id: string): InventoryEntry[] {
  const guests = new Set(demoLinks().filter((l) => l.from === id && l.type === 'virtual').map((l) => l.to))
  return withCanvasCounts(rows.filter((d) => guests.has(d.id) && d.status !== 'hidden'))
}

/**
 * Answer one request, or return undefined when the demo has no such route.
 * `path` is relative to the API base: `/scan/pending/<id>`.
 */
export function handleInventory(method: string, path: string, data: Payload = {}): unknown {
  const [root, list, id, action] = path.split('/').filter(Boolean)
  if (root !== 'scan' || (list !== 'pending' && list !== 'hidden')) return undefined
  const rows = read()
  const ids = (data.device_ids as string[] | undefined) ?? []
  /** Save, then answer with a copy: the caller's object must not alias the rows. */
  const saved = <T,>(result: T, next = rows): T => { write(next); return structuredClone(result) }
  const setStatus = (from: string, to: string) => {
    const hit = rows.filter((d) => ids.includes(d.id) && d.status === from)
    for (const d of hit) d.status = to
    return hit.length
  }

  if (method === 'GET') {
    if (!id) return withCanvasCounts(rows.filter((d) => (d.status === 'hidden') === (list === 'hidden')))
    return action === 'proxmox-children' ? guestsOf(rows, id) : undefined
  }
  if (list !== 'pending') return undefined
  if (method === 'DELETE' && !id) {
    const mounted = mountedIds()
    const gone = rows.filter((d) => d.status === 'pending' && !mounted.has(d.id)).map((d) => d.id)
    return saved({ deleted: gone.length }, remove(rows, gone))
  }
  if (method === 'PATCH' && id) {
    const row = Object.assign(find(rows, id), data)
    write(rows)
    writeThrough([row])
    return structuredClone(withCanvasCounts([row])[0])
  }
  if (method !== 'POST') return undefined

  switch (action ?? id) {
    case 'approve': return saved(approve(rows, id, data))
    case 'bulk-approve': return saved(bulkApprove(rows, ids))
    case 'hide': find(rows, id).status = 'hidden'; return saved({ hidden: true })
    case 'bulk-hide': { const hidden = setStatus('pending', 'hidden'); return saved({ hidden, skipped: ids.length - hidden }) }
    case 'restore': find(rows, id).status = 'pending'; return saved({ restored: true, device_id: id })
    case 'bulk-restore': { const restored = setStatus('hidden', 'pending'); return saved({ restored, skipped: ids.length - restored }) }
    case 'ignore': find(rows, id); return saved({ ignored: true }, remove(rows, [id]))
    case 'duplicate': return saved(withCanvasCounts([duplicate(rows, id)])[0])
    case 'merge': {
      const kept = merge(rows, String(data.winner_id), data.loser_ids as string[])
      return structuredClone(withCanvasCounts([find(kept, String(data.winner_id))])[0])
    }
    case 'rescan': throw new DemoApiError(409, 'Not available in the live demo: a deep scan needs Homelable installed on your network')
    default: return undefined
  }
}
