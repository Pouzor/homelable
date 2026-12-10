import type { Edge, Node } from '@xyflow/react'
import type { EdgeData, NodeData } from '@/types'

/** What else changes on the canvas when the node modal saves `data` onto `node`. */
export interface NodeEditEffects {
  /** container_mode really flipped: re-run the absolute/relative child conversion. */
  containerMode?: boolean
  /** The virtual edge to the old parent, to delete. */
  removeEdgeId?: string
  /** A virtual edge child → new parent, to draw. */
  connectToParent?: { source: string; sourceHandle: 'top'; target: string; targetHandle: 'bottom'; type: 'virtual' }
}

const GUEST_TYPES = new Set(['lxc', 'vm', 'docker_container'])

export function nodeEditEffects(
  node: Node<NodeData> | undefined,
  data: Partial<NodeData>,
  nodes: Node<NodeData>[],
  edges: Edge<EdgeData>[],
): NodeEditEffects {
  if (!node) return {}
  const effects: NodeEditEffects = {}
  // The modal always sends container_mode: only a real toggle may move children,
  // or every edit re-converts and piles nested nodes in a corner.
  if (typeof data.container_mode === 'boolean' && data.container_mode !== !!node.data.container_mode) {
    effects.containerMode = data.container_mode
  }

  const type = data.type ?? node.data.type
  if (!GUEST_TYPES.has(type) || !('parent_id' in data)) return effects
  const oldParent = node.data.parent_id ?? null
  const newParent = data.parent_id ?? null
  if (oldParent === newParent) return effects

  if (oldParent) {
    effects.removeEdgeId = edges.find((e) =>
      e.data?.type === 'virtual'
      && ((e.source === node.id && e.target === oldParent) || (e.source === oldParent && e.target === node.id)),
    )?.id
  }
  // A container parent shows the containment itself: no edge.
  if (newParent && !nodes.find((n) => n.id === newParent)?.data.container_mode) {
    effects.connectToParent = { source: node.id, sourceHandle: 'top', target: newParent, targetHandle: 'bottom', type: 'virtual' }
  }
  return effects
}
