import { describe, it, expect, beforeEach } from 'vitest'
import type { Node } from '@xyflow/react'
import { useCanvasStore } from '@/stores/canvasStore'
import { makeNode } from '@/test/factories'
import type { NodeData } from '@/types'

/**
 * Re-parenting must never move a node on screen, however deep the nesting
 * (#714). Every action used to rebase on a single parent's stored position,
 * which is itself relative as soon as that parent is nested.
 */

type Patch = Partial<Node<NodeData>>

const at = (id: string, x: number, y: number, data: Partial<NodeData> = {}, patch: Patch = {}) => ({
  ...makeNode(id, data),
  position: { x, y },
  ...patch,
})

const inside = (parentId: string): Patch => ({ parentId })

const store = () => useCanvasStore.getState()
const get = (id: string) => store().nodes.find((n) => n.id === id)!

/** On-screen position, computed independently of the store's own helper. */
const screen = (id: string): { x: number; y: number } => {
  const n = get(id)
  if (!n.parentId) return n.position
  const p = screen(n.parentId)
  return { x: p.x + n.position.x, y: p.y + n.position.y }
}

/** outer (300,100) ⊃ inner, on screen at (350,150); `other` stands apart. */
const zones = () => [
  at('outer', 300, 100, { type: 'groupRect' }),
  at('inner', 50, 50, { type: 'groupRect', parent_id: 'outer' }, inside('outer')),
  at('other', 1300, 0, { type: 'groupRect' }),
]
const free = () => at('a', 390, 210)
const inInner = () => at('a', 40, 60, { parent_id: 'inner' }, inside('inner'))

const load = (...nodes: Node<NodeData>[]) => useCanvasStore.setState({ nodes: [...zones(), ...nodes] })

describe('canvasStore — nested parents keep nodes in place on screen (#714)', () => {
  beforeEach(() => {
    useCanvasStore.setState({
      nodes: [], edges: [], past: [], future: [],
      hasUnsavedChanges: false, selectedNodeId: null, selectedNodeIds: [],
    })
  })

  it('addToZone: top level → nested zone', () => {
    load(free())
    store().addToZone('inner', 'a')
    expect(get('a').parentId).toBe('inner')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('addToZone: nested zone → another zone', () => {
    load(inInner())
    store().addToZone('other', 'a')
    expect(get('a').parentId).toBe('other')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('addToZone: outer zone → the zone nested in it', () => {
    load(at('a', 90, 110, { parent_id: 'outer' }, inside('outer')))
    store().addToZone('inner', 'a')
    expect(get('a').parentId).toBe('inner')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('addToZone: a parent_id that does not nest leaves the position absolute', () => {
    // A VM linked to a host outside container_mode has a parent_id but no
    // parentId: the host's position must not be added to it.
    load(at('host', 500, 500, { type: 'proxmox' }), at('a', 390, 210, { type: 'vm', parent_id: 'host' }))
    store().addToZone('inner', 'a')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('addToGroup: group nested in a zone', () => {
    load(at('g', 10, 10, { type: 'group', parent_id: 'outer' }, inside('outer')), free())
    store().addToGroup('g', 'a')
    expect(get('a').parentId).toBe('g')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('addToContainer: container nested in a zone', () => {
    load(at('px', 10, 10, { type: 'proxmox', container_mode: true, parent_id: 'outer' }, inside('outer')), free())
    store().addToContainer('px', 'a')
    expect(get('a').parentId).toBe('px')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('removeFromGroup: nested zone → top level', () => {
    load(inInner())
    store().removeFromGroup('inner', 'a')
    expect(get('a').parentId).toBeUndefined()
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('updateNode: attach to a nested zone', () => {
    load(free())
    store().updateNode('a', { parent_id: 'inner' })
    expect(get('a').parentId).toBe('inner')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('updateNode: move from a nested zone to another zone', () => {
    // `near` sits up-left of the node, so the keep-inside minimum stays out of play.
    load(at('near', 100, 100, { type: 'groupRect' }), inInner())
    store().updateNode('a', { parent_id: 'near' })
    expect(get('a').parentId).toBe('near')
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('updateNode: detach from a nested zone', () => {
    load(inInner())
    store().updateNode('a', { parent_id: undefined })
    expect(get('a').parentId).toBeUndefined()
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('deleteNode: a deleted nested zone releases its children in place', () => {
    load(inInner())
    store().deleteNode('inner')
    expect(get('a').parentId).toBeUndefined()
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('createGroup: wraps nested nodes where they stand', () => {
    load(inInner(), at('b', 600, 400))
    store().createGroup(['a', 'b'], 'G')
    expect(get('a').parentId).toBe(get('b').parentId)
    expect(screen('a')).toEqual({ x: 390, y: 210 })
    expect(screen('b')).toEqual({ x: 600, y: 400 })
  })

  it('ungroup: a group nested in a zone releases its children in place', () => {
    load(
      at('g', 10, 10, { type: 'group', parent_id: 'outer' }, inside('outer')),
      at('a', 80, 100, { parent_id: 'g' }, inside('g')),
    )
    store().ungroup('g')
    expect(get('a').parentId).toBeUndefined()
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('setProxmoxContainerMode: toggling a host nested in a zone keeps its guests in place', () => {
    load(
      at('px', 10, 10, { type: 'proxmox', parent_id: 'outer' }, inside('outer')),
      at('a', 390, 210, { type: 'vm', parent_id: 'px' }),
    )
    store().setProxmoxContainerMode('px', true)
    expect(get('a').parentId).toBe('px')
    expect(screen('a')).toEqual({ x: 390, y: 210 })

    store().setProxmoxContainerMode('px', false)
    expect(get('a').parentId).toBeUndefined()
    expect(screen('a')).toEqual({ x: 390, y: 210 })
  })

  it('survives a corrupt parent cycle', () => {
    useCanvasStore.setState({
      nodes: [
        at('x', 1, 1, { type: 'groupRect' }, inside('y')),
        at('y', 1, 1, { type: 'groupRect' }, inside('x')),
        free(),
      ],
    })
    store().addToZone('x', 'a')
    expect(get('a').parentId).toBe('x')
  })
})
