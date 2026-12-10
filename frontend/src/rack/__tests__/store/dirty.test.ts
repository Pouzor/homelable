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

describe('dirty tracking', () => {
  it('starts clean after loading the sample and marks edits', () => {
    // loadDemo seeds unsaved sample data on purpose; a real load starts clean.
    store().markSaved()
    expect(store().hasUnsavedChanges).toBe(false)
    store().addRack()
    expect(store().hasUnsavedChanges).toBe(true)
  })

  it('bumps the edit counter on every mutation', () => {
    const before = store().editSeq
    store().updateRack('rack-main', { name: 'renamed' })
    expect(store().editSeq).toBeGreaterThan(before)
  })

  it('does not dirty the canvas for pan and zoom', () => {
    store().markSaved()
    store().setViewport({ x: 12, y: 34, zoom: 2 })
    expect(store().hasUnsavedChanges).toBe(false)
    expect(store().viewport).toEqual({ x: 12, y: 34, zoom: 2 })
  })

  it('does not dirty the canvas for selection or cable visibility', () => {
    store().markSaved()
    store().selectDevice('dev-sw24')
    store().setCableVisibility('always')
    store().toggleCableMode()
    expect(store().hasUnsavedChanges).toBe(false)
  })

  it('clears everything on reset', () => {
    store().reset()
    expect(store().racks).toEqual([])
    expect(store().devices).toEqual([])
    expect(store().inventory).toEqual([])
    expect(store().hasUnsavedChanges).toBe(false)
  })
})
