import { describe, it, expect } from 'vitest'
import type { Node } from '@xyflow/react'
import { absolutePosition } from '@/utils/absolutePosition'
import { makeNode } from '@/test/factories'
import type { NodeData } from '@/types'

const at = (id: string, x: number, y: number, patch: Partial<Node<NodeData>> = {}): Node<NodeData> => ({
  ...makeNode(id),
  position: { x, y },
  ...patch,
})

const resolve = (id: string, nodes: Node<NodeData>[]) => {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  return absolutePosition(byId.get(id)!, byId)
}

describe('absolutePosition', () => {
  it('returns the stored position of a top-level node', () => {
    expect(resolve('a', [at('a', 5, 6)])).toEqual({ x: 5, y: 6 })
  })

  it('sums every level of nesting', () => {
    const nodes = [at('p', 300, 100), at('q', 50, 50, { parentId: 'p' }), at('a', 40, 60, { parentId: 'q' })]
    expect(resolve('a', nodes)).toEqual({ x: 390, y: 210 })
  })

  it('ignores a logical parent_id that does not nest', () => {
    const vm = { ...makeNode('a', { parent_id: 'p' }), position: { x: 5, y: 6 } }
    expect(resolve('a', [at('p', 300, 100), vm])).toEqual({ x: 5, y: 6 })
  })

  it('stops at a missing parent', () => {
    expect(resolve('a', [at('a', 5, 6, { parentId: 'gone' })])).toEqual({ x: 5, y: 6 })
  })

  it('terminates on a parent cycle', () => {
    expect(resolve('a', [at('a', 1, 2, { parentId: 'b' }), at('b', 10, 20, { parentId: 'a' })])).toEqual({ x: 11, y: 22 })
  })
})
