import { describe, expect, it, vi } from 'vitest'
import * as storage from '@/utils/standaloneStorage'
import { DEMO_DEVICES, demoDevice, demoMac, isDemoDevice } from '../inventory'
import { DEMO_DESIGN_IDS, demoNetworkCanvas, demoRackCanvas, demoRadialCanvas, resetDemo, seedDemo } from '../seed'

it('the inventory has unique keys and MACs, and refuses an unknown key', () => {
  expect(new Set(DEMO_DEVICES.map((d) => d.key)).size).toBe(DEMO_DEVICES.length)
  expect(new Set(DEMO_DEVICES.map((d) => demoMac(d.key))).size).toBe(DEMO_DEVICES.length)
  expect(() => demoDevice('nope')).toThrow('nope')
})

describe.each([['network', demoNetworkCanvas], ['radial', demoRadialCanvas]] as const)('%s canvas', (_name, build) => {
  const { nodes, edges } = build()

  it('draws only devices of the shared inventory', () => {
    const devices = nodes.filter((n) => !['text', 'groupRect', 'legend'].includes(n.type!))
    expect(devices.length).toBeGreaterThan(10)
    expect(devices.filter((n) => !isDemoDevice(n.data.device_id!))).toEqual([])
  })

  it('links existing nodes, no host to its nested guest, and leaves no device alone', () => {
    const byId = new Map(nodes.map((n) => [n.id, n]))
    for (const e of edges) {
      expect(byId.has(e.source) && byId.has(e.target), e.id).toBe(true)
      expect(byId.get(e.target)!.parentId).not.toBe(e.source)
    }
    const linked = new Set(edges.flatMap((e) => [e.source, e.target]))
    expect(nodes.filter((n) => n.data.device_id && !n.parentId && !linked.has(n.id))).toEqual([])
  })
})

it('the radial canvas opens in radial view, on an existing centre', () => {
  const { nodes, radial } = demoRadialCanvas()
  expect(radial?.enabled).toBe(true)
  expect(nodes.some((n) => n.id === radial?.root_id)).toBe(true)
})

describe('rack canvas', () => {
  const { racks, devices, cables, inventory } = demoRackCanvas()

  it('mounts devices inside the rack without overlap', () => {
    const slots = devices.flatMap((d) =>
      Array.from({ length: d.uHeight * d.colSpan }, (_, i) =>
        `${d.uStart + Math.floor(i / d.colSpan)}:${d.colStart + (i % d.colSpan)}`))
    expect(new Set(slots).size).toBe(slots.length)
    expect(Math.max(...devices.map((d) => d.uStart + d.uHeight - 1))).toBeLessThanOrEqual(racks[0].uHeight)
    expect(Math.max(...devices.map((d) => d.colStart + d.colSpan))).toBeLessThanOrEqual(12)
  })

  it('plugs every cable into two existing ports, each used once', () => {
    const ports = new Set(devices.flatMap((d) => d.ports.map((p) => p.id)))
    const used = cables.flatMap((c) => [c.from.portId, c.to.portId])
    expect(used.filter((id) => !ports.has(id))).toEqual([])
    expect(new Set(used).size).toBe(used.length)
  })

  it('keeps some of the shared inventory to mount', () => {
    expect(inventory.some((i) => !i.racked)).toBe(true)
    expect(inventory.every((i) => isDemoDevice(i.id))).toBe(true)
  })
})

describe('seedDemo', () => {
  it('writes the three canvases', () => {
    seedDemo()
    expect(storage.listDesigns().map((d) => d.id)).toEqual(Object.values(DEMO_DESIGN_IDS))
    expect(storage.loadCanvas(DEMO_DESIGN_IDS.network)!.nodes.length).toBeGreaterThan(10)
    expect(storage.loadCanvas(DEMO_DESIGN_IDS.radial)!.radial?.enabled).toBe(true)
    expect(storage.loadRackCanvas(DEMO_DESIGN_IDS.rack)!.devices.length).toBeGreaterThan(10)
  })

  it('keeps what the visitor already has', () => {
    storage.createDesign('Mine')
    seedDemo()
    expect(storage.listDesigns().map((d) => d.name)).toEqual(['Mine'])
  })

  it('survives a blocked storage', () => {
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota') })
    expect(seedDemo).not.toThrow()
    spy.mockRestore()
  })
})

it('resetDemo drops the visitor changes and nothing of the rest of the site', () => {
  // The shared test storage does not enumerate its keys; a browser's does.
  const data: Record<string, string> = { 'homelable.walkthrough': '{}', 'other-site-key': 'kept' }
  const methods: Record<string, unknown> = {
    getItem: (k: string) => data[k] ?? null,
    setItem: (k: string, v: string) => { data[k] = v },
    removeItem: (k: string) => { delete data[k] },
  }
  vi.stubGlobal('localStorage', new Proxy(data, { get: (t, k: string) => methods[k] ?? t[k] }))
  try {
    storage.createDesign('Mine')
    resetDemo()
    expect(storage.listDesigns().map((d) => d.id)).toEqual(Object.values(DEMO_DESIGN_IDS))
    expect(data['homelable.walkthrough']).toBeUndefined()
    expect(data['other-site-key']).toBe('kept')
  } finally {
    vi.unstubAllGlobals()
  }
})
