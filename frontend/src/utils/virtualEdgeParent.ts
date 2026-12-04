import type { NodeData } from '@/types'

export type NodeType = NodeData['type']

export const CONTAINER_MODE_TYPES = new Set<NodeType>(['proxmox', 'vm', 'lxc', 'docker_host'])
const DOCKER_CONTAINER_PARENT_TYPES = new Set<NodeType>(['docker_host', 'lxc', 'vm', 'proxmox'])

export interface VirtualEdgeEndpoint {
  id: string
  type: NodeType
}

export interface ParentAssignment {
  childId: string
  parentId: string
}

export function getValidParentTypes(childType: NodeType): NodeType[] {
  if (childType === 'lxc' || childType === 'vm') {
    return ['proxmox', 'vm', 'lxc', 'docker_host']
  }
  if (childType === 'docker_container') {
    return ['docker_host', 'lxc', 'vm', 'proxmox']
  }
  return []
}

/** Can `parent` hold a child of `childType`?
 *
 *  A visual group and a zone (`groupRect`) hold any device type — the type
 *  rules above only govern virtual (container) nesting, so they'd wrongly
 *  reject a grouped or zoned node and drop it out of its group or zone on the
 *  next edit (#629). Groups and zones themselves are excluded as children,
 *  matching what the drag-onto-a-group and drag-onto-a-zone paths accept.
 */
export function isValidParentNode(
  childType: NodeType,
  parent: { type: NodeType; container_mode?: boolean },
): boolean {
  if (parent.type === 'group' || parent.type === 'groupRect') {
    return childType !== 'group' && childType !== 'groupRect'
  }
  return getValidParentTypes(childType).includes(parent.type) || parent.container_mode === true
}

export function resolveVirtualEdgeParent(
  source: VirtualEdgeEndpoint,
  target: VirtualEdgeEndpoint,
): ParentAssignment | null {
  const { type: srcType, id: srcId } = source
  const { type: tgtType, id: tgtId } = target

  if ((srcType === 'lxc' || srcType === 'vm') && CONTAINER_MODE_TYPES.has(tgtType)) {
    return { childId: srcId, parentId: tgtId }
  }
  if (CONTAINER_MODE_TYPES.has(srcType) && (tgtType === 'lxc' || tgtType === 'vm')) {
    return { childId: tgtId, parentId: srcId }
  }
  if (srcType === 'docker_container' && DOCKER_CONTAINER_PARENT_TYPES.has(tgtType)) {
    return { childId: srcId, parentId: tgtId }
  }
  if (tgtType === 'docker_container' && DOCKER_CONTAINER_PARENT_TYPES.has(srcType)) {
    return { childId: tgtId, parentId: srcId }
  }
  return null
}
