import { describe, it, expect } from 'vitest'
import { deserializeApiEdge, serializeEdge, type ApiEdge } from '../canvasSerializer'
import { applyAutoEdges } from '../autoEdges'
import { makeEdge } from '@/test/factories'

describe('edge discovery_source', () => {
  it('survives a load and a save', () => {
    const api: ApiEdge = { id: 'e', source: 'a', target: 'b', type: 'ethernet', discovery_source: 'snmp_lldp' }
    expect(serializeEdge(deserializeApiEdge(api)).discovery_source).toBe('snmp_lldp')
  })

  it('is sent as null for a hand-drawn edge', () => {
    expect(serializeEdge(makeEdge('e', 'a', 'b')).discovery_source).toBeNull()
  })

  it('rides on an edge an approve draws', () => {
    const { edges } = applyAutoEdges([], [], [
      { id: 'e', source: 'a', target: 'b', type: 'ethernet', discovery_source: 'snmp_fdb' },
      { id: 'f', source: 'a', target: 'c', type: 'iot' },
    ])
    expect(edges[0].data?.discovery_source).toBe('snmp_fdb')
    expect(edges[1].data && 'discovery_source' in edges[1].data).toBe(false)
  })
})
