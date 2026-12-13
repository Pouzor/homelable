import { useMemo } from 'react'
import { NodeResizer, type NodeProps, type Node } from '@xyflow/react'
import { useCanvasStore } from '@/stores/canvasStore'
import { canvasTypesKey, moveLegendRow, parseCanvasTypesKey, resolveLegend } from '@/utils/legend'
import { LegendView } from './LegendView'
import type { NodeData } from '@/types'

export function LegendNode({ id, data, selected }: NodeProps<Node<NodeData>>) {
  const setEditingLegendId = useCanvasStore((s) => s.setEditingLegendId)
  const updateNode = useCanvasStore((s) => s.updateNode)
  const snapshotHistory = useCanvasStore((s) => s.snapshotHistory)
  const typesKey = useCanvasStore((s) => canvasTypesKey(s.nodes, s.edges))
  const types = useMemo(() => parseCanvasTypesKey(typesKey), [typesKey])
  const config = useMemo(() => data.legend ?? {}, [data.legend])
  const legend = useMemo(() => resolveLegend(types, config), [types, config])

  // Rows are sortable only once the legend is selected: until then a drag
  // anywhere on it moves the whole box, like any other node.
  const sortable = !!selected

  const onMove = (key: string, column: number, index: number) => {
    const next = moveLegendRow(config, types, key, column, index)
    if (next === config) return
    snapshotHistory()
    updateNode(id, { legend: next })
  }

  return (
    <>
      <NodeResizer
        isVisible={selected}
        minWidth={120}
        minHeight={60}
        handleStyle={{ width: 8, height: 8, borderRadius: 2, background: '#00d4ff', border: '1px solid #0d1117' }}
        lineStyle={{ borderColor: 'transparent' }}
      />
      <LegendView
        legend={legend}
        sortable={sortable}
        onMove={onMove}
        rowsClassName={sortable ? 'nodrag nowheel' : 'nowheel'}
        selected={selected}
        onDoubleClick={(e) => {
          e.stopPropagation()
          setEditingLegendId(id)
        }}
      />
    </>
  )
}
