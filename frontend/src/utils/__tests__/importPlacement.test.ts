import { describe, it, expect, beforeEach } from 'vitest'
import { useCanvasStore } from '@/stores/canvasStore'
import type { ZigbeeNode } from '@/components/zigbee/types'
import type { ProxmoxNode } from '@/components/proxmox/types'
import type { UnraidNode } from '@/components/unraid/types'
import {
  applyImportPlan, planProxmoxImport, planUnraidImport, planZigbeeImport, planZwaveImport,
} from '../importPlacement'

const center = (w = 0, h = 0) => ({ x: 1000 - w / 2, y: 1000 - h / 2 })

function zigbee(id: string, over: Partial<ZigbeeNode> = {}): ZigbeeNode {
  return {
    id, label: id, type: 'zigbee_router', ieee_address: id, friendly_name: `name-${id}`, device_type: 'Router', ...over,
  }
}

function pve(id: string, type: ProxmoxNode['type'], over: Partial<ProxmoxNode> = {}): ProxmoxNode {
  return { id, label: id, type, ieee_address: id, status: 'online', ...over }
}

function unraid(id: string, type: UnraidNode['type']): UnraidNode {
  return { id, label: id, type, ieee_address: id, status: 'stopped' }
}

describe('planZigbeeImport', () => {
  it('lays nodes on a centred 4-column grid with their facts', () => {
    const nodes = ['a', 'b', 'c', 'd', 'e'].map((id) => zigbee(id))
    nodes[0] = zigbee('a', { lqi: 0, model: 'TS011F', parent_id: 'coord', device_id: 'dev-a' })
    const plan = planZigbeeImport(nodes, [], center)
    // 4 columns x 170, 2 rows x 100 → origin at (1000-340, 1000-100)
    expect(plan.nodes.map((n) => n.position)).toEqual([
      { x: 660, y: 900 }, { x: 830, y: 900 }, { x: 1000, y: 900 }, { x: 1170, y: 900 }, { x: 660, y: 1000 },
    ])
    expect(plan.nodes[0].data).toMatchObject({
      label: 'name-a', status: 'unknown', os: 'TS011F', parent_id: 'coord', device_id: 'dev-a',
      properties: [{ key: 'LQI', value: '0', icon: 'signal', visible: true }],
    })
    expect(plan.nodes[1].data).not.toHaveProperty('properties')
    expect(plan.nodes[1].data).not.toHaveProperty('device_id')
  })

  it('draws tree links top-down and mesh links sideways, carrying the LQI', () => {
    const plan = planZigbeeImport([], [
      { source: 'p', target: 'c', lqi: 80 },
      { source: 'a', target: 'b', kind: 'mesh', lqi: null },
    ], center)
    expect(plan.links).toEqual([
      { source: 'p', sourceHandle: 'bottom', target: 'c', targetHandle: 'top-t', type: 'iot', lqi: 80 },
      { source: 'a', sourceHandle: 'right', target: 'b', targetHandle: 'left', type: 'zigbee_mesh', lqi: undefined },
    ])
  })
})

describe('planZwaveImport', () => {
  it('maps nodes like Zigbee and every link to an iot tree edge', () => {
    const plan = planZwaveImport(
      [{ id: 'z1', label: 'z1', type: 'zwave_router', friendly_name: 'Plug', model: 'ZW100' } as never],
      [{ source: 'c', target: 'z1' }],
      center,
    )
    expect(plan.nodes[0].data).toMatchObject({ label: 'Plug', os: 'ZW100', status: 'unknown' })
    expect(plan.links).toEqual([{ source: 'c', sourceHandle: 'bottom', target: 'z1', targetHandle: 'top-t', type: 'iot' }])
  })
})

describe('planProxmoxImport', () => {
  const nodes = [pve('h1', 'proxmox'), pve('h2', 'proxmox'), pve('vm1', 'vm', { status: 'stopped', ip: '10.0.0.5' })]
  const edges = [{ source: 'h1', target: 'vm1' }]

  it('linked mode: grid, virtual host→guest edges and cluster handles on hosts', () => {
    const plan = planProxmoxImport(nodes, edges, 'linked', center)
    expect(plan.nodes.map((n) => n.id)).toEqual(['h1', 'h2', 'vm1'])
    expect(plan.nodes[0].data).toMatchObject({ left_handles: 1, right_handles: 1, status: 'online' })
    expect(plan.nodes[2].data).toMatchObject({ status: 'unknown', ip: '10.0.0.5' })
    expect(plan.nodes[2].data).not.toHaveProperty('left_handles')
    expect(plan.links.filter((l) => l.type === 'virtual')).toEqual([
      { source: 'h1', sourceHandle: 'bottom', target: 'vm1', targetHandle: 'top-t', type: 'virtual' },
    ])
    expect(plan.links.filter((l) => l.type === 'cluster')).toHaveLength(1)
  })

  it('container mode: hosts first as sized boxes, guests nested without a virtual edge', () => {
    const plan = planProxmoxImport([pve('vm1', 'vm'), pve('h1', 'proxmox')], edges, 'container', center)
    expect(plan.nodes.map((n) => n.id)).toEqual(['h1', 'vm1'])
    expect(plan.nodes[0].data.container_mode).toBe(true)
    expect(plan.nodes[0].width).toBeGreaterThan(0)
    expect(plan.nodes[1].data.parent_id).toBe('h1')
    expect(plan.links).toEqual([])
  })

  it('a single host is no cluster', () => {
    const plan = planProxmoxImport([pve('h1', 'proxmox')], [], 'linked', center)
    expect(plan.nodes[0].data).not.toHaveProperty('left_handles')
    expect(plan.links).toEqual([])
  })
})

describe('planUnraidImport', () => {
  it('puts the server on its own row above VMs then containers, keeping the row lists', () => {
    const nodes = [unraid('c1', 'docker_container'), unraid('vm1', 'vm'), unraid('srv', 'docker_host')]
    const plan = planUnraidImport(nodes, [{ source: 'srv', target: 'c1' }], center)
    const at = Object.fromEntries(plan.nodes.map((n) => [n.id, n.position]))
    expect(at.srv.y).toBeLessThan(at.vm1.y)
    expect(at.vm1.y).toBe(at.c1.y)
    expect(at.vm1.x).toBeLessThan(at.c1.x)
    expect(plan.nodes[0].data).toMatchObject({ services: [], properties: [], status: 'unknown' })
    expect(plan.links).toEqual([{ source: 'srv', sourceHandle: 'bottom', target: 'c1', targetHandle: 'top-t', type: 'virtual' }])
  })
})

describe('applyImportPlan', () => {
  beforeEach(() => {
    useCanvasStore.setState({
      nodes: [], edges: [], hasUnsavedChanges: false, selectedNodeId: null, selectedNodeIds: [], past: [], future: [],
    })
  })

  it('adds the nodes and links as one undo step, selects them and marks the canvas unsaved', () => {
    const plan = planZigbeeImport([zigbee('a'), zigbee('b')], [{ source: 'a', target: 'b' }], center)
    applyImportPlan(plan)
    const state = useCanvasStore.getState()
    expect(state.nodes.map((n) => n.id)).toEqual(['a', 'b'])
    expect(state.nodes.every((n) => n.selected)).toBe(true)
    expect(state.selectedNodeIds).toEqual(['a', 'b'])
    expect(state.selectedNodeId).toBeNull()
    expect(state.edges).toHaveLength(1)
    expect(state.hasUnsavedChanges).toBe(true)
    expect(state.past).toHaveLength(1)
  })

  it('selects a single imported node as the detail target', () => {
    applyImportPlan(planZigbeeImport([zigbee('solo')], [], center))
    expect(useCanvasStore.getState().selectedNodeId).toBe('solo')
  })
})
