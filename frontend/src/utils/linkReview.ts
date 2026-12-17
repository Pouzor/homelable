/**
 * Link review: what the discovered SNMP links say this canvas is missing,
 * holding on to, or has drawn differently.
 *
 * Compared with the edges in the store, unsaved ones too, so an edge the user
 * just drew or deleted is taken as it stands. Only edges an approve drew from
 * one of the reviewed sources (`data.discovery_source`) can be stale or
 * changed; a hand-drawn edge is never proposed for removal, and any edge
 * between two nodes covers a link there (the user drew it their way).
 */
import type { Edge, Node } from '@xyflow/react'
import type { DiscoveredLink, DiscoveredLinksData } from '@/api/client'
import type { EdgeData, NodeData } from '@/types'
import { applyAutoEdges } from '@/utils/autoEdges'
import { generateUUID } from '@/utils/uuid'

export interface LinkChange {
  edge: Edge<EdgeData>
  link: DiscoveredLink
}

export interface LinkReview {
  /** Links between two drawn nodes that no edge covers. */
  add: DiscoveredLink[]
  /** Discovered edges whose link is gone: a cable moved, a device left the switch. */
  stale: Edge<EdgeData>[]
  /** Discovered edges whose link now has another label or speed. */
  changed: LinkChange[]
}

export const EMPTY_REVIEW: LinkReview = { add: [], stale: [], changed: [] }

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)

/** A label reads "parent port → child port": on an edge drawn the other way
 *  round, the link's label would read backwards, so only its speed applies. */
const sameWay = (edge: Edge<EdgeData>, link: DiscoveredLink) => edge.source === link.source

export function reviewCount(review: LinkReview): number {
  return review.add.length + review.stale.length + review.changed.length
}

export function reviewLinks(
  nodes: Node<NodeData>[],
  edges: Edge<EdgeData>[],
  data: DiscoveredLinksData,
): LinkReview {
  const drawn = new Set(nodes.map((n) => n.id))
  const tracked = new Set(data.tracked_nodes)
  const sources = new Set(data.sources)
  const discovered = (e: Edge<EdgeData>) => sources.has(e.data?.discovery_source ?? '')

  const links = new Map<string, DiscoveredLink>()
  for (const link of data.links) {
    // A node deleted since the canvas loaded takes its links with it.
    if (drawn.has(link.source) && drawn.has(link.target)) links.set(pairKey(link.source, link.target), link)
  }
  const edgesByPair = new Map<string, Edge<EdgeData>[]>()
  for (const e of edges) {
    const key = pairKey(e.source, e.target)
    edgesByPair.set(key, [...(edgesByPair.get(key) ?? []), e])
  }

  const add: DiscoveredLink[] = []
  const changed: LinkChange[] = []
  for (const [key, link] of links) {
    const onPair = edgesByPair.get(key)
    if (!onPair) {
      add.push(link)
      continue
    }
    const edge = onPair.find(discovered)
    if (!edge) continue
    const speedChanged = (edge.data?.speed || null) !== link.speed
    const labelChanged = sameWay(edge, link) && (edge.data?.label || null) !== link.label
    if (speedChanged || labelChanged) changed.push({ edge, link })
  }
  const stale = edges.filter((e) =>
    discovered(e) && tracked.has(e.source) && tracked.has(e.target) && !links.has(pairKey(e.source, e.target)),
  )
  return { add, stale, changed }
}

/**
 * The canvas after applying `selection` (a subset of a review): stale edges
 * removed, changed ones relabelled, new ones drawn as an approve would.
 */
export function applyLinkReview(
  nodes: Node<NodeData>[],
  edges: Edge<EdgeData>[],
  selection: LinkReview,
  newId: () => string = () => `edge-${generateUUID()}`,
): { nodes: Node<NodeData>[]; edges: Edge<EdgeData>[] } {
  const removed = new Set(selection.stale.map((e) => e.id))
  const relabel = new Map(selection.changed.map(({ edge, link }) => [edge.id, link]))
  const kept = edges
    .filter((e) => !removed.has(e.id))
    .map((e) => {
      const link = relabel.get(e.id)
      if (!link) return e
      const label = sameWay(e, link) ? link.label ?? undefined : e.data?.label
      return { ...e, data: { ...e.data, label, speed: link.speed ?? undefined } as EdgeData }
    })
  return applyAutoEdges(nodes, kept, selection.add.map((link) => ({ ...link, id: newId() })))
}
