import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useRackStore } from '../../store'

const store = () => useRackStore.getState()

vi.mock('@/api/client', () => ({
  racksApi: { load: vi.fn(), inventory: vi.fn(), save: vi.fn() },
  scanApi: { deletePending: vi.fn(), createPending: vi.fn() },
}))

beforeEach(() => {
  useRackStore.getState().loadDemo()
})

describe('ports', () => {
  it('adds and removes a port', () => {
    const before = store().devices.find((d) => d.id === 'dev-pve1')!.ports.length
    store().addPort('dev-pve1', { label: 'ipmi', type: 'rj45', x: 0.5, y: 0.5 })
    const ports = store().devices.find((d) => d.id === 'dev-pve1')!.ports
    expect(ports).toHaveLength(before + 1)
    store().removePort('dev-pve1', ports[ports.length - 1].id)
    expect(store().devices.find((d) => d.id === 'dev-pve1')!.ports).toHaveLength(before)
  })

  it('removes the cable attached to a deleted port', () => {
    const cable = store().cables[0]
    store().removePort(cable.from.deviceId, cable.from.portId)
    expect(store().cables.find((c) => c.id === cable.id)).toBeUndefined()
  })

  it('renames a port in place', () => {
    const port = store().devices.find((d) => d.id === 'dev-pve1')!.ports[0]
    store().updatePort('dev-pve1', port.id, { label: 'wan' })
    expect(store().devices.find((d) => d.id === 'dev-pve1')!.ports[0].label).toBe('wan')
  })
})
