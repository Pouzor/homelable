import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useRackStore } from '../../store'
import { getFaceplate } from '../../faceplates'
import { RACK_COLUMNS } from '@/types'

const store = () => useRackStore.getState()

vi.mock('@/api/client', () => ({
  racksApi: { load: vi.fn(), inventory: vi.fn(), save: vi.fn() },
  scanApi: { deletePending: vi.fn(), createPending: vi.fn() },
}))

beforeEach(() => {
  useRackStore.getState().loadDemo()
})

describe('mounting', () => {
  it('mounts an inventory item using its suggested faceplate', () => {
    const id = store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 5 })
    expect(id).not.toBeNull()
    const device = store().devices.find((d) => d.id === id)!
    expect(device.faceplateId).toBe('switch-8')
    expect(device.deviceId).toBe('inv-sw8')
    expect(device.ports.length).toBe(getFaceplate('switch-8').ports.length)
  })

  it('gives every mounted port a distinct id', () => {
    const id = store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 5 })!
    const ports = store().devices.find((d) => d.id === id)!.ports
    expect(new Set(ports.map((p) => p.id)).size).toBe(ports.length)
  })

  it('slides a drop onto an occupied U to a free one', () => {
    const taken = store().devices.find((d) => d.id === 'dev-sw24')!
    const id = store().mountFromInventory('inv-sw8', 'rack-main', { uStart: taken.uStart })!
    expect(store().devices.find((d) => d.id === id)!.uStart).not.toBe(taken.uStart)
  })

  it('returns null when the rack has no room', () => {
    const rackId = store().addRack({ uHeight: 1 })
    store().mountAccessory('blank-1u', rackId, { uStart: 1 })
    expect(store().mountAccessory('blank-1u', rackId, { uStart: 1 })).toBeNull()
  })

  it('mounts an accessory with no inventory link', () => {
    const id = store().mountAccessory('shelf-1u', 'rack-main', { uStart: 6 })!
    expect(store().devices.find((d) => d.id === id)!.deviceId).toBeNull()
  })

  it('flags the inventory entry as racked once it is mounted', () => {
    expect(store().inventory.find((i) => i.id === 'inv-sw8')!.racked).toBe(false)
    store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 5 })
    expect(store().inventory.find((i) => i.id === 'inv-sw8')!.racked).toBe(true)
  })

  it('reuses the front panel the device already wears in another rack', () => {
    // The Device Inventory row owns the rack modelisation, so a device dropped
    // into a second rack must come back with the plate, size, colour and ports
    // it was given the first time — not the plate its type suggests.
    useRackStore.setState({
      inventory: store().inventory.map((item) =>
        item.id === 'inv-sw8'
          ? {
              ...item,
              rackModel: {
                faceplateId: 'switch-24',
                uHeight: 1,
                colSpan: RACK_COLUMNS,
                color: '#ff6e00',
                ports: [{ id: 'saved-1', label: 'uplink', type: 'sfp' as const, x: 0.9, y: 0.4 }],
              },
            }
          : item,
      ),
    })

    const id = store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 5 })!
    const device = store().devices.find((d) => d.id === id)!
    expect(device.faceplateId).toBe('switch-24')
    expect(device.colSpan).toBe(RACK_COLUMNS)
    expect(device.color).toBe('#ff6e00')
    expect(device.ports).toEqual([
      { id: 'saved-1', label: 'uplink', type: 'sfp', x: 0.9, y: 0.4 },
    ])
  })

  it('mounts with the label and port-bay colours the inventory row owns', () => {
    useRackStore.setState({
      inventory: store().inventory.map((item) =>
        item.id === 'inv-sw8'
          ? {
              ...item,
              rackModel: {
                faceplateId: 'switch-24',
                uHeight: 1,
                colSpan: RACK_COLUMNS,
                color: '#ffffff',
                textColor: '#111111',
                bayColor: '#cccccc',
                ports: [],
              },
            }
          : item,
      ),
    })
    const id = store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 5 })!
    const device = store().devices.find((d) => d.id === id)!
    expect([device.textColor, device.bayColor]).toEqual(['#111111', '#cccccc'])
  })

  it('keeps the local inventory copy in step when a mount is recoloured', () => {
    // The tray and a second drop read `rackModel`; a stale one would remount the
    // device in its old colours until the next fetch.
    const device = store().devices.find((d) => d.deviceId)!
    store().updateDevice(device.id, { textColor: '#111111', bayColor: '#cccccc' })
    const model = store().inventory.find((i) => i.id === device.deviceId)!.rackModel!
    expect([model.textColor, model.bayColor]).toEqual(['#111111', '#cccccc'])
  })

  it('seeds the plate from the template when the drop asks for another one', () => {
    useRackStore.setState({
      inventory: store().inventory.map((item) =>
        item.id === 'inv-sw8'
          ? {
              ...item,
              rackModel: {
                faceplateId: 'switch-24',
                uHeight: 1,
                colSpan: RACK_COLUMNS,
                color: null,
                ports: [{ id: 'saved-1', label: 'uplink', type: 'sfp' as const, x: 0.9, y: 0.4 }],
              },
            }
          : item,
      ),
    })

    // The saved ports belong to the saved plate; a different plate brings its own.
    const id = store().mountFromInventory('inv-sw8', 'rack-main', {
      uStart: 5,
      faceplateId: 'switch-8',
    })!
    const device = store().devices.find((d) => d.id === id)!
    expect(device.faceplateId).toBe('switch-8')
    expect(device.ports).toHaveLength(getFaceplate('switch-8').ports.length)
    expect(device.ports.map((p) => p.id)).not.toContain('saved-1')
  })

  it('writes an edited plate back onto the inventory entry it stands for', () => {
    store().updateDevice('dev-pve1', { faceplateId: 'server-2u-bays', uHeight: 2 })

    const device = store().devices.find((d) => d.id === 'dev-pve1')!
    const entry = store().inventory.find((i) => i.id === device.deviceId)!
    expect(entry.rackModel).toMatchObject({ faceplateId: 'server-2u-bays', uHeight: 2 })
  })

  it('writes edited ports back onto the inventory entry too', () => {
    const ports = [{ id: 'p-x', label: 'wan', type: 'rj45' as const, x: 0.15, y: 0.6 }]
    store().setPorts('dev-pve1', ports)

    const device = store().devices.find((d) => d.id === 'dev-pve1')!
    const entry = store().inventory.find((i) => i.id === device.deviceId)!
    expect(entry.rackModel!.ports).toEqual(ports)
  })

  it('keeps the model size when an edit did not touch it', () => {
    // The mount may be drawn smaller than the row says: the backend applies a
    // size only where it still fits this rack. Editing anything else must not
    // mirror that clamped size back and shrink the device everywhere.
    const device = store().devices.find((d) => d.id === 'dev-pve1')!
    useRackStore.setState({
      inventory: store().inventory.map((item) =>
        item.id === device.deviceId
          ? {
              ...item,
              rackModel: {
                faceplateId: device.faceplateId,
                uHeight: 4,
                colSpan: RACK_COLUMNS,
                color: null,
                ports: device.ports,
              },
            }
          : item,
      ),
    })

    store().updateDevice('dev-pve1', { color: '#ff6e00' })

    const entry = store().inventory.find((i) => i.id === device.deviceId)!
    expect(entry.rackModel).toMatchObject({ uHeight: 4, color: '#ff6e00' })
  })

  it('keeps the model size when only the ports change', () => {
    const device = store().devices.find((d) => d.id === 'dev-pve1')!
    useRackStore.setState({
      inventory: store().inventory.map((item) =>
        item.id === device.deviceId
          ? {
              ...item,
              rackModel: {
                faceplateId: device.faceplateId,
                uHeight: 4,
                colSpan: RACK_COLUMNS,
                color: null,
                ports: device.ports,
              },
            }
          : item,
      ),
    })

    store().setPorts('dev-pve1', [{ id: 'p-x', label: 'wan', type: 'rj45' as const, x: 0.1, y: 0.6 }])

    const entry = store().inventory.find((i) => i.id === device.deviceId)!
    expect(entry.rackModel!.uHeight).toBe(4)
    expect(entry.rackModel!.ports.map((p) => p.id)).toEqual(['p-x'])
  })

  it('leaves the inventory alone for an accessory, which stands for no device', () => {
    const id = store().mountAccessory('shelf-1u', 'rack-main', { uStart: 6 })!
    const before = store().inventory
    store().updateDevice(id, { color: '#ffffff' })
    expect(store().inventory).toBe(before)
  })

  it('clears the racked flag again when the device is unmounted', () => {
    expect(store().inventory.find((i) => i.id === 'inv-pve1')!.racked).toBe(true)
    store().unmountDevice('dev-pve1')
    expect(store().inventory.find((i) => i.id === 'inv-pve1')!.racked).toBe(false)
  })

  it('carries the canvas node link onto the mount', () => {
    const id = store().mountFromInventory('inv-sw8', 'rack-main', { uStart: 5 })!
    expect(store().devices.find((d) => d.id === id)!.nodeId).toBe('node-inv-sw8')
  })

  it('keeps the inventory entry when a device is unmounted', () => {
    const before = store().inventory.length
    store().unmountDevice('dev-pve1')
    expect(store().devices.find((d) => d.id === 'dev-pve1')).toBeUndefined()
    expect(store().inventory).toHaveLength(before)
    expect(store().inventory.some((i) => i.id === 'inv-pve1')).toBe(true)
  })

  it('drops the cables of an unmounted device', () => {
    const had = store().cables.some(
      (c) => c.from.deviceId === 'dev-nas' || c.to.deviceId === 'dev-nas',
    )
    expect(had).toBe(true)
    store().unmountDevice('dev-nas')
    expect(
      store().cables.some((c) => c.from.deviceId === 'dev-nas' || c.to.deviceId === 'dev-nas'),
    ).toBe(false)
  })
})
