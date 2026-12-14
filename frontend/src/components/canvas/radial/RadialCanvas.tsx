import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ReactFlow, Background, BackgroundVariant, Controls, Panel, useReactFlow,
  type Edge, type EdgeChange, type Node, type NodeChange,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Crosshair, RotateCcw, Undo2 } from 'lucide-react'
import { useCanvasStore } from '@/stores/canvasStore'
import { useThemeStore } from '@/stores/themeStore'
import { THEMES } from '@/utils/themes'
import { computeRadialLayout, radialBounds, radialDrag, radialTopologyKey, type RadialDrag } from '@/utils/radialLayout'
import { hasHandPlacement } from '@/utils/radialView'
import type { EdgeData, NodeData } from '@/types'
import { RadialNode, type RadialNodeData } from './RadialNode'
import { RadialEdge, type RadialEdgeData } from './RadialEdge'

const nodeTypes = { radial: RadialNode }
const edgeTypes = { radial: RadialEdge }

interface RadialCanvasProps {
  onNodeDoubleClick?: (node: Node<NodeData>) => void
  onEdgeDoubleClick?: (edge: Edge<EdgeData>) => void
}

/**
 * The network canvas drawn as a radial snowflake of circles. Positions come
 * from `computeRadialLayout` and are never written to the nodes: the store
 * only hears about selection and deletion from here.
 *
 * Dragging moves things within the radial rules (`radialDrag`): a branch
 * slides along its link, an island's centre moves the whole island. The drop
 * is stored in this design's radial view, never as a node position.
 */
export function RadialCanvas({ onNodeDoubleClick, onEdgeDoubleClick }: RadialCanvasProps) {
  const { nodes, edges, onNodesChange, onEdgesChange, setSelectedNode, selectedNodeId, snapshotHistory } = useCanvasStore()
  const radialView = useCanvasStore((s) => s.radialView)
  const { spacing, rootId, lengths, offsets } = radialView
  const setRadialView = useCanvasStore((s) => s.setRadialView)
  const theme = THEMES[useThemeStore((s) => s.activeTheme)]
  const { fitBounds } = useReactFlow()
  const [drag, setDrag] = useState<RadialDrag | null>(null)

  // Laid out again only when the topology or the radial settings change:
  // status polling replaces the node array every few seconds and must not
  // cost a layout each time.
  const topology = useMemo(() => radialTopologyKey(nodes, edges), [nodes, edges])
  const layout = useMemo(
    () => computeRadialLayout(nodes, edges, { rootId, spacing, lengths, offsets }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `topology` stands for nodes and edges
    [topology, rootId, spacing, lengths, offsets],
  )

  // The layout, with the branch being dragged shifted rigidly under the pointer.
  // Its siblings make room on drop, when the layout runs with the new length.
  const positions = useMemo(() => {
    if (!drag) return layout.positions
    const moved = new Map(layout.positions)
    for (const id of drag.ids) {
      const p = layout.positions.get(id)!
      moved.set(id, { x: p.x + drag.dx, y: p.y + drag.dy })
    }
    return moved
  }, [layout, drag])

  const displayNodes = useMemo<Node<RadialNodeData>[]>(() => {
    const roots = new Set(layout.rootIds)
    return nodes.flatMap((n) => {
      const c = positions.get(n.id)
      if (!c) return []
      const r = layout.radii.get(n.id)!
      return [{
        id: n.id,
        type: 'radial',
        position: { x: c.x - r, y: c.y - r },
        width: r * 2,
        height: r * 2,
        selected: n.selected,
        data: { ...n.data, radialRadius: r, radialRoot: roots.has(n.id), radialLabelAngle: layout.labelAngles.get(n.id) ?? Math.PI / 2 },
      }]
    })
  }, [nodes, layout, positions])

  const displayEdges = useMemo<Edge<RadialEdgeData>[]>(() => edges.flatMap((e): Edge<RadialEdgeData>[] => {
    const extra = layout.extraEdgeIds.has(e.id)
    if (!extra && !layout.treeEdgeIds.has(e.id)) return []
    const s = positions.get(e.source)!
    const t = positions.get(e.target)!
    return [{
      id: e.id,
      source: e.source,
      target: e.target,
      type: 'radial',
      selected: e.selected,
      data: {
        ...(e.data ?? {}),
        type: e.data?.type ?? 'ethernet',
        sx: s.x, sy: s.y, sr: layout.radii.get(e.source)!,
        tx: t.x, ty: t.y, tr: layout.radii.get(e.target)!,
        extra,
      } as RadialEdgeData,
    }]
  }).concat(layout.containmentLinks.map(({ source, target }): Edge<RadialEdgeData> => {
    // A VM inside its Proxmox host: no edge in the data, drawn as a virtual link.
    const s = positions.get(source)!
    const t = positions.get(target)!
    return {
      id: `radial-contain-${target}`,
      source,
      target,
      type: 'radial',
      selectable: false,
      deletable: false,
      data: {
        type: 'virtual',
        sx: s.x, sy: s.y, sr: layout.radii.get(source)!,
        tx: t.x, ty: t.y, tr: layout.radii.get(target)!,
        extra: false,
      } as RadialEdgeData,
    }
  })), [edges, layout, positions])

  // Refit whenever the shape changes (centre, spacing, a node more or less).
  // The layout knows its own extent, so this needs no DOM measurement — and the
  // React Flow store is shared with the free canvas, whose viewport it inherits.
  // Not after a drag: the user is placing things where they look.
  const bounds = useMemo(() => radialBounds(layout), [layout])
  useEffect(() => {
    if (!bounds) return
    // Same settle delay as the free canvas: the pane has no size on the first frame.
    const id = setTimeout(() => void fitBounds(bounds, { padding: 0.12, duration: 300 }), 60)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitBounds, rootId, spacing, displayNodes.length])

  // Only selection and deletion reach the store: positions and measured sizes
  // here are the radial view's own and must not leak into the free canvas.
  const handleNodesChange = useCallback((changes: NodeChange<Node<RadialNodeData>>[]) => {
    const kept = changes.filter((c) => c.type === 'select' || c.type === 'remove') as NodeChange<Node<NodeData>>[]
    if (kept.length) onNodesChange(kept)
  }, [onNodesChange])

  const handleEdgesChange = useCallback((changes: EdgeChange<Edge<RadialEdgeData>>[]) => {
    const kept = changes.filter((c) => c.type === 'select' || c.type === 'remove') as EdgeChange<Edge<EdgeData>>[]
    if (kept.length) onEdgesChange(kept)
  }, [onEdgesChange])

  const handleNodeDrag = useCallback((_: unknown, node: Node<RadialNodeData>) => {
    const r = node.data.radialRadius
    setDrag(radialDrag(layout, node.id, { x: node.position.x + r, y: node.position.y + r }))
  }, [layout])

  const handleNodeDragStop = useCallback(() => {
    if (!drag) return
    const c = drag.commit
    if (c.kind === 'length') {
      setRadialView({ lengths: { ...lengths, [c.id]: Math.round(c.length) } })
    } else {
      const was = offsets[c.rootId] ?? { x: 0, y: 0 }
      setRadialView({ offsets: { ...offsets, [c.rootId]: { x: Math.round(was.x + c.dx), y: Math.round(was.y + c.dy) } } })
    }
    setDrag(null)
  }, [drag, lengths, offsets, setRadialView])

  const original = useCallback((id: string) => nodes.find((n) => n.id === id), [nodes])

  // The centre on screen: the chosen one, else the main island's automatic pick.
  const centreId = rootId && layout.positions.has(rootId) ? rootId : layout.rootIds[0] ?? null
  const centreLabel = centreId ? original(centreId)?.data.label : null
  const selected = selectedNodeId && layout.positions.has(selectedNodeId) && !layout.rootIds.includes(selectedNodeId)
    ? original(selectedNodeId)
    : undefined

  const buttonClass = 'flex items-center gap-1 px-2 py-1 rounded cursor-pointer text-muted-foreground hover:text-foreground'

  return (
    <div className="w-full h-full" style={{ background: theme.colors.canvasBackground }}>
      <ReactFlow
        nodes={displayNodes}
        edges={displayEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        onNodeClick={(_, n) => setSelectedNode(n.id)}
        onPaneClick={() => setSelectedNode(null)}
        onNodeDoubleClick={(_, n) => { const o = original(n.id); if (o) onNodeDoubleClick?.(o) }}
        onEdgeDoubleClick={(_, e) => { const o = edges.find((x) => x.id === e.id); if (o) onEdgeDoubleClick?.(o) }}
        onNodeDrag={handleNodeDrag}
        onNodeDragStop={handleNodeDragStop}
        onBeforeDelete={async () => { snapshotHistory(); return true }}
        deleteKeyCode={['Backspace', 'Delete']}
        nodesConnectable={false}
        minZoom={0.1}
        maxZoom={2.5}
        colorMode={theme.colors.reactFlowColorMode}
      >
        <Background variant={BackgroundVariant.Dots} gap={16} size={1} color={theme.colors.canvasDotColor} />
        <Controls showInteractive={false} />
        <Panel position="top-left">
          <div className="flex items-center gap-1 rounded-md border border-border bg-popover/90 p-1 text-xs shadow-sm">
            {(['symmetric', 'compact'] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setRadialView({ spacing: s })}
                aria-pressed={spacing === s}
                className={`px-2 py-1 rounded capitalize cursor-pointer ${spacing === s ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              >
                {s}
              </button>
            ))}
            <div className="w-px h-4 bg-border mx-1" />
            <span className="px-1 text-muted-foreground" title="The device the snowflake grows from">
              Centre: <span className="text-foreground">{centreLabel ?? '—'}</span>
            </span>
            {selected && (
              <button
                type="button"
                onClick={() => setRadialView({ rootId: selected.id })}
                title="Grow the snowflake from the selected device"
                className={buttonClass}
              >
                <Crosshair size={12} /> Centre on <span className="max-w-32 truncate">{selected.data.label}</span>
              </button>
            )}
            {rootId != null && (
              <button
                type="button"
                onClick={() => setRadialView({ rootId: null })}
                title="Let the layout pick the centre (the ISP or router, else the busiest device)"
                className={buttonClass}
              >
                <RotateCcw size={12} /> Auto centre
              </button>
            )}
            {hasHandPlacement(radialView) && (
              <>
                <div className="w-px h-4 bg-border mx-1" />
                <button
                  type="button"
                  onClick={() => setRadialView({ lengths: {}, offsets: {} })}
                  title="Forget the branches and islands moved by hand"
                  className={buttonClass}
                >
                  <Undo2 size={12} /> Reset positions
                </button>
              </>
            )}
          </div>
        </Panel>
      </ReactFlow>
    </div>
  )
}
