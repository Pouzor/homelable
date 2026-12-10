import { describe, it, expect } from 'vitest'
import { makeEdge, makeNode } from '@/test/factories'
import { nodeEditEffects } from '../nodeEditEffects'

const host = makeNode('host', { type: 'proxmox' })
const box = makeNode('box', { type: 'proxmox', container_mode: true })
const lxc = makeNode('ct', { type: 'lxc', parent_id: 'host' })
const nodes = [host, box, lxc]
const virtual = makeEdge('e1', 'ct', 'host', { data: { type: 'virtual' } })

describe('nodeEditEffects', () => {
  it('does nothing for an unknown node', () => {
    expect(nodeEditEffects(undefined, { label: 'x' }, nodes, [])).toEqual({})
  })

  it('reports container_mode only when it actually flips', () => {
    expect(nodeEditEffects(host, { container_mode: false }, nodes, [])).toEqual({})
    expect(nodeEditEffects(host, { container_mode: true }, nodes, [])).toEqual({ containerMode: true })
  })

  it('moves the virtual edge from the old parent to a plain new parent', () => {
    const other = makeNode('h2', { type: 'proxmox' })
    expect(nodeEditEffects(lxc, { parent_id: 'h2' }, [...nodes, other], [virtual])).toEqual({
      removeEdgeId: 'e1',
      connectToParent: { source: 'ct', sourceHandle: 'top', target: 'h2', targetHandle: 'bottom', type: 'virtual' },
    })
  })

  it('draws no edge to a container parent and none when the parent is cleared', () => {
    expect(nodeEditEffects(lxc, { parent_id: 'box' }, nodes, [virtual])).toEqual({ removeEdgeId: 'e1' })
    expect(nodeEditEffects(lxc, { parent_id: null }, nodes, [virtual])).toEqual({ removeEdgeId: 'e1' })
  })

  it('leaves edges alone when the parent is unchanged, absent or the node is not a guest', () => {
    expect(nodeEditEffects(lxc, { parent_id: 'host' }, nodes, [virtual])).toEqual({})
    expect(nodeEditEffects(lxc, { label: 'renamed' }, nodes, [virtual])).toEqual({})
    const server = makeNode('srv', { type: 'server', parent_id: 'host' })
    expect(nodeEditEffects(server, { parent_id: 'box' }, nodes, [])).toEqual({})
  })

  it('ignores a non-virtual edge to the old parent', () => {
    const ethernet = makeEdge('e2', 'ct', 'host', { data: { type: 'ethernet' } })
    expect(nodeEditEffects(lxc, { parent_id: null }, nodes, [ethernet])).toEqual({ removeEdgeId: undefined })
  })
})
