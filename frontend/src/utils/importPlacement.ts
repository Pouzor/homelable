import type { Connection, Node } from '@xyflow/react'
import type { NodeData } from '@/types'
import type { ZigbeeEdge, ZigbeeNode } from '@/components/zigbee/types'
import type { ZwaveEdge, ZwaveNode } from '@/components/zwave/types'
import type { ProxmoxCanvasMode, ProxmoxEdge, ProxmoxNode } from '@/components/proxmox/types'
import type { UnraidEdge, UnraidNode } from '@/components/unraid/types'
import { buildProxmoxClusterEdges } from '@/components/proxmox/clusterEdges'
import { groupProxmoxGuests, layoutProxmoxContainers, measureProxmoxContainers } from '@/utils/proxmoxContainerLayout'
import { useCanvasStore } from '@/stores/canvasStore'
import type { Center } from '@/utils/canvasNodeFactories'

/** A link to draw; `type` (and `lqi`) ride on the connection into the store's onConnect. */
export interface ImportLink {
  source: string
  sourceHandle: string
  target: string
  targetHandle: string
  type: string
  lqi?: number
}

/** What an import drops on the canvas, in the order it must be added. */
export interface ImportPlan {
  nodes: Node<NodeData>[]
  links: ImportLink[]
}

type Position = { x: number; y: number }

/** Row-major grid of `cols` columns, the whole block centred on the viewport. */
function gridPositions(ids: string[], cols: number, spacingX: number, spacingY: number, center: Center) {
  const shown = Math.min(cols, ids.length)
  const rows = Math.ceil(ids.length / cols)
  const origin = center(shown * spacingX, rows * spacingY)
  const out: Record<string, Position> = {}
  ids.forEach((id, i) => {
    out[id] = { x: origin.x + (i % cols) * spacingX, y: origin.y + Math.floor(i / cols) * spacingY }
  })
  return out
}

/** Parent bottom → child top, the shape of every import tree. */
function treeLink(source: string, target: string, type: string): ImportLink {
  return { source, sourceHandle: 'bottom', target, targetHandle: 'top-t', type }
}

const status = (s: string | undefined): NodeData['status'] => (s === 'online' ? 'online' : 'unknown')

// Every import has already upserted the Device Inventory row: the node carries
// its id so the canvas save links to it instead of minting a second row.
const deviceLink = (deviceId?: string | null) => (deviceId ? { device_id: deviceId } : {})

export function planZigbeeImport(nodes: ZigbeeNode[], edges: ZigbeeEdge[], center: Center): ImportPlan {
  const at = gridPositions(nodes.map((n) => n.id), 4, 170, 100, center)
  return {
    nodes: nodes.map((zn) => ({
      id: zn.id,
      type: zn.type,
      position: at[zn.id],
      data: {
        label: zn.friendly_name,
        type: zn.type as NodeData['type'],
        status: 'unknown',
        services: [],
        ...deviceLink(zn.device_id),
        ...(zn.lqi != null ? { properties: [{ key: 'LQI', value: String(zn.lqi), icon: 'signal', visible: true }] } : {}),
        ...(zn.model ? { os: zn.model } : {}),
        ...(zn.parent_id ? { parent_id: zn.parent_id } : {}),
      },
    })),
    // A neighbour link is no parent attachment: its own type, drawn sideways.
    links: edges.map((ze) => ze.kind === 'mesh'
      ? { source: ze.source, sourceHandle: 'right', target: ze.target, targetHandle: 'left', type: 'zigbee_mesh', lqi: ze.lqi ?? undefined }
      : { ...treeLink(ze.source, ze.target, 'iot'), lqi: ze.lqi ?? undefined }),
  }
}

export function planZwaveImport(nodes: ZwaveNode[], edges: ZwaveEdge[], center: Center): ImportPlan {
  const at = gridPositions(nodes.map((n) => n.id), 4, 170, 100, center)
  return {
    nodes: nodes.map((zn) => ({
      id: zn.id,
      type: zn.type,
      position: at[zn.id],
      data: {
        label: zn.friendly_name,
        type: zn.type as NodeData['type'],
        status: 'unknown',
        services: [],
        ...deviceLink(zn.device_id),
        ...(zn.model ? { os: zn.model } : {}),
        ...(zn.parent_id ? { parent_id: zn.parent_id } : {}),
      },
    })),
    links: edges.map((ze) => treeLink(ze.source, ze.target, 'iot')),
  }
}

/**
 * Hosts and guests. `container` nests guests in their host's box (hosts first,
 * so addNode finds the parent) and drops the host→guest edge the box already
 * says; `linked` lays everything on a grid joined by virtual edges. Several
 * hosts are a cluster, chained by side-handle `cluster` edges.
 */
export function planProxmoxImport(
  nodes: ProxmoxNode[],
  edges: ProxmoxEdge[],
  mode: ProxmoxCanvasMode,
  center: Center,
): ImportPlan {
  const clusterEdges = buildProxmoxClusterEdges(nodes)
  const cluster = clusterEdges.length > 0
  const { hostIds, childrenByHost, hostOfChild, looseIds } = groupProxmoxGuests(nodes, edges)
  const hostIdSet = new Set(hostIds)
  const nested = mode === 'container'

  let at: Record<string, Position>
  let hostSizes: Record<string, { width: number; height: number }> = {}
  if (nested) {
    const measured = measureProxmoxContainers(hostIds, childrenByHost, looseIds.length)
    const laid = layoutProxmoxContainers(hostIds, childrenByHost, looseIds, center(measured.width, measured.height))
    at = laid.positions
    hostSizes = laid.hostSizes
  } else {
    at = gridPositions(nodes.map((n) => n.id), 4, 190, 110, center)
  }

  const ordered = nested
    ? [...nodes.filter((n) => hostIdSet.has(n.id)), ...nodes.filter((n) => !hostIdSet.has(n.id))]
    : nodes
  return {
    nodes: ordered.map((pn) => {
      const isContainerHost = nested && hostIdSet.has(pn.id)
      const parentId = nested ? hostOfChild[pn.id] : undefined
      const size = hostSizes[pn.id]
      return {
        id: pn.id,
        type: pn.type,
        position: at[pn.id] ?? center(),
        ...(isContainerHost && size ? { width: size.width, height: size.height } : {}),
        data: {
          label: pn.label,
          type: pn.type as NodeData['type'],
          status: status(pn.status),
          services: [],
          ...deviceLink(pn.device_id),
          ...(pn.ip ? { ip: pn.ip } : {}),
          ...(pn.hostname ? { hostname: pn.hostname } : {}),
          ...(cluster && pn.type === 'proxmox' ? { left_handles: 1, right_handles: 1 } : {}),
          ...(isContainerHost ? { container_mode: true } : {}),
          ...(parentId ? { parent_id: parentId } : {}),
        },
      }
    }),
    links: [
      ...edges
        .filter((pe) => !(nested && hostOfChild[pe.target] === pe.source))
        .map((pe) => treeLink(pe.source, pe.target, 'virtual')),
      ...clusterEdges.map((ce) => ({
        source: ce.source, sourceHandle: ce.sourceHandle, target: ce.target, targetHandle: ce.targetHandle, type: 'cluster',
      })),
    ],
  }
}

/** The server on its own row, its VMs then its containers on a grid below. */
export function planUnraidImport(nodes: UnraidNode[], edges: UnraidEdge[], center: Center): ImportPlan {
  const COLS = 6
  const SPACING_X = 190
  const SPACING_Y = 110
  const hosts = nodes.filter((n) => n.type === 'docker_host')
  const guests = [...nodes.filter((n) => n.type === 'vm'), ...nodes.filter((n) => n.type === 'docker_container')]
  const cols = Math.min(COLS, Math.max(guests.length, 1))
  const rows = Math.ceil(guests.length / COLS) + (hosts.length ? 1 : 0)
  const origin = center(cols * SPACING_X, rows * SPACING_Y)
  const at: Record<string, Position> = {}
  hosts.forEach((n, i) => {
    at[n.id] = { x: origin.x + ((cols - hosts.length) / 2 + i) * SPACING_X, y: origin.y }
  })
  const top = hosts.length ? SPACING_Y : 0
  guests.forEach((n, i) => {
    at[n.id] = { x: origin.x + (i % COLS) * SPACING_X, y: origin.y + top + Math.floor(i / COLS) * SPACING_Y }
  })
  return {
    nodes: nodes.map((un) => ({
      id: un.id,
      type: un.type,
      position: at[un.id] ?? center(),
      data: {
        label: un.label,
        type: un.type as NodeData['type'],
        status: status(un.status),
        // The row's lists, not empty ones: a new node's first save replaces the row's.
        services: un.services ?? [],
        properties: un.properties ?? [],
        ...deviceLink(un.device_id),
        ...(un.ip ? { ip: un.ip } : {}),
        ...(un.hostname ? { hostname: un.hostname } : {}),
      },
    })),
    links: edges.map((ue) => treeLink(ue.source, ue.target, 'virtual')),
  }
}

/**
 * Drop a plan on the canvas as one undo step, then select exactly the imported
 * nodes so the user can drag the whole set.
 */
export function applyImportPlan(plan: ImportPlan): void {
  const store = useCanvasStore.getState()
  store.snapshotHistory()
  plan.nodes.forEach((node) => useCanvasStore.getState().addNode(node))
  plan.links.forEach((link) => useCanvasStore.getState().onConnect(link as unknown as Connection))
  const ids = plan.nodes.map((n) => n.id)
  const imported = new Set(ids)
  useCanvasStore.setState((state) => ({
    nodes: state.nodes.map((n) => ({ ...n, selected: imported.has(n.id) })),
    selectedNodeIds: ids,
    selectedNodeId: ids.length === 1 ? ids[0] : null,
  }))
  useCanvasStore.getState().markUnsaved()
}
