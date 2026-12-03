import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useCanvasStore } from '@/stores/canvasStore'
import { useRackStore } from '@/rack/store'
import { makeNode } from '@/test/factories'
import { outgoingDesignDirty } from '../designSwitch'

vi.mock('@/api/client', () => ({
  racksApi: { load: vi.fn(), inventory: vi.fn(), save: vi.fn() },
  scanApi: { deletePending: vi.fn(), createPending: vi.fn() },
}))

// #638: switching designs saved the one being left even when the tab had only
// looked at it, and that save replaced the server's copy — wiping nodes, edges
// and zones the MCP server or the API had added since the tab loaded.
describe('outgoingDesignDirty', () => {
  beforeEach(() => {
    useCanvasStore.getState().loadCanvas([makeNode({ id: 'a' })], [])
    useRackStore.setState({ hasUnsavedChanges: false })
  })

  it('reports a freshly loaded canvas as clean, so a look-only switch skips the save', () => {
    expect(outgoingDesignDirty('network')).toBe(false)
    expect(outgoingDesignDirty('electrical')).toBe(false)
  })

  it('reports a canvas with a user edit as dirty, so the switch still saves it', () => {
    useCanvasStore.getState().addNode(makeNode({ id: 'b' }))
    expect(outgoingDesignDirty('network')).toBe(true)
  })

  it('reports the canvas clean again once saved', () => {
    useCanvasStore.getState().addNode(makeNode({ id: 'b' }))
    useCanvasStore.getState().markSaved()
    expect(outgoingDesignDirty('network')).toBe(false)
  })

  it('reads the rack store for a rack design, not the canvas store', () => {
    useCanvasStore.getState().addNode(makeNode({ id: 'b' }))
    expect(outgoingDesignDirty('rack')).toBe(false)

    useCanvasStore.getState().markSaved()
    useRackStore.getState().addRack()
    expect(outgoingDesignDirty('rack')).toBe(true)
    expect(outgoingDesignDirty('network')).toBe(false)
  })
})
