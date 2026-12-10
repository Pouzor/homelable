import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useRackStore } from '../../store'
import { demoNetworkLinks } from '../../demoData'

const store = () => useRackStore.getState()

vi.mock('@/api/client', () => ({
  racksApi: { load: vi.fn(), inventory: vi.fn(), save: vi.fn() },
  scanApi: { deletePending: vi.fn(), createPending: vi.fn() },
}))

beforeEach(() => {
  useRackStore.getState().loadDemo()
})

describe('cables', () => {
  const freePorts = () => {
    const used = new Set(
      store().cables.flatMap((c) => [
        `${c.from.deviceId}:${c.from.portId}`,
        `${c.to.deviceId}:${c.to.portId}`,
      ]),
    )
    const pick = (deviceId: string) => {
      const device = store().devices.find((d) => d.id === deviceId)!
      const port = device.ports.find((p) => !used.has(`${deviceId}:${p.id}`))!
      return { deviceId, portId: port.id }
    }
    return { a: pick('dev-sw24'), b: pick('dev-pve1') }
  }

  it('creates a cable between two free ports', () => {
    const { a, b } = freePorts()
    const id = store().addCable(a, b)
    expect(id).not.toBeNull()
    expect(store().cables.find((c) => c.id === id)!.color).toBeTruthy()
  })

  it('infers the cable type from the port it starts on', () => {
    const sw = store().devices.find((d) => d.id === 'dev-sw24')!
    const nas = store().devices.find((d) => d.id === 'dev-nas')!
    const freeOf = (deviceId: string, type: string) => {
      const patched = new Set(store().cables.flatMap((c) => [c.from.portId, c.to.portId]))
      const device = store().devices.find((d) => d.id === deviceId)!
      return device.ports.find((p) => p.type === type && !patched.has(p.id))!
    }

    const copper = store().addCable(
      { deviceId: sw.id, portId: freeOf(sw.id, 'rj45').id },
      { deviceId: nas.id, portId: freeOf(nas.id, 'rj45').id },
    )
    expect(store().cables.find((c) => c.id === copper)!.type).toBe('ethernet')

    const fiber = store().addCable(
      { deviceId: sw.id, portId: freeOf(sw.id, 'sfp+').id },
      { deviceId: nas.id, portId: freeOf(nas.id, 'rj45').id },
    )
    expect(store().cables.find((c) => c.id === fiber)!.type).toBe('fiber')
  })

  it('refuses a second cable on an already patched port', () => {
    const existing = store().cables[0]
    const { b } = freePorts()
    expect(store().addCable(existing.from, b)).toBeNull()
  })

  // A patch panel port is a pass-through: the wall run lands on its rear and
  // the patch to the switch on its front. Refusing the second one made the
  // panel decorative (issue #482).
  it('takes a second cable on a patch panel port', () => {
    const patched = store().cables.find((c) => c.from.deviceId === 'dev-patch')!
    const { b } = freePorts()
    const id = store().addCable(patched.from, b)
    expect(id).not.toBeNull()
    expect(store().cables.filter((c) => c.from.portId === patched.from.portId)).toHaveLength(2)
  })

  it('refuses a third cable on a patch panel port', () => {
    const patched = store().cables.find((c) => c.from.deviceId === 'dev-patch')!
    const { b } = freePorts()
    expect(store().addCable(patched.from, b)).not.toBeNull()
    const spare = store()
      .devices.find((d) => d.id === 'dev-pve2')!
      .ports[0]
    expect(
      store().addCable(patched.from, { deviceId: 'dev-pve2', portId: spare.id }),
    ).toBeNull()
  })

  it('keeps the one-cable limit on gear that is not a patch panel', () => {
    const existing = store().cables.find((c) => c.from.deviceId === 'dev-sw24')!
    const { b } = freePorts()
    expect(store().addCable(existing.from, b)).toBeNull()
  })

  it('refuses a port patched to itself', () => {
    const { a } = freePorts()
    expect(store().addCable(a, a)).toBeNull()
  })

  it('refuses an unknown port', () => {
    const { a } = freePorts()
    expect(store().addCable(a, { deviceId: 'dev-pve1', portId: 'nope' })).toBeNull()
  })

  it('builds a cable across two clicks in patch mode', () => {
    const { a, b } = freePorts()
    const before = store().cables.length
    store().pickPort(a.deviceId, a.portId)
    expect(store().cableDraft).toEqual(a)
    store().pickPort(b.deviceId, b.portId)
    expect(store().cableDraft).toBeNull()
    expect(store().cables).toHaveLength(before + 1)
  })

  it('patches by dragging from one port to another', () => {
    const { a, b } = freePorts()
    const before = store().cables.length
    store().startCableDrag(a.deviceId, a.portId)
    expect(store().cableDraft).toEqual(a)
    store().moveCableDrag({ x: 120, y: 80 })
    expect(store().cableDrag).toEqual({ pointer: { x: 120, y: 80 }, moved: true })
    store().endCableDrag(b)
    expect(store().cables).toHaveLength(before + 1)
    expect(store().cableDraft).toBeNull()
    expect(store().cableDrag).toBeNull()
  })

  // The second click is what makes the cable, so it is what has to report.
  it('reports what a click-then-click press did', () => {
    const { a, b } = freePorts()
    expect(store().startCableDrag(a.deviceId, a.portId)).toBe('none')
    expect(store().startCableDrag(a.deviceId, a.portId)).toBe('none')

    store().startCableDrag(a.deviceId, a.portId)
    expect(store().startCableDrag(b.deviceId, b.portId)).toBe('patched')

    const full = store().cables.find((c) => c.from.deviceId === 'dev-sw24')!
    const spare = store().devices.find((d) => d.id === 'dev-pve2')!.ports[0]
    store().startCableDrag(full.from.deviceId, full.from.portId)
    expect(store().startCableDrag('dev-pve2', spare.id)).toBe('refused')
  })

  // The refusal used to be silent — the run simply vanished on release.
  it('reports what a release did, so a refused patch can be explained', () => {
    const { a, b } = freePorts()
    store().startCableDrag(a.deviceId, a.portId)
    expect(store().endCableDrag(b)).toBe('patched')

    const full = store().cables.find((c) => c.from.deviceId === 'dev-sw24')!
    const spare = store().devices.find((d) => d.id === 'dev-pve2')!.ports[0]
    store().startCableDrag(full.from.deviceId, full.from.portId)
    expect(store().endCableDrag({ deviceId: 'dev-pve2', portId: spare.id })).toBe('refused')

    store().startCableDrag(a.deviceId, a.portId)
    store().moveCableDrag({ x: 10, y: 10 })
    expect(store().endCableDrag(null)).toBe('none')
    expect(store().endCableDrag(b)).toBe('none')
  })

  it('drops the draft when a drag is released on nothing', () => {
    const { a } = freePorts()
    const before = store().cables.length
    store().startCableDrag(a.deviceId, a.portId)
    store().moveCableDrag({ x: 10, y: 10 })
    store().endCableDrag(null)
    expect(store().cables).toHaveLength(before)
    expect(store().cableDraft).toBeNull()
    expect(store().cableDrag).toBeNull()
  })

  it('keeps the port armed when a press never moved, so click-then-click works', () => {
    const { a, b } = freePorts()
    const before = store().cables.length
    store().startCableDrag(a.deviceId, a.portId)
    store().endCableDrag(null)
    expect(store().cableDraft).toEqual(a)
    expect(store().cableDrag).toBeNull()

    store().startCableDrag(b.deviceId, b.portId)
    expect(store().cables).toHaveLength(before + 1)
    expect(store().cableDraft).toBeNull()
  })

  it('disarms when the armed port is pressed again', () => {
    const { a } = freePorts()
    const before = store().cables.length
    store().startCableDrag(a.deviceId, a.portId)
    store().startCableDrag(a.deviceId, a.portId)
    expect(store().cableDraft).toBeNull()
    expect(store().cables).toHaveLength(before)
  })

  it('ignores a release with no drag in flight', () => {
    const { a, b } = freePorts()
    const before = store().cables.length
    store().endCableDrag(b)
    expect(store().cables).toHaveLength(before)
    expect(store().cableDraft).toBeNull()
    // And a move without a drag changes nothing.
    store().moveCableDrag({ x: 1, y: 1 })
    expect(store().cableDrag).toBeNull()
    expect(a).toBeTruthy()
  })

  it('cancels a draft and its drag together', () => {
    const { a } = freePorts()
    store().startCableDrag(a.deviceId, a.portId)
    store().moveCableDrag({ x: 5, y: 5 })
    store().cancelCableDraft()
    expect(store().cableDraft).toBeNull()
    expect(store().cableDrag).toBeNull()
  })

  it('selects a cable and unplugs it with removeSelectedCable', () => {
    const cable = store().cables[0]
    store().selectCable(cable.id)
    expect(store().selectedCableId).toBe(cable.id)
    store().removeSelectedCable()
    expect(store().cables.some((c) => c.id === cable.id)).toBe(false)
    expect(store().selectedCableId).toBeNull()
  })

  it('removeSelectedCable is a no-op with nothing selected', () => {
    const before = store().cables.length
    store().removeSelectedCable()
    expect(store().cables).toHaveLength(before)
  })

  it('clears the cable selection when the cable is removed by id', () => {
    const cable = store().cables[0]
    store().selectCable(cable.id)
    store().removeCable(cable.id)
    expect(store().selectedCableId).toBeNull()
  })

  it('keeps the cable selection when another cable is removed', () => {
    const [first, second] = store().cables
    store().selectCable(first.id)
    store().removeCable(second.id)
    expect(store().selectedCableId).toBe(first.id)
  })

  it('drops the cable selection when a device or rack is selected', () => {
    store().selectCable(store().cables[0].id)
    store().selectDevice(store().devices[0].id)
    expect(store().selectedCableId).toBeNull()

    store().selectCable(store().cables[0].id)
    store().selectRack('rack-main')
    expect(store().selectedCableId).toBeNull()
  })

  it('drops the device and rack selection when a cable is selected', () => {
    // Both drive the right rail, so the two selections cannot coexist.
    store().selectDevice(store().devices[0].id)
    store().selectCable(store().cables[0].id)
    expect(store().selectedDeviceId).toBeNull()
    expect(store().selectedRackId).toBeNull()
  })

  it('keeps the device selection when the cable selection is cleared', () => {
    store().selectDevice(store().devices[0].id)
    store().selectCable(null)
    expect(store().selectedDeviceId).toBe(store().devices[0].id)
  })

  it('edits a cable label, its canvas visibility and its properties', () => {
    const cable = store().cables[0]
    store().updateCable(cable.id, {
      label: 'Uplink to core',
      labelVisible: true,
      properties: [{ key: 'Length', value: '2 m', icon: null, visible: true }],
    })

    const updated = store().cables.find((c) => c.id === cable.id)!
    expect(updated.label).toBe('Uplink to core')
    expect(updated.labelVisible).toBe(true)
    expect(updated.properties).toEqual([{ key: 'Length', value: '2 m', icon: null, visible: true }])
    expect(store().hasUnsavedChanges).toBe(true)
  })

  it('leaves other cables untouched when one is edited', () => {
    const [first, second] = store().cables
    store().updateCable(first.id, { color: '#ff00ff' })
    expect(store().cables.find((c) => c.id === second.id)!.color).toBe(second.color)
  })

  it('drops the cable selection when leaving patch mode', () => {
    store().toggleCableMode()
    store().selectCable(store().cables[0].id)
    store().toggleCableMode()
    expect(store().cableMode).toBe(false)
    expect(store().selectedCableId).toBeNull()
  })

  it('turns cables on when entering patch mode', () => {
    expect(store().cableVisibility).toBe('hover')
    store().toggleCableMode()
    expect(store().cableMode).toBe(true)
    expect(store().cableVisibility).toBe('always')
  })

  it('restores the previous cable visibility when leaving patch mode', () => {
    store().toggleCableMode()
    store().toggleCableMode()
    expect(store().cableMode).toBe(false)
    expect(store().cableVisibility).toBe('hover')
  })

  it('keeps a visibility the user picked while patching', () => {
    store().toggleCableMode()
    store().setCableVisibility('hidden')
    store().toggleCableMode()
    expect(store().cableVisibility).toBe('hidden')
  })

  it('leaves an always-on canvas alone across patch mode', () => {
    store().setCableVisibility('always')
    store().toggleCableMode()
    store().toggleCableMode()
    expect(store().cableVisibility).toBe('always')
  })

  it('imports links from the network canvas', () => {
    // Mount the inventory item the hints reference; the other end is racked already.
    store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 4 })
    const first = store().importCablesFromNetwork(demoNetworkLinks())
    expect(first).toBeGreaterThan(0)
  })

  it('re-running the import adds nothing to a pair already patched', () => {
    // The guard used to be an in-memory flag, so a reload re-armed the import and
    // every link came back on the next free pair of ports. The pair itself is the
    // guard now, and it survives a reload because the cables do.
    store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 4 })
    const created = store().importCablesFromNetwork(demoNetworkLinks())
    const after = store().cables.length

    expect(store().importCablesFromNetwork(demoNetworkLinks())).toBe(0)
    expect(store().cables).toHaveLength(after)
    expect(created).toBeGreaterThan(0)
  })

  it('imports what is newly rackable after a run that matched nothing', () => {
    // Import before racking anything: nothing matches, and the toast tells the
    // user to rack the devices first. That retry has to still work.
    expect(store().importCablesFromNetwork([
      { from: 'node-nowhere-a', to: 'node-nowhere-b', type: 'ethernet' },
    ])).toBe(0)

    store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 4 })
    expect(store().importCablesFromNetwork(demoNetworkLinks())).toBeGreaterThan(0)
  })

  it('lands a fibre link on fibre ports when both plates have a free one', () => {
    const used = new Set(
      store().cables.flatMap((c) => [
        `${c.from.deviceId}:${c.from.portId}`,
        `${c.to.deviceId}:${c.to.portId}`,
      ]),
    )
    // Devices that carry both kinds of free port, so the first free one is copper
    // and picking the fibre one is a real choice rather than the only option.
    const mixed = store().devices.filter((d) => {
      const free = d.ports.filter((p) => !used.has(`${d.id}:${p.id}`))
      return d.nodeId && free.some((p) => p.type === 'rj45') && free.some((p) => p.type !== 'rj45')
    })
    const patched = new Set(
      store().cables.map((c) => [c.from.deviceId, c.to.deviceId].sort().join('|')),
    )
    const pair = mixed.flatMap((x, i) =>
      mixed.slice(i + 1).map((y) => [x, y] as const),
    ).find(([x, y]) => !patched.has([x.id, y.id].sort().join('|')))
    expect(pair).toBeDefined()
    const [a, b] = pair!
    const before = new Set(store().cables.map((c) => c.id))

    store().importCablesFromNetwork([{ from: a.nodeId!, to: b.nodeId!, type: 'fiber' }])

    const cable = store().cables.find((c) => !before.has(c.id))!
    const portOf = (deviceId: string, portId: string) =>
      store().devices.find((d) => d.id === deviceId)!.ports.find((p) => p.id === portId)!
    expect(portOf(cable.from.deviceId, cable.from.portId).type).not.toBe('rj45')
    expect(portOf(cable.to.deviceId, cable.to.portId).type).not.toBe('rj45')
  })

  it('skips hints whose devices are not racked', () => {
    // inv-jbod is never mounted in the demo, so its hint cannot resolve.
    store().importCablesFromNetwork(demoNetworkLinks())
    expect(
      store().cables.some((c) => {
        const from = store().devices.find((d) => d.id === c.from.deviceId)
        return from?.nodeId === 'node-inv-jbod'
      }),
    ).toBe(false)
  })
})
