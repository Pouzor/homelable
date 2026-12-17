import { describe, it, expect, beforeEach } from 'vitest'
import { useCanvasStore } from '@/stores/canvasStore'
import { makeEdge, makeNode } from '@/test/factories'
import { EMPTY_REVIEW } from '@/utils/linkReview'
import type { DiscoveredLink } from '@/api/client'

const link: DiscoveredLink = {
  source: 'a', target: 'b', discovery_source: 'snmp_lldp', type: 'ethernet',
  source_handle: 'bottom', target_handle: 'top', label: 'port 1', speed: null,
}

describe('canvasStore — applyLinkReview', () => {
  beforeEach(() => {
    useCanvasStore.setState({
      nodes: [makeNode('a'), makeNode('b')],
      edges: [makeEdge('old', 'a', 'b', { data: { type: 'ethernet', discovery_source: 'snmp_fdb' } })],
      hasUnsavedChanges: false,
      past: [],
      future: [],
    })
  })

  it('applies the selection and leaves the canvas unsaved', () => {
    const stale = useCanvasStore.getState().edges[0]
    useCanvasStore.getState().applyLinkReview({ add: [link], stale: [stale], changed: [] })

    const s = useCanvasStore.getState()
    expect(s.edges).toHaveLength(1)
    expect(s.edges[0]).toMatchObject({ source: 'a', target: 'b', data: { label: 'port 1', discovery_source: 'snmp_lldp' } })
    expect(s.hasUnsavedChanges).toBe(true)
  })

  it('can be undone', () => {
    const before = useCanvasStore.getState().edges
    useCanvasStore.getState().applyLinkReview({ ...EMPTY_REVIEW, stale: [before[0]] })
    useCanvasStore.getState().undo()
    expect(useCanvasStore.getState().edges).toEqual(before)
  })

  it('does nothing for an empty selection', () => {
    useCanvasStore.getState().applyLinkReview(EMPTY_REVIEW)
    const s = useCanvasStore.getState()
    expect(s.hasUnsavedChanges).toBe(false)
    expect(s.past).toEqual([])
  })
})
