import { useState } from 'react'
import { useSwatchColors } from './useSwatchColors'
import { NODE_TYPE_DEFAULT_ICONS } from '@/utils/nodeIcons'
import type { LegendRow, ResolvedLegend } from '@/utils/legend'
import type { NodeType } from '@/types'

/** Where a dragged row would land: before `index` in `column`. */
interface DropTarget {
  column: number
  index: number
}

export const LEGEND_ROW_MIME = 'application/x-homelable-legend-row'

/** The swatch a row draws: the type's icon for a node, a stroke for a link. */
export function LegendSwatch({ kind, type }: { kind: LegendRow['kind']; type: string }) {
  const swatch = useSwatchColors()
  return kind === 'node'
    ? <NodeSwatch type={type} colors={swatch.node(type)} bg={swatch.theme.colors.nodeIconBackground} />
    : <EdgeSwatch {...swatch.edge(type)} />
}

interface LegendViewProps {
  legend: ResolvedLegend
  /** Rows can be dragged to another place; `onMove` gets indexes as drawn before the move. */
  sortable?: boolean
  onMove?: (key: string, column: number, index: number) => void
  /** Test-id prefix, so the canvas node and the modal preview stay apart in a query. */
  testIdPrefix?: string
  /** Extra class on the scrolling row area — the canvas node marks it `nodrag nowheel`. */
  rowsClassName?: string
  selected?: boolean
  onDoubleClick?: (e: React.MouseEvent) => void
  style?: React.CSSProperties
}

/**
 * A legend as drawn: title, then its rows in columns. Shared by the canvas
 * node and the editor's live preview, so the two cannot drift apart.
 */
export function LegendView({
  legend,
  sortable = false,
  onMove,
  testIdPrefix = 'legend',
  rowsClassName,
  selected = false,
  onDoubleClick,
  style,
}: LegendViewProps) {
  const swatch = useSwatchColors()
  const colors = swatch.theme.colors
  const [dragKey, setDragKey] = useState<string | null>(null)
  const [drop, setDrop] = useState<DropTarget | null>(null)

  const endDrag = () => {
    setDragKey(null)
    setDrop(null)
  }

  const commitDrop = (target: DropTarget) => {
    const key = dragKey
    endDrag()
    if (key) onMove?.(key, target.column, target.index)
  }

  const rowDragOver = (e: React.DragEvent, column: number, index: number) => {
    if (!dragKey) return
    e.preventDefault()
    e.stopPropagation()
    const rect = e.currentTarget.getBoundingClientRect()
    const after = e.clientY > rect.top + rect.height / 2
    const target = { column, index: after ? index + 1 : index }
    if (drop?.column !== target.column || drop.index !== target.index) setDrop(target)
  }

  const columnDragOver = (e: React.DragEvent, column: number, length: number) => {
    if (!dragKey) return
    e.preventDefault()
    if (drop?.column !== column || drop.index !== length) setDrop({ column, index: length })
  }

  const indicator = (
    <div aria-hidden style={{ height: 2, borderRadius: 1, background: colors.edgeSelectedColor, margin: '1px 0' }} />
  )

  const renderRow = (row: LegendRow, column: number, index: number) => (
    <div key={row.key}>
      {drop && dragKey && drop.column === column && drop.index === index && indicator}
      <div
        data-testid={`${testIdPrefix}-row-${row.key}`}
        draggable={sortable}
        onDragStart={(e) => {
          e.stopPropagation()
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData(LEGEND_ROW_MIME, row.key)
          setDragKey(row.key)
        }}
        onDragEnd={endDrag}
        onDragOver={(e) => rowDragOver(e, column, index)}
        onDrop={(e) => {
          e.preventDefault()
          e.stopPropagation()
          if (drop) commitDrop(drop)
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '3px 4px',
          borderRadius: 4,
          cursor: sortable ? 'grab' : 'inherit',
          opacity: dragKey === row.key ? 0.4 : 1,
        }}
      >
        {row.kind === 'node'
          ? <NodeSwatch type={row.type} colors={swatch.node(row.type)} bg={colors.nodeIconBackground} />
          : <EdgeSwatch {...swatch.edge(row.type)} />}
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{row.label}</span>
      </div>
    </div>
  )

  const empty = legend.columns.every((c) => c.length === 0)

  return (
    <div
      data-testid={`${testIdPrefix}-node`}
      onDoubleClick={onDoubleClick}
      style={{
        width: '100%',
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        padding: 10,
        boxSizing: 'border-box',
        background: colors.nodeCardBackground,
        border: `1px solid ${swatch.node('legend').border}`,
        boxShadow: selected ? '0 0 0 1px #00d4ff, 0 0 8px #00d4ff44' : 'none',
        borderRadius: 8,
        color: colors.nodeLabelColor,
        fontSize: 12,
        textAlign: 'left',
        userSelect: 'none',
        ...style,
      }}
    >
      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 6 }}>{legend.title}</div>
      {empty ? (
        <div style={{ color: colors.nodeSubtextColor, fontStyle: 'italic' }}>
          Nothing to list yet — double-click to add rows.
        </div>
      ) : (
        <div
          className={rowsClassName}
          style={{
            flex: 1,
            minHeight: 0,
            overflow: 'auto',
            display: 'grid',
            gridTemplateColumns: `repeat(${legend.columns.length}, minmax(0, 1fr))`,
            columnGap: 12,
            alignItems: 'start',
          }}
        >
          {legend.columns.map((rows, column) => (
            <div
              key={column}
              data-testid={`${testIdPrefix}-column-${column}`}
              onDragOver={(e) => columnDragOver(e, column, rows.length)}
              onDrop={(e) => {
                e.preventDefault()
                commitDrop(drop ?? { column, index: rows.length })
              }}
              style={{ minHeight: '100%', minWidth: 0, paddingBottom: dragKey ? 12 : 0 }}
            >
              {rows.map((row, index) => renderRow(row, column, index))}
              {drop && dragKey && drop.column === column && drop.index === rows.length && indicator}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function NodeSwatch({ type, colors, bg }: { type: string; colors: { border: string; icon: string }; bg: string }) {
  const Icon = NODE_TYPE_DEFAULT_ICONS[type as NodeType] ?? NODE_TYPE_DEFAULT_ICONS.generic
  return (
    <span
      aria-hidden
      style={{
        flexShrink: 0,
        width: 22,
        height: 22,
        borderRadius: 5,
        border: `1.5px solid ${colors.border}`,
        background: bg,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <Icon size={13} color={colors.icon} />
    </span>
  )
}

function EdgeSwatch({ color, width, dash }: { color: string; width: number; dash?: string }) {
  return (
    <svg aria-hidden width={22} height={22} viewBox="0 0 22 22" style={{ flexShrink: 0 }}>
      <line x1={1} y1={11} x2={21} y2={11} stroke={color} strokeWidth={width} strokeDasharray={dash} strokeLinecap="round" />
    </svg>
  )
}
