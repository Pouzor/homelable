import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ReactNode } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type { Edge, Node } from '@xyflow/react'
import type { EdgeData, NodeData } from '@/types'
import { useCanvasStore } from '@/stores/canvasStore'
import { DEFAULT_RADIAL_VIEW } from '@/utils/radialView'
import { makeEdge, makeNode } from '@/test/factories'

// Capture what the canvas hands React Flow, and drive its callbacks directly.
let rfProps: Record<string, unknown> = {}
const rf = vi.hoisted(() => ({ fitBounds: vi.fn(() => Promise.resolve(true)) }))

vi.mock('@xyflow/react', async (importOriginal) => ({
  // The store applies forwarded changes with the real helpers.
  applyNodeChanges: (await importOriginal<typeof import('@xyflow/react')>()).applyNodeChanges,
  applyEdgeChanges: (await importOriginal<typeof import('@xyflow/react')>()).applyEdgeChanges,
  ReactFlow: (props: Record<string, unknown> & { children?: ReactNode }) => {
    rfProps = props
    return <div data-testid="react-flow">{props.children}</div>
  },
  Background: () => null,
  Controls: () => null,
  Panel: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  BackgroundVariant: { Dots: 'dots' },
  useReactFlow: () => ({ fitBounds: rf.fitBounds }),
}))
vi.mock('@xyflow/react/dist/style.css', () => ({}))

import { RadialCanvas } from '../RadialCanvas'

type DisplayNode = Node<NodeData & { radialRadius: number; radialRoot: boolean }>

const handLayout = () => [
  makeNode({ id: 'r', type: 'router', position: { x: 500, y: 40 } }, { type: 'router' }),
  makeNode({ id: 'a', position: { x: 120, y: 300 } }),
  makeNode({ id: 'b', position: { x: 880, y: 300 } }),
  makeNode({ id: 'pve', type: 'proxmox', position: { x: 600, y: 500 } }, { type: 'proxmox' }),
  makeNode({ id: 'vm', type: 'vm', parentId: 'pve', position: { x: 20, y: 40 } }, { type: 'vm' }),
]
const links = (): Edge<EdgeData>[] => [
  makeEdge('r-a', 'r', 'a'), makeEdge('r-b', 'r', 'b'), makeEdge('a-b', 'a', 'b'), makeEdge('r-pve', 'r', 'pve'),
]

const displayNodes = () => rfProps.nodes as DisplayNode[]
const displayEdges = () => rfProps.edges as Edge<EdgeData & { extra: boolean }>[]

describe('RadialCanvas', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rfProps = {}
    useCanvasStore.setState({
      nodes: handLayout(), edges: links(), hasUnsavedChanges: false, selectedNodeId: null,
      radialView: { ...DEFAULT_RADIAL_VIEW, enabled: true },
    })
  })

  it('draws every device as a circle at a computed position', () => {
    render(<RadialCanvas />)
    const nodes = displayNodes()
    expect(nodes.map((n) => n.id).sort()).toEqual(['a', 'b', 'pve', 'r', 'vm'])
    expect(nodes.every((n) => n.type === 'radial')).toBe(true)
    const root = nodes.find((n) => n.id === 'r')!
    expect(root.data.radialRoot).toBe(true)
    // Centred on the origin: position is the top-left of the circle.
    expect(root.position).toEqual({ x: -root.data.radialRadius, y: -root.data.radialRadius })
  })

  it('dashes links outside the tree and draws a nested VM under its host', () => {
    render(<RadialCanvas />)
    const edges = displayEdges()
    expect(edges.find((e) => e.id === 'a-b')!.data!.extra).toBe(true)
    expect(edges.find((e) => e.id === 'r-a')!.data!.extra).toBe(false)
    expect(edges.find((e) => e.id === 'radial-contain-vm')).toMatchObject({ source: 'pve', target: 'vm' })
  })

  describe('leaves the hand layout untouched', () => {
    it('on render', () => {
      const before = useCanvasStore.getState().nodes
      render(<RadialCanvas />)
      expect(useCanvasStore.getState().nodes).toBe(before)
      expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
    })

    it('ignores the position and size changes React Flow reports for the circles', () => {
      render(<RadialCanvas />)
      const onNodesChange = rfProps.onNodesChange as (c: unknown[]) => void
      act(() => onNodesChange([
        { type: 'position', id: 'a', position: { x: 0, y: 0 } },
        { type: 'dimensions', id: 'a', dimensions: { width: 72, height: 72 } },
      ]))
      const a = useCanvasStore.getState().nodes.find((n) => n.id === 'a')!
      expect(a.position).toEqual({ x: 120, y: 300 })
      expect(a.measured).toBeUndefined()
      expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
    })

    it('still forwards selection and deletion', () => {
      render(<RadialCanvas />)
      const onNodesChange = rfProps.onNodesChange as (c: unknown[]) => void
      act(() => onNodesChange([{ type: 'select', id: 'b', selected: true }]))
      expect(useCanvasStore.getState().nodes.find((n) => n.id === 'b')!.selected).toBe(true)
      act(() => onNodesChange([{ type: 'remove', id: 'b' }]))
      expect(useCanvasStore.getState().nodes.map((n) => n.id)).not.toContain('b')
      // Deleting a node leaves its neighbours alone, and where they were by hand.
      expect(useCanvasStore.getState().nodes.find((n) => n.id === 'a')!.position).toEqual({ x: 120, y: 300 })
    })
  })

  it('shows a status change at once, at the same spot', () => {
    const { rerender } = render(<RadialCanvas />)
    const before = displayNodes().find((n) => n.id === 'a')!
    act(() => useCanvasStore.setState((st) => ({
      nodes: st.nodes.map((n) => (n.id === 'a' ? { ...n, data: { ...n.data, status: 'offline' as const } } : n)),
    })))
    rerender(<RadialCanvas />)
    const after = displayNodes().find((n) => n.id === 'a')!
    expect(after.data.status).toBe('offline')
    expect(after.position).toEqual(before.position)
  })

  it('fits the whole snowflake in view', () => {
    vi.useFakeTimers()
    render(<RadialCanvas />)
    act(() => { vi.runAllTimers() })
    vi.useRealTimers()
    expect(rf.fitBounds).toHaveBeenCalledWith(
      expect.objectContaining({ width: expect.any(Number), height: expect.any(Number) }),
      expect.anything(),
    )
  })

  it('stores spacing and centre as this design\'s radial view', () => {
    useCanvasStore.setState({ selectedNodeId: 'a' })
    render(<RadialCanvas />)
    fireEvent.click(screen.getByRole('button', { name: 'compact' }))
    expect(useCanvasStore.getState().radialView.spacing).toBe('compact')
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /centre on a/i }))
    expect(useCanvasStore.getState().radialView.rootId).toBe('a')
    expect(displayNodes().find((n) => n.id === 'a')!.data.radialRoot).toBe(true)
    expect(screen.getByText(/centre:/i)).toHaveTextContent('Centre: a')
    fireEvent.click(screen.getByRole('button', { name: /auto centre/i }))
    expect(useCanvasStore.getState().radialView.rootId).toBeNull()
  })

  it('names the centre, and offers centring only on a selected device', () => {
    render(<RadialCanvas />)
    expect(screen.getByText(/centre:/i)).toHaveTextContent('Centre: r')
    expect(screen.queryByRole('button', { name: /centre on/i })).toBeNull()
    // The centre is automatic: nothing to go back to.
    expect(screen.queryByRole('button', { name: /auto centre/i })).toBeNull()
    expect(screen.queryByRole('button', { name: /reset positions/i })).toBeNull()
  })

  describe('dragging', () => {
    const circle = (id: string) => displayNodes().find((n) => n.id === id)!
    const dragTo = (id: string, dx: number, dy: number) => {
      const n = circle(id)
      act(() => (rfProps.onNodeDrag as (e: unknown, n: unknown) => void)({}, { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } }))
    }
    const drop = () => act(() => (rfProps.onNodeDragStop as () => void)())

    it('slides a branch along its link and stores the new length on drop', () => {
      useCanvasStore.setState({ radialView: { ...DEFAULT_RADIAL_VIEW, enabled: true, spacing: 'compact' } })
      render(<RadialCanvas />)
      const root = circle('r')
      const before = circle('pve')
      const vmBefore = circle('vm')
      const centre = (n: DisplayNode) => ({ x: n.position.x + n.data.radialRadius, y: n.position.y + n.data.radialRadius })
      const axis = { x: centre(before).x - centre(root).x, y: centre(before).y - centre(root).y }
      const len = Math.hypot(axis.x, axis.y)
      // Pointer moved straight out by 100, plus some sideways drift.
      dragTo('pve', (axis.x / len) * 100 - (axis.y / len) * 40, (axis.y / len) * 100 + (axis.x / len) * 40)
      const during = circle('pve')
      expect(during.position.x - before.position.x).toBeCloseTo((axis.x / len) * 100)
      expect(during.position.y - before.position.y).toBeCloseTo((axis.y / len) * 100)
      // The nested VM rides along.
      expect(circle('vm').position.x - vmBefore.position.x).toBeCloseTo((axis.x / len) * 100)
      drop()
      const stored = useCanvasStore.getState().radialView.lengths.pve
      expect(stored).toBe(Math.round(len + 100))
      expect(useCanvasStore.getState().hasUnsavedChanges).toBe(true)
      // The hand layout is untouched.
      expect(useCanvasStore.getState().nodes.find((n) => n.id === 'pve')!.position).toEqual({ x: 600, y: 500 })
    })

    it('moves a whole island from its centre and stores the offset', () => {
      render(<RadialCanvas />)
      const a = circle('a').position
      dragTo('r', 120, -30)
      expect(circle('a').position.x).toBeCloseTo(a.x + 120)
      expect(circle('a').position.y).toBeCloseTo(a.y - 30)
      drop()
      expect(useCanvasStore.getState().radialView.offsets).toEqual({ r: { x: 120, y: -30 } })
    })

    it('adds to an island already moved', () => {
      useCanvasStore.setState({ radialView: { ...DEFAULT_RADIAL_VIEW, enabled: true, offsets: { r: { x: 10, y: 10 } } } })
      render(<RadialCanvas />)
      dragTo('r', 5, -5)
      drop()
      expect(useCanvasStore.getState().radialView.offsets).toEqual({ r: { x: 15, y: 5 } })
    })

    it('forgets hand placements on Reset positions', () => {
      useCanvasStore.setState({ radialView: { ...DEFAULT_RADIAL_VIEW, enabled: true, lengths: { pve: 400 }, offsets: { r: { x: 9, y: 9 } } } })
      render(<RadialCanvas />)
      fireEvent.click(screen.getByRole('button', { name: /reset positions/i }))
      expect(useCanvasStore.getState().radialView).toMatchObject({ lengths: {}, offsets: {} })
    })

    it('does nothing on a drop without a drag', () => {
      render(<RadialCanvas />)
      drop()
      expect(useCanvasStore.getState().hasUnsavedChanges).toBe(false)
    })
  })

  it('hands double-clicks the original node and edge, not the circle', () => {
    const onNodeDoubleClick = vi.fn()
    const onEdgeDoubleClick = vi.fn()
    render(<RadialCanvas onNodeDoubleClick={onNodeDoubleClick} onEdgeDoubleClick={onEdgeDoubleClick} />)
    const circle = displayNodes().find((n) => n.id === 'a')!
    ;(rfProps.onNodeDoubleClick as (e: unknown, n: unknown) => void)({}, circle)
    expect(onNodeDoubleClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'a', position: { x: 120, y: 300 } }))
    ;(rfProps.onEdgeDoubleClick as (e: unknown, ed: unknown) => void)({}, displayEdges()[0])
    expect(onEdgeDoubleClick).toHaveBeenCalledWith(expect.objectContaining({ id: displayEdges()[0].id, type: 'ethernet' }))
  })
})
