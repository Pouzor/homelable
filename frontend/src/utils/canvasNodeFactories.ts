import type { Node, XYPosition } from '@xyflow/react'
import type { GroupRectFormData } from '@/components/modals/GroupRectModal'
import type { TextFormData } from '@/components/modals/TextModal'
import type { LegendConfig, NodeData } from '@/types'
import { LEGEND_SIZE } from '@/utils/legend'
import { themeLabelColor } from '@/utils/nodeColors'
import { useThemeStore } from '@/stores/themeStore'

type Colors = NonNullable<NodeData['custom_colors']>
/** Where to put a box of this size: the viewport centre, in the app. */
export type Center = (width?: number, height?: number) => XYPosition

export const ZONE_SIZE = { width: 360, height: 240 }
export const TEXT_SIZE = { width: 200, height: 60 }
export const CONTAINER_SIZE = { width: 300, height: 200 }

function zoneColors(data: GroupRectFormData): Colors {
  // The style's own colour is not a choice: leave it unset so the zone keeps
  // following the canvas style, and clear one that was stored before (#717).
  const themeText = themeLabelColor(useThemeStore.getState().activeTheme)
  return {
    border: data.border_color,
    border_style: data.border_style,
    border_width: data.border_width,
    background: data.background_color,
    text_color: data.text_color === themeText ? undefined : data.text_color,
    text_position: data.text_position,
    text_size: data.text_size,
    label_position: data.label_position,
    font: data.font,
    z_order: data.z_order,
  }
}

function textColors(data: TextFormData): Colors {
  const themeText = themeLabelColor(useThemeStore.getState().activeTheme)
  return {
    border: data.border_color,
    border_style: data.border_style,
    border_width: data.border_width,
    background: data.background_color,
    text_color: data.text_color === themeText ? undefined : data.text_color,
    text_size: data.text_size,
    font: data.font,
  }
}

/** A zone sits below the nodes it frames: its z-index is offset from the chosen order. */
export function zoneZIndex(zOrder: number): number {
  return zOrder - 10
}

export function buildZoneNode(id: string, data: GroupRectFormData, position: XYPosition): Node<NodeData> {
  return {
    id,
    type: 'groupRect',
    position,
    data: {
      label: data.label,
      description: data.description,
      type: 'groupRect',
      status: 'unknown',
      services: [],
      custom_colors: zoneColors(data),
    },
    ...ZONE_SIZE,
    zIndex: zoneZIndex(data.z_order),
  }
}

/** The edit applied to an existing zone; colours it does not set are kept. */
export function zoneUpdate(data: GroupRectFormData, existing?: NodeData['custom_colors']): Partial<NodeData> {
  return {
    label: data.label,
    description: data.description,
    custom_colors: { ...existing, ...zoneColors(data) },
  }
}

export function buildTextNode(id: string, data: TextFormData, position: XYPosition): Node<NodeData> {
  return {
    id,
    type: 'text',
    position,
    // The text lives in `label`: the API persists top-level node fields only.
    data: {
      label: data.text,
      type: 'text',
      status: 'unknown',
      services: [],
      custom_colors: textColors(data),
    },
    ...TEXT_SIZE,
  }
}

export function buildLegendNode(id: string, legend: LegendConfig, position: XYPosition): Node<NodeData> {
  return {
    id,
    type: 'legend',
    position,
    data: {
      label: legend.title?.trim() || 'Legend',
      type: 'legend',
      status: 'unknown',
      services: [],
      legend,
    },
    ...LEGEND_SIZE,
  }
}

/** The edit applied to an existing legend; the title doubles as the node's label. */
export function legendUpdate(legend: LegendConfig): Partial<NodeData> {
  return { label: legend.title?.trim() || 'Legend', legend }
}

/** The edit applied to an existing text; clears a `text_content` older builds wrote. */
export function textUpdate(data: TextFormData, existing?: NodeData['custom_colors']): Partial<NodeData> {
  return {
    label: data.text,
    text_content: undefined,
    custom_colors: { ...existing, ...textColors(data) },
  }
}

/**
 * A node added from the modal. Nested in its parent only when that parent is a
 * container, a group or a zone — the same condition as the store's addNode,
 * which decides parentId/extent: the position is then seeded near the parent's
 * corner, otherwise at `center`.
 */
export function buildAddedNode(
  id: string,
  data: Partial<NodeData>,
  parent: Node<NodeData> | null | undefined,
  center: Center,
): Node<NodeData> {
  const isContainer = data.container_mode === true
  const nests = !!parent && (
    !!parent.data.container_mode
    || parent.data.type === 'group'
    || parent.data.type === 'groupRect'
  )
  const position = nests && parent
    ? { x: parent.position.x + 20, y: parent.position.y + 50 }
    : isContainer ? center(CONTAINER_SIZE.width, CONTAINER_SIZE.height) : center(0, 0)
  return {
    id,
    type: data.type ?? 'generic',
    position,
    data: { status: 'unknown', services: [], ...data } as NodeData,
    ...(isContainer ? CONTAINER_SIZE : {}),
  }
}
