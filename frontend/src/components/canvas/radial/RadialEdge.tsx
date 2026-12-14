import { BaseEdge, type Edge, type EdgeProps } from '@xyflow/react'
import type { EdgeData } from '@/types'
import { useThemeStore } from '@/stores/themeStore'
import { THEMES } from '@/utils/themes'
import { radialEdgePath } from '@/utils/radialLayout'

export type RadialEdgeData = EdgeData & {
  /** Circle centres and radii of both ends, from the layout. */
  sx: number; sy: number; sr: number
  tx: number; ty: number; tr: number
  /** Outside the spanning tree: drawn dashed, with no say in the placement. */
  extra: boolean
}

export function RadialEdge({ id, data, selected, style }: EdgeProps<Edge<RadialEdgeData>>) {
  const activeTheme = useThemeStore((s) => s.activeTheme)
  if (!data) return null
  const theme = THEMES[activeTheme]
  const colour = selected
    ? theme.colors.edgeSelectedColor
    : data.custom_color ?? theme.colors.edgeColors[data.type] ?? theme.colors.edgeColors.ethernet
  return (
    <BaseEdge
      id={id}
      path={radialEdgePath(data)}
      interactionWidth={14}
      style={{
        ...style,
        stroke: colour,
        strokeWidth: data.extra ? 1.25 : 2,
        strokeDasharray: data.extra ? '5 5' : undefined,
        opacity: data.extra ? 0.7 : 1,
      }}
    />
  )
}
