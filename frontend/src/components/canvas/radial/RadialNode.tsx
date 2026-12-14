import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import { Circle } from 'lucide-react'
import type { NodeData } from '@/types'
import { NodeIcon } from '@/components/ui/NodeIcon'
import { NODE_TYPE_DEFAULT_ICONS } from '@/utils/nodeIcons'
import { resolveNodeColors } from '@/utils/nodeColors'
import { useThemeStore } from '@/stores/themeStore'
import { useCanvasStore } from '@/stores/canvasStore'
import { THEMES } from '@/utils/themes'
import { maskIp, primaryIp } from '@/utils/maskIp'

export type RadialNodeData = NodeData & {
  /** Circle radius, px. */
  radialRadius: number
  /** Centre of its island. */
  radialRoot: boolean
  /** Direction of the label from the centre, radians (see `labelAngles`). */
  radialLabelAngle: number
}

// Both handles sit at the centre: the edge draws its own line from circle edge
// to circle edge, React Flow only needs somewhere to anchor it.
const CENTRE_HANDLE = {
  top: '50%', left: '50%', transform: 'translate(-50%, -50%)',
  width: 1, height: 1, minWidth: 0, minHeight: 0, opacity: 0, border: 0, pointerEvents: 'none' as const,
}

export function RadialNode({ data, selected }: NodeProps<Node<RadialNodeData>>) {
  const activeTheme = useThemeStore((s) => s.activeTheme)
  const hideIp = useCanvasStore((s) => s.hideIp)
  const theme = THEMES[activeTheme]
  const colors = resolveNodeColors(data, activeTheme)
  const statusColor = theme.colors.statusColors[data.status] ?? theme.colors.statusColors.unknown
  const r = data.radialRadius
  const typeIcon = NODE_TYPE_DEFAULT_ICONS[data.type] ?? Circle
  const ip = data.ip ? primaryIp(data.ip) : null
  const ring = data.radialRoot ? 3 : 2
  // Label box anchored on the rim at the label angle, with the side of the box
  // that faces the circle touching it: below → hangs down, right → starts at the rim…
  const cos = Math.cos(data.radialLabelAngle)
  const sin = Math.sin(data.radialLabelAngle)
  const labelDistance = r + 6
  const labelStyle = {
    left: r + cos * labelDistance,
    top: r + sin * labelDistance,
    transform: `translate(${((cos - 1) / 2) * 100}%, ${((sin - 1) / 2) * 100}%)`,
    alignItems: cos > 0.35 ? 'flex-start' : cos < -0.35 ? 'flex-end' : 'center',
  } as const

  return (
    <div className="relative" style={{ width: r * 2, height: r * 2 }}>
      <Handle type="target" position={Position.Top} style={CENTRE_HANDLE} isConnectable={false} />
      <Handle type="source" position={Position.Bottom} style={CENTRE_HANDLE} isConnectable={false} />
      <div
        className="absolute inset-0 flex items-center justify-center rounded-full transition-shadow"
        style={{
          background: colors.background,
          border: `${ring}px solid ${statusColor}`,
          boxShadow: selected
            ? `0 0 0 3px ${colors.border}, 0 0 14px ${colors.border}66`
            : data.status === 'online' ? `0 0 10px ${statusColor}33` : 'none',
          opacity: data.status === 'offline' ? 0.6 : 1,
          color: colors.icon,
        }}
        title={data.status}
      >
        <NodeIcon typeIcon={typeIcon} customIconKey={data.custom_icon} size={Math.round(r * 0.75)} />
      </div>
      {/* Text sits outside the circle without widening the node, so the layout's
          circle is the node's whole footprint. */}
      <div
        className="absolute flex flex-col pointer-events-none whitespace-nowrap"
        style={{ ...labelStyle, maxWidth: 150 }}
      >
        <div
          className="text-xs font-medium leading-tight truncate max-w-full"
          style={{ color: theme.colors.nodeLabelColor }}
        >
          {data.label}
        </div>
        {ip && (
          <div className="font-mono text-[10px] truncate max-w-full" style={{ color: theme.colors.nodeSubtextColor }}>
            {hideIp ? maskIp(ip) : ip}
          </div>
        )}
      </div>
    </div>
  )
}
