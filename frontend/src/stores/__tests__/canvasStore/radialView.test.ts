import { describe, it, expect, beforeEach } from 'vitest'
import { useCanvasStore } from '@/stores/canvasStore'
import { DEFAULT_RADIAL_VIEW } from '@/utils/radialView'
import { makeNode } from '@/test/factories'

describe('radialView', () => {
  beforeEach(() => useCanvasStore.setState({
    radialView: { ...DEFAULT_RADIAL_VIEW },
    hasUnsavedChanges: false,
    nodes: [makeNode({ id: 'n1', position: { x: 120, y: -40 } })],
  }))

  it('starts on the free canvas', () => {
    expect(useCanvasStore.getState().radialView).toEqual(DEFAULT_RADIAL_VIEW)
  })

  it('setRadialView patches the settings and marks the canvas unsaved', () => {
    useCanvasStore.getState().setRadialView({ enabled: true })
    expect(useCanvasStore.getState().radialView).toEqual({ ...DEFAULT_RADIAL_VIEW, enabled: true })
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(true)
    useCanvasStore.getState().setRadialView({ spacing: 'compact', rootId: 'n1' })
    expect(useCanvasStore.getState().radialView).toEqual({ enabled: true, spacing: 'compact', rootId: 'n1', lengths: {}, offsets: {} })
  })

  it('setRadialView with no actual change leaves the canvas clean', () => {
    useCanvasStore.getState().setRadialView({ enabled: false, spacing: 'symmetric' })
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
  })

  it('switching to radial and back never touches a node', () => {
    const before = useCanvasStore.getState().nodes
    useCanvasStore.getState().setRadialView({ enabled: true, rootId: 'n1' })
    useCanvasStore.getState().setRadialView({ enabled: false })
    expect(useCanvasStore.getState().nodes).toBe(before)
    expect(useCanvasStore.getState().nodes[0].position).toEqual({ x: 120, y: -40 })
  })

  it('loadRadialView replaces the settings without marking an edit', () => {
    useCanvasStore.setState({ radialView: { enabled: true, spacing: 'compact', rootId: 'old', lengths: {}, offsets: {} } })
    useCanvasStore.getState().loadRadialView(DEFAULT_RADIAL_VIEW)
    expect(useCanvasStore.getState().radialView).toEqual(DEFAULT_RADIAL_VIEW)
    expect(useCanvasStore.getState().radialView).not.toBe(DEFAULT_RADIAL_VIEW)
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
  })
})
