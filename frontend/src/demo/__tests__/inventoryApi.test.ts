import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import type { InventoryEntry } from '@/types'
import * as storage from '@/utils/standaloneStorage'
import { handleDocs } from '../docs/localApi'
import { absorbCanvas, demoDevices, demoRackInventory, handleInventory } from '../inventoryApi'
import { DEMO_DESIGN_IDS, seedDemo } from '../seed'

const { network, radial, rack } = DEMO_DESIGN_IDS
const list = (kind: 'pending' | 'hidden' = 'pending') => handleInventory('GET', `/scan/${kind}`) as InventoryEntry[]
const row = (id: string) => [...list(), ...list('hidden')].find((d) => d.id === id)!
const post = (path: string, data: Record<string, unknown> = {}) => handleInventory('POST', `/scan/pending/${path}`, data) as Record<string, unknown>
const drawn = (design: string, id: string) => storage.loadCanvas(design)!.nodes.find((n) => n.data.device_id === id)

/** Show a design, as the app does. */
function open(design: string) {
  useDesignStore.getState().setDesigns(storage.listDesigns())
  useDesignStore.getState().setActiveDesign(design)
  const canvas = storage.loadCanvas(design)
  if (canvas) useCanvasStore.getState().loadCanvas(canvas.nodes, canvas.edges)
}

beforeEach(() => {
  seedDemo()
  open(network)
})

it('lists the hidden devices apart, and on how many canvases each one is', () => {
  expect(list('hidden').map((d) => d.id)).toEqual(['demo-guest-phone', 'demo-guest-laptop'])
  expect(list().some((d) => d.status === 'hidden')).toBe(false)
  expect(row('demo-nas').canvas_count).toBe(2)
  expect(row('demo-docker').canvas_count).toBe(1)
  expect(row('demo-spare').canvas_count).toBe(0)
})

describe('editing', () => {
  it('reaches every saved canvas, values cleared included', () => {
    handleInventory('PATCH', '/scan/pending/demo-fw', { label: 'gateway', os: null })
    for (const design of [network, radial]) {
      expect(drawn(design, 'demo-fw')!.data.label).toBe('gateway')
      expect(drawn(design, 'demo-fw')!.data.os ?? null).toBeNull()
    }
    expect(row('demo-fw')).toMatchObject({ label: 'gateway', vendor: 'Protectli' })
  })

  it('comes back from a canvas once saved, and reaches the other one', () => {
    const canvas = storage.loadCanvas(network)!
    canvas.nodes.find((n) => n.data.device_id === 'demo-nas')!.data.label = 'my-nas'
    canvas.nodes.push({ id: 'mine', type: 'server', position: { x: 0, y: 0 }, data: { label: 'mine', type: 'server', device_id: 'mine', status: 'unknown', services: [] } })
    storage.saveCanvas(network, canvas)
    absorbCanvas(network)
    expect(row('demo-nas')).toMatchObject({ label: 'my-nas', vendor: 'Supermicro' })
    expect(drawn(radial, 'demo-nas')!.data.label).toBe('my-nas')
    expect(row('mine')).toMatchObject({ discovery_source: 'canvas', suggested_type: 'server' })
  })

  it('saving an untouched canvas changes nothing', () => {
    const before = list()
    absorbCanvas(network)
    absorbCanvas(radial)
    expect(list()).toEqual(before)
  })
})

describe('placing', () => {
  it('returns the node and its links to what is on the canvas', () => {
    const res = post('demo-docker/approve', { label: 'docker-01', type: 'docker_host' })
    expect(res.edges).toMatchObject([{ source: 'net-sw-core', target: res.node_id }])
    expect(row('demo-docker').status).toBe('approved')
  })

  it('reports a device already there, unless forced', () => {
    expect(() => post('demo-nas/approve')).toThrow()
    try { post('demo-nas/approve') } catch (e) {
      expect((e as { response: unknown }).response).toMatchObject({ status: 409, data: { detail: { duplicate: true, existing_node_id: 'net-nas', match: 'ip' } } })
    }
    expect(post('demo-nas/approve', { force: true }).approved).toBe(true)
  })

  it('places several at once, linked together, and skips those already there', () => {
    const res = post('bulk-approve', { device_ids: ['demo-docker', 'demo-immich', 'demo-nas'] })
    expect(res).toMatchObject({ approved: 2, skipped: 1, skipped_devices: [{ device_id: 'demo-nas', existing_node_id: 'net-nas' }] })
    const [host, guest] = ['demo-docker', 'demo-immich'].map((id) => (res.node_ids as string[])[(res.device_ids as string[]).indexOf(id)])
    expect(res.edges).toContainEqual(expect.objectContaining({ source: host, target: guest, type: 'virtual' }))
  })

  it('refuses a hidden device, and a rack canvas', () => {
    expect(() => post('demo-guest-phone/approve')).toThrow('hidden')
    open(rack)
    expect(() => post('demo-spare/approve')).toThrow('network canvas')
  })

  it('knows the guests of a hypervisor', () => {
    const guests = handleInventory('GET', '/scan/pending/demo-pve2/proxmox-children') as InventoryEntry[]
    expect(guests.map((g) => g.id)).toEqual(['demo-k3s', 'demo-jellyfin'])
  })
})

it('hides and restores, one or several', () => {
  post('demo-phone/hide')
  expect(row('demo-phone').status).toBe('hidden')
  expect(post('bulk-restore', { device_ids: ['demo-phone', 'demo-guest-phone', 'demo-nas'] })).toEqual({ restored: 2, skipped: 1 })
  expect(post('bulk-hide', { device_ids: ['demo-phone', 'demo-nas'] })).toEqual({ hidden: 1, skipped: 1 })
  post('demo-phone/restore')
  expect(row('demo-phone').status).toBe('pending')
})

it('removes a device but keeps its page, and clears only what waits', () => {
  post('demo-nas/ignore')
  expect(row('demo-nas')).toBeUndefined()
  expect(handleDocs('GET', '/documents/demo-doc-nas')).toMatchObject({ device_id: null })
  handleInventory('DELETE', '/scan/pending')
  expect(list().filter((d) => d.status === 'pending')).toEqual([])
  expect(list().length).toBeGreaterThan(20)
  expect(list('hidden')).toHaveLength(2)
})

it('duplicates the specs, never the addresses', () => {
  const copy = post('demo-pve1/duplicate')
  expect(copy).toMatchObject({ label: 'pve-01 (copy)', vendor: 'Dell', ip: null, mac: null, hostname: null, services: [], status: 'pending', canvas_count: 0 })
  expect(row(copy.id as string)).toBeDefined()
})

it('merges facts, canvases, racks and pages into the survivor', () => {
  const merged = post('merge', { winner_id: 'demo-nas-ipmi', loser_ids: ['demo-nas'] })
  expect(merged).toMatchObject({ label: 'nas-truenas', ip: '192.168.1.24, 192.168.1.20', status: 'approved', canvas_count: 2 })
  expect((merged.services as unknown[]).length).toBe(2)
  expect(row('demo-nas')).toBeUndefined()
  expect(drawn(radial, 'demo-nas-ipmi')).toBeDefined()
  expect(useCanvasStore.getState().nodes.some((n) => n.data.device_id === 'demo-nas')).toBe(false)
  expect(storage.loadRackCanvas(rack)!.devices.some((m) => m.deviceId === 'demo-nas-ipmi')).toBe(true)
  expect(handleDocs('GET', '/documents/demo-doc-nas')).toMatchObject({ device_id: 'demo-nas-ipmi' })
})

it('offers a rack the hardware of the inventory, as edited', () => {
  handleInventory('PATCH', '/scan/pending/demo-spare', { label: 'pve-03' })
  const items = demoRackInventory(storage.loadRackCanvas(rack))
  expect(items.find((i) => i.id === 'demo-spare')).toMatchObject({ label: 'pve-03', racked: false, suggestedFaceplateId: 'server-1u' })
  expect(items.some((i) => ['demo-ha', 'demo-guest-laptop'].includes(i.id))).toBe(false)
})

it('explains the deep scan, and leaves unknown routes to the caller', () => {
  expect(() => post('demo-nas/rescan')).toThrow('Not available in the live demo')
  expect(() => post('nope/hide')).toThrow('Device not found')
  expect(handleInventory('GET', '/scan/runs')).toBeUndefined()
  expect(handleInventory('POST', '/scan/trigger')).toBeUndefined()
})

it('still works when the browser refuses to store', () => {
  localStorage.removeItem('homelable_demo_inventory')
  const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  try {
    expect(demoDevices().length).toBeGreaterThan(20)
    post('demo-phone/hide')
    expect(row('demo-phone').status).toBe('hidden')
  } finally {
    spy.mockRestore()
  }
})
