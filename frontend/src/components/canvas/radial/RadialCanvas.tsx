import { useCallback, useEffect, useMemo } from 'react'
import {
  ReactFlow, Background, BackgroundVariant, Controls, Panel, useReactFlow,
  type Edge, type EdgeChange, type Node, type NodeChange,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Crosshair, RotateCcw } from 'lucide-react'
import { useCanvasStore } from '@/stores/canvasStore'
import { useThemeStore } from '@/stores/themeStore'
import { THEMES } from '@/utils/themes'
import { computeRadialLayout, radialBounds, radialTopologyKey } from '@/utils/radialLayout'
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
 * from `computeRadialLayout` on every render and are never written back: the
 * store only ever hears about selection and deletion from here.
 */
export function RadialCanvas({ onNodeDoubleClick, onEdgeDoubleClick }: RadialCanvasProps) {
  const { nodes, edges, onNodesChange, onEdgesChange, setSelectedNode, selectedNodeId, snapshotHistory } = useCanvasStore()
  const { spacing, rootId } = useCanvasStore((s) => s.radialView)
  const setRadialView = useCanvasStore((s) => s.setRadialView)
  const setSpacing = useCallback((value: typeof spacing) => setRadialView({ spacing: value }), [setRadialView])
  const setRootId = useCallback((value: string | null) => setRadialView({ rootId: value }), [setRadialView])
  const theme = THEMES[useThemeStore((s) => s.activeTheme)]
  const { fitBounds } = useReactFlow()

  // Laid out again only when the topology changes: status polling replaces the
  // node array every few seconds and must not cost a layout each time.
  const topology = useMemo(() => radialTopologyKey(nodes, edges), [nodes, edges])
  const layout = useMemo(
    () => computeRadialLayout(nodes, edges, { rootId, spacing }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `topology` stands for nodes and edges
    [topology, rootId, spacing],
  )

  const displayNodes = useMemo<Node<RadialNodeData>[]>(() => {
    const roots = new Set(layout.rootIds)
    return nodes.flatMap((n) => {
      const c = layout.positions.get(n.id)
      if (!c) return []
      const r = layout.radii.get(n.id)!
      return [{
        id: n.id,
        type: 'radial',
        position: { x: c.x - r, y: c.y - r },
        width: r * 2,
        height: r * 2,
        selected: n.selected,
        draggable: false,
        data: { ...n.data, radialRadius: r, radialRoot: roots.has(n.id), radialLabelAngle: layout.labelAngles.get(n.id) ?? Math.PI / 2 },
      }]
    })
  }, [nodes, layout])

  const displayEdges = useMemo<Edge<RadialEdgeData>[]>(() => edges.flatMap((e): Edge<RadialEdgeData>[] => {
    const extra = layout.extraEdgeIds.has(e.id)
    if (!extra && !layout.treeEdgeIds.has(e.id)) return []
    const s = layout.positions.get(e.source)!
    const t = layout.positions.get(e.target)!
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
    const s = layout.positions.get(source)!
    const t = layout.positions.get(target)!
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
  })), [edges, layout])

  // Refit whenever the shape changes (centre, spacing, a node more or less).
  // The layout knows its own extent, so this needs no DOM measurement — and the
  // React Flow store is shared with the free canvas, whose viewport it inherits.
  const bounds = useMemo(() => radialBounds(layout), [layout])
  useEffect(() => {
    if (!bounds) return
    // Same settle delay as the free canvas: the pane has no size on the first frame.
    const id = setTimeout(() => void fitBounds(bounds, { padding: 0.12, duration: 300 }), 60)
    return () => clearTimeout(id)
    // Not on every layout change: an edit that keeps the shape must not move the view.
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

  const original = useCallback((id: string) => nodes.find((n) => n.id === id), [nodes])

  const selectedIsRoot = selectedNodeId != null && layout.rootIds.includes(selectedNodeId)
  const canCentre = selectedNodeId != null && layout.positions.has(selectedNodeId) && !selectedIsRoot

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
        onBeforeDelete={async () => { snapshotHistory(); return true }}
        deleteKeyCode={['Backspace', 'Delete']}
        nodesDraggable={false}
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
                onClick={() => setSpacing(s)}
                aria-pressed={spacing === s}
                className={`px-2 py-1 rounded capitalize cursor-pointer ${spacing === s ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              >
                {s}
              </button>
            ))}
            <div className="w-px h-4 bg-border mx-1" />
            <button
              type="button"
              onClick={() => selectedNodeId && setRootId(selectedNodeId)}
              disabled={!canCentre}
              title="Put the selected device at the centre"
              className="flex items-center gap-1 px-2 py-1 rounded cursor-pointer text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-default"
            >
              <Crosshair size={12} /> Centre here
            </button>
            <button
              type="button"
              onClick={() => setRootId(null)}
              disabled={rootId == null}
              title="Let the layout pick the centre"
              className="flex items-center gap-1 px-2 py-1 rounded cursor-pointer text-muted-foreground hover:text-foreground disabled:opacity-40 disabled:cursor-default"
            >
              <RotateCcw size={12} /> Auto
            </button>
          </div>
        </Panel>
      </ReactFlow>
    </div>
  )
}
