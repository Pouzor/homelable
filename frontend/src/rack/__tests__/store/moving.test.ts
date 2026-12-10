import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useRackStore } from '../../store'
import { RACK_COLUMNS } from '@/types'

const store = () => useRackStore.getState()

vi.mock('@/api/client', () => ({
  racksApi: { load: vi.fn(), inventory: vi.fn(), save: vi.fn() },
  scanApi: { deletePending: vi.fn(), createPending: vi.fn() },
}))

beforeEach(() => {
  useRackStore.getState().loadDemo()
})

describe('moving and resizing', () => {
  it('refuses a move onto an occupied slot', () => {
    const target = store().devices.find((d) => d.id === 'dev-sw24')!
    const ok = store().moveDevice('dev-fw', 'rack-main', {
      uStart: target.uStart,
      uHeight: 1,
      colStart: 0,
      colSpan: RACK_COLUMNS,
    })
    expect(ok).toBe(false)
    expect(store().devices.find((d) => d.id === 'dev-fw')!.uStart).toBe(15)
  })

  it('accepts a move onto a free slot', () => {
    const ok = store().moveDevice('dev-fw', 'rack-main', {
      uStart: 5,
      uHeight: 1,
      colStart: 0,
      colSpan: RACK_COLUMNS,
    })
    expect(ok).toBe(true)
    expect(store().devices.find((d) => d.id === 'dev-fw')!.uStart).toBe(5)
  })

  it('refuses a geometry edit no slot in the rack can take', () => {
    // The demo rack's longest free run is 3U (U4-U6), so 5U fits nowhere.
    expect(store().updateDevice('dev-pve1', { uHeight: 5 })).toBe(false)
    expect(store().devices.find((d) => d.id === 'dev-pve1')!.uHeight).toBe(2)
  })

  it('relocates a device that outgrows its own slot', () => {
    // dev-shelf is 1U at U7 with dev-nas right above; growing it to 3U has to
    // slide it down into the free U4-U6 run rather than silently do nothing.
    expect(store().updateDevice('dev-shelf', { uHeight: 3 })).toBe(true)
    const device = store().devices.find((d) => d.id === 'dev-shelf')!
    expect(device.uHeight).toBe(3)
    expect(device.uStart).toBe(5) // nearest fit, keeping its own U7
  })

  it('applies a non-geometry edit even in a tight rack', () => {
    store().updateDevice('dev-pve1', { label: 'renamed' })
    expect(store().devices.find((d) => d.id === 'dev-pve1')!.label).toBe('renamed')
  })

  it('resizes to the new faceplate when it fits', () => {
    store().updateDevice('dev-blank', { label: 'slot' })
    store().applyFaceplate('dev-pve2', 'server-1u')
    const device = store().devices.find((d) => d.id === 'dev-pve2')!
    expect(device.faceplateId).toBe('server-1u')
    expect(device.uHeight).toBe(1)
  })

  it('relocates rather than keep the old height when a taller plate collides', () => {
    // dev-shelf is 1U at U7, hemmed in by dev-nas above. A 2U plate has to land
    // somewhere it fits — keeping it 1U is how the height looked "locked".
    expect(store().applyFaceplate('dev-shelf', 'ups-2u')).toBe(true)
    const device = store().devices.find((d) => d.id === 'dev-shelf')!
    expect(device.faceplateId).toBe('ups-2u')
    expect(device.uHeight).toBe(2)
    expect(device.uStart).not.toBe(7)
  })

  it('changes nothing when no slot in the rack takes the new plate', () => {
    // 4U, and the longest free run is 3U.
    expect(store().applyFaceplate('dev-sw24', 'server-4u-storage')).toBe(false)
    const device = store().devices.find((d) => d.id === 'dev-sw24')!
    expect(device.faceplateId).toBe('switch-24')
    expect(device.uHeight).toBe(1)
  })
})
