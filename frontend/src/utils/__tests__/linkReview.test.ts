import { describe, it, expect } from 'vitest'
import type { DiscoveredLink, DiscoveredLinksData } from '@/api/client'
import type { EdgeData } from '@/types'
import { makeEdge, makeNode } from '@/test/factories'
import { applyLinkReview, reviewCount, reviewLinks, EMPTY_REVIEW } from '../linkReview'

const SOURCES = ['snmp_lldp', 'snmp_fdb']
const nodes = ['core', 'desk', 'nas', 'hand'].map((id) => makeNode(id))

const link = (source: string, target: string, over: Partial<DiscoveredLink> = {}): DiscoveredLink => ({
  source, target, discovery_source: 'snmp_lldp', type: 'ethernet',
  source_handle: 'bottom', target_handle: 'top', label: null, speed: null, ...over,
})
const data = (links: DiscoveredLink[], tracked = ['core', 'desk', 'nas']): DiscoveredLinksData => ({
  links, tracked_nodes: tracked, sources: SOURCES,
})
const found = (id: string, s: string, t: string, extra: Partial<EdgeData> = {}) =>
  makeEdge(id, s, t, { data: { type: 'ethernet', discovery_source: 'snmp_lldp', ...extra } })

describe('reviewLinks', () => {
  it('proposes a link between two drawn nodes that no edge covers', () => {
    const l = link('core', 'desk', { label: 'port 2 → ether1' })
    expect(reviewLinks(nodes, [], data([l]))).toEqual({ add: [l], stale: [], changed: [] })
  })

  it('takes any edge on the pair, either way round and drawn by hand, as covering it', () => {
    const l = link('core', 'desk')
    expect(reviewLinks(nodes, [makeEdge('e', 'desk', 'core')], data([l])).add).toEqual([])
  })

  it('ignores a link to a node deleted since the canvas loaded', () => {
    const l = link('core', 'gone')
    expect(reviewLinks(nodes, [], data([l], ['core', 'gone'])).add).toEqual([])
  })

  it('marks a discovered edge whose link is gone as stale', () => {
    const e = found('e', 'core', 'nas')
    expect(reviewLinks(nodes, [e], data([])).stale).toEqual([e])
  })

  it('never proposes to remove a hand-drawn edge', () => {
    expect(reviewLinks(nodes, [makeEdge('e', 'core', 'nas')], data([])).stale).toEqual([])
  })

  it('leaves an edge from another importer alone', () => {
    const e = found('e', 'core', 'nas', { discovery_source: 'unifi_uplink' })
    expect(reviewCount(reviewLinks(nodes, [e], data([])))).toBe(0)
  })

  it('keeps an edge with an end the import cannot name', () => {
    const e = found('e', 'core', 'hand')
    expect(reviewLinks(nodes, [e], data([])).stale).toEqual([])
  })

  it('reports a new label or speed on a discovered edge', () => {
    const e = found('e', 'core', 'desk', { label: 'port 2 → ether1', speed: '1 Gbps' })
    const l = link('core', 'desk', { label: 'port 3 → ether1', speed: '1 Gbps' })
    expect(reviewLinks(nodes, [e], data([l])).changed).toEqual([{ edge: e, link: l }])
  })

  it('treats a blank label like none', () => {
    const e = found('e', 'core', 'desk', { label: '' })
    expect(reviewCount(reviewLinks(nodes, [e], data([link('core', 'desk')])))).toBe(0)
  })

  it('never relabels a hand-drawn edge', () => {
    const e = makeEdge('e', 'core', 'desk', { data: { type: 'ethernet', label: 'uplink' } })
    expect(reviewLinks(nodes, [e], data([link('core', 'desk', { label: 'port 1' })])).changed).toEqual([])
  })
})

describe('applyLinkReview', () => {
  it('removes, relabels and draws what is selected, and nothing else', () => {
    const stale = found('old', 'core', 'nas')
    const relabel = found('rel', 'core', 'desk', { label: 'port 2' })
    const other = makeEdge('mine', 'desk', 'hand')
    const add = link('desk', 'nas', { discovery_source: 'snmp_fdb', label: 'ether4', speed: '2.5 Gbps' })

    const next = applyLinkReview(nodes, [stale, relabel, other], {
      add: [add],
      stale: [stale],
      changed: [{ edge: relabel, link: link('core', 'desk', { label: 'port 3', speed: '10 Gbps' }) }],
    }, () => 'new-1')

    expect(next.edges.map((e) => e.id)).toEqual(['rel', 'mine', 'new-1'])
    expect(next.edges[0].data).toMatchObject({ label: 'port 3', speed: '10 Gbps', discovery_source: 'snmp_lldp' })
    expect(next.edges[1]).toBe(other)
    expect(next.edges[2]).toMatchObject({
      source: 'desk', target: 'nas', sourceHandle: 'bottom', targetHandle: 'top',
      data: { type: 'ethernet', label: 'ether4', speed: '2.5 Gbps', discovery_source: 'snmp_fdb' },
    })
  })

  it('changes nothing for an empty selection', () => {
    const edges = [found('e', 'core', 'desk')]
    const next = applyLinkReview(nodes, edges, EMPTY_REVIEW)
    expect(next.edges).toEqual(edges)
    expect(next.nodes).toBe(nodes)
  })

  it('gives each drawn link its own edge id', () => {
    const next = applyLinkReview(nodes, [], { ...EMPTY_REVIEW, add: [link('core', 'desk'), link('core', 'nas')] })
    const ids = next.edges.map((e) => e.id)
    expect(new Set(ids).size).toBe(2)
    expect(ids.every((id) => id.startsWith('edge-'))).toBe(true)
  })
})

describe('a link that now points the other way', () => {
  // Regression: the tree's root moved between two imports, so the link came
  // back as openwrt → core with a reversed label on an edge drawn core → openwrt.
  const edge = found('e', 'core', 'desk', { label: 'port 1 → lan1', speed: '1 Gbps' })

  it('is not proposed for a label that only reads backwards', () => {
    const l = link('desk', 'core', { label: 'lan1 → port 1', speed: '1 Gbps' })
    expect(reviewCount(reviewLinks(nodes, [edge], data([l])))).toBe(0)
  })

  it('still reports a new speed, and applying it keeps the edge label', () => {
    const l = link('desk', 'core', { label: 'lan1 → port 1', speed: '100 Mbps' })
    const review = reviewLinks(nodes, [edge], data([l]))
    expect(review.changed).toEqual([{ edge, link: l }])
    const next = applyLinkReview(nodes, [edge], review)
    expect(next.edges[0].data).toMatchObject({ label: 'port 1 → lan1', speed: '100 Mbps' })
  })
})
