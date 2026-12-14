import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'

const api = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
  list: vi.fn(),
}))
vi.mock('@/api/client', () => ({
  canvasApi: { load: api.load, save: api.save },
  designsApi: { list: api.list },
}))
vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())

import { toast } from 'sonner'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { useRackStore } from '@/rack/store'
import { makeDesign, makeNode } from '@/test/factories'
import { demoNodes } from '@/utils/demoData'
import { DEFAULT_RADIAL_VIEW } from '@/utils/radialView'
import * as standaloneStorage from '@/utils/standaloneStorage'
import { useDesignCanvas } from '../useDesignCanvas'

const NET_A = makeDesign({ id: 'a', name: 'A' })
const NET_B = makeDesign({ id: 'b', name: 'B' })
const RACK = makeDesign({ id: 'r', name: 'Rack', design_type: 'rack' })

const apiNode = { id: 'n1', type: 'server', label: 'NAS', pos_x: 1, pos_y: 2, status: 'online', services: [] }

function canvas(over: Record<string, unknown> = {}) {
  return { data: { nodes: [apiNode], edges: [], viewport: {}, initialized: true, ...over } }
}

const rackSave = vi.fn()
const rackLoad = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  window.history.replaceState(null, '', '/')
  localStorage.clear()
  useDesignStore.setState({ designs: [], activeDesignId: null, activeDesignType: null, loaded: false })
  useCanvasStore.setState({ nodes: [], edges: [], hasUnsavedChanges: false, floorMap: null, radialView: { ...DEFAULT_RADIAL_VIEW } })
  useRackStore.setState({ save: rackSave, loadDesign: rackLoad, hasUnsavedChanges: false })
  api.list.mockResolvedValue({ data: [NET_A, NET_B, RACK] })
  api.load.mockResolvedValue(canvas())
  api.save.mockResolvedValue({ data: {} })
  rackSave.mockResolvedValue(true)
  rackLoad.mockResolvedValue(undefined)
})

function mount(over: { standalone?: boolean; isAuthenticated?: boolean } = {}) {
  return renderHook((props) => useDesignCanvas(props), {
    initialProps: { standalone: over.standalone ?? false, isAuthenticated: over.isAuthenticated ?? true },
  })
}

const nodeIds = () => useCanvasStore.getState().nodes.map((n) => n.id)

describe('useDesignCanvas — first load', () => {
  it('waits for sign-in, then opens the first design', async () => {
    const { rerender } = mount({ isAuthenticated: false })
    expect(api.list).not.toHaveBeenCalled()
    rerender({ standalone: false, isAuthenticated: true })
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    expect(api.load).toHaveBeenCalledWith('a')
    expect(useDesignStore.getState().activeDesignId).toBe('a')
    expect(window.location.search).toContain('design=a')
  })

  it('opens the design named in the URL when it exists', async () => {
    window.history.replaceState(null, '', '/?design=b')
    mount()
    await waitFor(() => expect(api.load).toHaveBeenCalledWith('b'))
  })

  it('reports an unreachable backend without seeding the demo', async () => {
    api.list.mockRejectedValue(new Error('down'))
    const { result } = mount()
    await waitFor(() => expect(result.current.loadError).toBe(true))
    expect(nodeIds()).toEqual([])
    expect(toast.error).toHaveBeenCalled()
  })

  it('keeps the canvas when its load fails, then recovers on retry', async () => {
    api.load.mockRejectedValueOnce(new Error('down'))
    const { result } = mount()
    await waitFor(() => expect(result.current.loadError).toBe(true))
    expect(nodeIds()).toEqual([])
    act(() => result.current.retryLoad())
    await waitFor(() => expect(result.current.loadError).toBe(false))
    expect(nodeIds()).toEqual(['n1'])
  })

  it('seeds the demo for a canvas never saved, and keeps a deliberately empty one empty', async () => {
    api.load.mockResolvedValueOnce(canvas({ nodes: [], initialized: false }))
    const { result } = mount()
    await waitFor(() => expect(result.current.isNewUser).toBe(true))
    expect(nodeIds()).toEqual(demoNodes.map((n) => n.id))

    api.load.mockResolvedValueOnce(canvas({ nodes: [], initialized: true }))
    act(() => useDesignStore.getState().setActiveDesign('b'))
    await waitFor(() => expect(result.current.isNewUser).toBe(false))
    expect(nodeIds()).toEqual([])
  })

  it('loads a floor plan with its design and clears it for the next', async () => {
    const floorMap = { imageData: '/api/v1/media/x.png', opacity: 0.5 }
    api.load.mockResolvedValueOnce(canvas({ viewport: { floor_map: floorMap } }))
    mount()
    await waitFor(() => expect(useCanvasStore.getState().floorMap).toEqual(floorMap))
    api.load.mockResolvedValueOnce(canvas())
    act(() => useDesignStore.getState().setActiveDesign('b'))
    await waitFor(() => expect(useCanvasStore.getState().floorMap).toBeNull())
  })

  it('opens each design in the view it was saved in', async () => {
    api.load.mockResolvedValueOnce(canvas({ viewport: { radial: { enabled: true, spacing: 'compact', root_id: 'n1' } } }))
    mount()
    await waitFor(() => expect(useCanvasStore.getState().radialView).toEqual({ enabled: true, spacing: 'compact', rootId: 'n1', lengths: {}, offsets: {} }))
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
    api.load.mockResolvedValueOnce(canvas())
    act(() => useDesignStore.getState().setActiveDesign('b'))
    await waitFor(() => expect(api.load).toHaveBeenCalledWith('b'))
    await waitFor(() => expect(useCanvasStore.getState().radialView).toEqual(DEFAULT_RADIAL_VIEW))
  })

  it('never opens the demo in radial', async () => {
    useCanvasStore.setState({ radialView: { enabled: true, spacing: 'compact', rootId: null, lengths: {}, offsets: {} } })
    api.load.mockResolvedValueOnce(canvas({ nodes: [], initialized: false, viewport: { radial: { enabled: true } } }))
    const { result } = mount()
    await waitFor(() => expect(result.current.isNewUser).toBe(true))
    expect(useCanvasStore.getState().radialView).toEqual(DEFAULT_RADIAL_VIEW)
  })
})

describe('useDesignCanvas — saving', () => {
  it('saves the active canvas under its design', async () => {
    const { result } = mount()
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    useCanvasStore.setState({ hasUnsavedChanges: true })
    let ok = false
    await act(async () => { ok = await result.current.save() })
    expect(ok).toBe(true)
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ design_id: 'a', nodes: [expect.objectContaining({ id: 'n1' })] }))
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
    expect(toast.success).toHaveBeenCalledWith('Canvas saved')
  })

  it('stays quiet when silent and reports a failure', async () => {
    const { result } = mount()
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    await act(async () => { await result.current.save(undefined, { silent: true }) })
    expect(toast.success).not.toHaveBeenCalled()
    api.save.mockRejectedValueOnce(new Error('500'))
    let ok = true
    await act(async () => { ok = await result.current.save() })
    expect(ok).toBe(false)
    expect(toast.error).toHaveBeenCalledWith('Save failed')
  })

  it('hands a rack design to the rack store', async () => {
    const { result } = mount()
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    await act(async () => { await result.current.save('r') })
    expect(rackSave).toHaveBeenCalledWith('r')
    expect(api.save).not.toHaveBeenCalled()
  })
})

describe('useDesignCanvas — radial view', () => {
  it('saves the radial view with the canvas, positions untouched', async () => {
    const { result } = mount()
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    act(() => useCanvasStore.getState().setRadialView({ enabled: true, rootId: 'n1' }))
    await act(async () => { await result.current.save() })
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({
      viewport: expect.objectContaining({ radial: { enabled: true, spacing: 'symmetric', root_id: 'n1' } }),
      nodes: [expect.objectContaining({ id: 'n1', pos_x: 1, pos_y: 2 })],
    }))
  })

  it('sends no radial key for a design never put in radial', async () => {
    const { result } = mount()
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    await act(async () => { await result.current.save() })
    expect(api.save.mock.calls[0][0].viewport).not.toHaveProperty('radial')
  })

  it('keeps a design in radial across a switch and back', async () => {
    mount()
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    // Switching the view is an edit: leaving the design saves it...
    act(() => useCanvasStore.getState().setRadialView({ enabled: true }))
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(true)
    act(() => useDesignStore.getState().setActiveDesign('b'))
    await waitFor(() => expect(api.load).toHaveBeenCalledWith('b'))
    const saved = api.save.mock.calls[0][0]
    expect(saved).toMatchObject({ design_id: 'a', viewport: { radial: { enabled: true } } })
    await waitFor(() => expect(useCanvasStore.getState().radialView.enabled).toBe(false))
    // ...and coming back opens it as it was left.
    api.load.mockResolvedValueOnce(canvas({ viewport: saved.viewport }))
    act(() => useDesignStore.getState().setActiveDesign('a'))
    await waitFor(() => expect(useCanvasStore.getState().radialView.enabled).toBe(true))
    expect(useCanvasStore.getState().nodes[0].position).toEqual({ x: 1, y: 2 })
  })
})

describe('useDesignCanvas — switching design', () => {
  async function opened() {
    const hook = mount()
    await waitFor(() => expect(nodeIds()).toEqual(['n1']))
    return hook
  }

  it('loads the next design without saving a clean one', async () => {
    await opened()
    act(() => useDesignStore.getState().setActiveDesign('b'))
    await waitFor(() => expect(api.load).toHaveBeenCalledWith('b'))
    expect(api.save).not.toHaveBeenCalled()
  })

  it('saves a dirty design before loading the next', async () => {
    await opened()
    useCanvasStore.setState({ hasUnsavedChanges: true })
    act(() => useDesignStore.getState().setActiveDesign('b'))
    await waitFor(() => expect(api.load).toHaveBeenCalledWith('b'))
    expect(api.save).toHaveBeenCalledWith(expect.objectContaining({ design_id: 'a' }))
  })

  it('stays on the design when saving it fails', async () => {
    await opened()
    useCanvasStore.setState({ hasUnsavedChanges: true })
    api.save.mockRejectedValueOnce(new Error('500'))
    act(() => useDesignStore.getState().setActiveDesign('b'))
    await waitFor(() => expect(useDesignStore.getState().activeDesignId).toBe('a'))
    expect(api.load).not.toHaveBeenCalledWith('b')
    expect(toast.error).toHaveBeenCalledWith('Switch cancelled — unsaved changes kept')
    expect(nodeIds()).toEqual(['n1'])
  })

  it('loads a rack design through the rack store', async () => {
    const { result } = await opened()
    act(() => useDesignStore.getState().setActiveDesign('r'))
    await waitFor(() => expect(rackLoad).toHaveBeenCalledWith('r'))
    expect(result.current.isNewUser).toBe(false)
  })
})

describe('useDesignCanvas — standalone', () => {
  it('loads from and saves to localStorage, without the API', async () => {
    const seeded = standaloneStorage.ensureSeed()
    standaloneStorage.saveCanvas(seeded[0].id, { nodes: [makeNode('local')], edges: [] })
    const { result } = mount({ standalone: true, isAuthenticated: false })
    await waitFor(() => expect(nodeIds()).toEqual(['local']))
    await act(async () => { await result.current.save() })
    expect(standaloneStorage.loadCanvas(seeded[0].id)?.nodes.map((n) => n.id)).toEqual(['local'])
    expect(api.list).not.toHaveBeenCalled()
    expect(api.save).not.toHaveBeenCalled()
  })

  it('stores and restores the radial view in localStorage', async () => {
    const seeded = standaloneStorage.ensureSeed()
    standaloneStorage.saveCanvas(seeded[0].id, {
      nodes: [makeNode('local')], edges: [], radial: { enabled: true, spacing: 'compact', root_id: 'local' },
    })
    const { result } = mount({ standalone: true, isAuthenticated: false })
    await waitFor(() => expect(useCanvasStore.getState().radialView).toEqual({ enabled: true, spacing: 'compact', rootId: 'local', lengths: {}, offsets: {} }))
    act(() => useCanvasStore.getState().setRadialView({ enabled: false }))
    await act(async () => { await result.current.save() })
    expect(standaloneStorage.loadCanvas(seeded[0].id)?.radial).toEqual({ enabled: false, spacing: 'compact', root_id: 'local' })
  })
})
