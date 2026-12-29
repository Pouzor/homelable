import type { Node } from '@xyflow/react'
import type { NodeData } from '@/types'

/**
 * Absolute canvas position of a node. React Flow stores a parented node's
 * position relative to its parent, so walk the parentId chain and sum.
 *
 * Only `parentId` counts: a `data.parent_id` without it is a logical link (a VM
 * on a host outside container_mode), whose position is already absolute.
 * `seen` guards against a corrupted cycle in the hierarchy.
 */
export function absolutePosition(
  n: Node<NodeData>,
  byId: Map<string, Node<NodeData>>,
): { x: number; y: number } {
  let x = n.position.x
  let y = n.position.y
  const seen = new Set<string>([n.id])
  let parentId = n.parentId
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parent = byId.get(parentId)
    if (!parent) break
    x += parent.position.x
    y += parent.position.y
    parentId = parent.parentId
  }
  return { x, y }
}
