import type { Edge, Node } from '@xyflow/react'
import type { EdgeData, NodeData } from '@/types'
import { isFurnitureType } from '@/utils/nodeTypeGroups'

/**
 * Radial ("snowflake") layout
 * ───────────────────────────
 * Every device is a circle; positions are computed, never stored.
 *
 * The graph is reduced to a spanning tree (BFS from a root). Around each
 * node, its links are spread evenly over the full circle:
 *   - the root's k children sit 360°/k apart, the first one straight down
 *     (rotated by `rotation`);
 *   - any other node has k children plus the link to its parent, so k+1 links
 *     sit 360°/(k+1) apart, starting from the direction of the parent.
 *
 * Link lengths come from a bottom-up pass: each link is just long enough for
 * the child's whole subtree (its real shape, circle by circle) to sit inside
 * the link's own wedge (360°/links wide) and clear of the parent. Disjoint
 * wedges at every level mean no two circles ever overlap and no link crosses
 * a circle, balanced tree or not.
 *
 * `symmetric` spacing uses one link length per depth (the longest that depth
 * needs) — the snowflake look. `compact` gives every link its own length, so a
 * big branch reaches out without pushing its lone-leaf siblings with it.
 *
 * Links outside the spanning tree (redundant paths, cycles) are returned in
 * `extraEdgeIds`: drawn, but with no say in the placement. Disconnected
 * islands each get their own snowflake, laid out side by side.
 */

export type RadialSpacing = 'symmetric' | 'compact'

export interface RadialLayoutOptions {
  /** Preferred centre. Ignored when not a laid-out node; its island uses it, others pick their own. */
  rootId?: string | null
  spacing?: RadialSpacing
  /** Angle of the root's first link, radians, screen coordinates (y down). Default: straight down. */
  rotation?: number
  /** Gap kept between two circles, and between two islands. */
  gap?: number
  /** Circle radius at a given depth (root = 0). */
  radiusAtDepth?: (depth: number) => number
}

export interface RadialLayoutResult {
  /** Circle centres. */
  positions: Map<string, { x: number; y: number }>
  radii: Map<string, number>
  depths: Map<string, number>
  /** One root per island. */
  rootIds: string[]
  treeEdgeIds: Set<string>
  extraEdgeIds: Set<string>
  /** Tree links with no edge behind them: a nested node (parentId) under its host. Drawn too. */
  containmentLinks: { source: string; target: string }[]
  /**
   * Where each circle's label goes, radians from its centre: the middle of a
   * free gap between its links (away from the parent for a leaf), so text
   * never sits on a link.
   */
  labelAngles: Map<string, number>
}

export const DEFAULT_RADIAL_GAP = 40

export function defaultRadiusAtDepth(depth: number): number {
  if (depth === 0) return 44
  if (depth === 1) return 36
  return 30
}

/** Root preference when the user has not picked one: the edge of the network first. */
const ROOT_TYPE_RANK: Record<string, number> = { isp: 0, router: 1, firewall: 2 }

/** Is this node drawn as a circle? Canvas furniture (zones, groups, text, legends) is not. */
export function isRadialNode(node: Node<NodeData>): boolean {
  return !isFurnitureType(node.data?.type ?? node.type)
}

interface Link { edgeId: string | null; other: string }

export function computeRadialLayout(
  nodes: Node<NodeData>[],
  edges: Edge<EdgeData>[],
  options: RadialLayoutOptions = {},
): RadialLayoutResult {
  const spacing = options.spacing ?? 'symmetric'
  const rotation = options.rotation ?? Math.PI / 2
  const gap = options.gap ?? DEFAULT_RADIAL_GAP
  const radiusAtDepth = options.radiusAtDepth ?? defaultRadiusAtDepth

  const laidOut = nodes.filter(isRadialNode)
  const ids = new Set(laidOut.map((n) => n.id))
  const byId = new Map(laidOut.map((n) => [n.id, n]))
  // Original array order breaks every tie, so the result is deterministic.
  const order = new Map(laidOut.map((n, i) => [n.id, i]))

  // ── Adjacency ────────────────────────────────────────────────────────────
  const adj = new Map<string, Link[]>(laidOut.map((n) => [n.id, []]))
  const linked = new Set<string>()
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`)
  const usableEdges = edges.filter((e) => e.source !== e.target && ids.has(e.source) && ids.has(e.target))
  for (const e of usableEdges) {
    adj.get(e.source)!.push({ edgeId: e.id, other: e.target })
    adj.get(e.target)!.push({ edgeId: e.id, other: e.source })
    linked.add(pairKey(e.source, e.target))
  }
  // A VM nested in its Proxmox host (parentId) is its child here, link or not.
  for (const n of laidOut) {
    if (!n.parentId || !ids.has(n.parentId) || linked.has(pairKey(n.id, n.parentId))) continue
    adj.get(n.parentId)!.push({ edgeId: null, other: n.id })
    adj.get(n.id)!.push({ edgeId: null, other: n.parentId })
    linked.add(pairKey(n.id, n.parentId))
  }

  // Siblings go round in the order they read on the free canvas: left to right.
  const sortKey = (id: string) => byId.get(id)!.position.x
  for (const links of adj.values()) {
    links.sort((a, b) => sortKey(a.other) - sortKey(b.other) || order.get(a.other)! - order.get(b.other)!)
  }

  // ── Islands and their roots ──────────────────────────────────────────────
  const islands: string[][] = []
  const seen = new Set<string>()
  for (const n of laidOut) {
    if (seen.has(n.id)) continue
    const island: string[] = []
    const queue = [n.id]
    seen.add(n.id)
    while (queue.length) {
      const id = queue.shift()!
      island.push(id)
      for (const l of adj.get(id)!) {
        if (!seen.has(l.other)) { seen.add(l.other); queue.push(l.other) }
      }
    }
    islands.push(island)
  }

  const pickRoot = (island: string[]): string => {
    if (options.rootId && island.includes(options.rootId)) return options.rootId
    return [...island].sort((a, b) => {
      const ra = ROOT_TYPE_RANK[byId.get(a)!.data.type] ?? 99
      const rb = ROOT_TYPE_RANK[byId.get(b)!.data.type] ?? 99
      return ra - rb || adj.get(b)!.length - adj.get(a)!.length || order.get(a)! - order.get(b)!
    })[0]
  }

  // ── Per-island layout ────────────────────────────────────────────────────
  const positions = new Map<string, { x: number; y: number }>()
  const radii = new Map<string, number>()
  const depths = new Map<string, number>()
  const rootIds: string[] = []
  const treeEdgeIds = new Set<string>()
  const containmentLinks: { source: string; target: string }[] = []
  const labelAngles = new Map<string, number>()

  interface Placed { root: string; members: string[]; R: number }
  const placedIslands: Placed[] = []

  for (const island of islands) {
    const root = pickRoot(island)
    rootIds.push(root)

    // Spanning tree (BFS).
    const children = new Map<string, string[]>(island.map((id) => [id, []]))
    const parentOf = new Map<string, string>()
    const bfs: string[] = [root]
    depths.set(root, 0)
    const inTree = new Set([root])
    for (let i = 0; i < bfs.length; i++) {
      const id = bfs[i]
      for (const l of adj.get(id)!) {
        if (inTree.has(l.other)) continue
        inTree.add(l.other)
        parentOf.set(l.other, id)
        children.get(id)!.push(l.other)
        depths.set(l.other, depths.get(id)! + 1)
        if (l.edgeId) treeEdgeIds.add(l.edgeId)
        else containmentLinks.push({ source: id, target: l.other })
        bfs.push(l.other)
      }
    }
    for (const id of island) radii.set(id, radiusAtDepth(depths.get(id)!))

    // Angular step between a node's links.
    const stepOf = (id: string) => {
      const k = children.get(id)!.length
      return 2 * Math.PI / (id === root ? k : k + 1)
    }

    // Wedge rule: around a node, each link owns a wedge of angle θ centred on
    // it. A child's whole subtree kept inside its own wedge cannot touch a
    // sibling's subtree, nor cross another link — at any depth, balanced tree
    // or not.
    //
    // A subtree is checked by its real shape, not a bounding disc: the list of
    // its circles in a local frame with the node at the origin and the link to
    // its parent pointing along −x. Children angles are relative to that link,
    // so the shape is rigid whatever the parent does with it.
    //
    // Placed at distance L along its link, a circle (u, v, ρ) of the child's
    // shape sits at (L + u, v) in the link's frame. It is inside the wedge,
    // `gap/2` clear of both edges, once
    //   (L + u)·sin(θ/2) − |v|·cos(θ/2) ≥ ρ + gap/2      (θ ≤ 180°)
    // and clear of the parent's own circle once L + u ≥ ρ + r + gap.
    interface Disc { u: number; v: number; rho: number }
    const shapes = new Map<string, Disc[]>()
    const requiredLength = (parent: string, child: string): number => {
      const theta = stepOf(parent)
      const r = radii.get(parent)!
      const half = theta / 2
      let len = 0
      for (const { u, v, rho } of shapes.get(child)!) {
        len = Math.max(len, rho + r + gap - u)
        if (theta <= Math.PI + 1e-9) {
          len = Math.max(len, (rho + gap / 2 + Math.abs(v) * Math.cos(half)) / Math.sin(half) - u)
        }
      }
      return len
    }

    // Bottom-up, deepest first. Compact: every link its own length. Symmetric:
    // one length for every link leaving a given depth, the longest it needs.
    const childLength = new Map<string, number>()
    const maxDepth = Math.max(...island.map((id) => depths.get(id)!))
    for (let d = maxDepth; d >= 0; d--) {
      const atDepth = bfs.filter((id) => depths.get(id) === d)
      for (const id of atDepth) {
        for (const c of children.get(id)!) childLength.set(c, requiredLength(id, c))
      }
      if (spacing === 'symmetric') {
        const kids = atDepth.flatMap((id) => children.get(id)!)
        const uniform = Math.max(0, ...kids.map((c) => childLength.get(c)!))
        for (const c of kids) childLength.set(c, uniform)
      }
      // The root needs no shape: nothing places it.
      if (d === 0) break
      for (const id of atDepth) {
        const shape: Disc[] = [{ u: 0, v: 0, rho: radii.get(id)! }]
        const theta = stepOf(id)
        children.get(id)!.forEach((c, i) => {
          // Slot 0 is the parent link, along −x.
          const a = Math.PI + (i + 1) * theta
          const cos = Math.cos(a)
          const sin = Math.sin(a)
          const len = childLength.get(c)!
          for (const q of shapes.get(c)!) {
            shape.push({
              u: len * cos + q.u * cos - q.v * sin,
              v: len * sin + q.u * sin + q.v * cos,
              rho: q.rho,
            })
          }
        })
        shapes.set(id, shape)
      }
    }

    // Top-down placement, root at the origin.
    const local = new Map<string, { x: number; y: number }>([[root, { x: 0, y: 0 }]])
    for (const id of bfs) {
      const kids = children.get(id)!
      const p = local.get(id)!
      let start: number
      let first: number
      if (id === root) {
        start = rotation
        first = 0
      } else {
        const parent = local.get(parentOf.get(id)!)!
        start = Math.atan2(parent.y - p.y, parent.x - p.x)
        first = 1 // slot 0 is the parent link
      }
      if (kids.length === 0) {
        // A lone root reads its label below; a leaf, straight away from its parent.
        labelAngles.set(id, id === root ? rotation : start + Math.PI)
        continue
      }
      const theta = stepOf(id)
      // A single link leaves the opposite side free; otherwise halfway between two links.
      labelAngles.set(id, id === root && kids.length === 1 ? rotation + Math.PI : start + theta / 2)
      kids.forEach((c, i) => {
        const a = start + (first + i) * theta
        const len = childLength.get(c)!
        local.set(c, { x: p.x + len * Math.cos(a), y: p.y + len * Math.sin(a) })
      })
    }

    // Tight bounding disc of the island around its root, from real positions.
    let extent = 0
    for (const id of island) {
      const q = local.get(id)!
      extent = Math.max(extent, Math.hypot(q.x, q.y) + radii.get(id)!)
    }
    for (const id of island) positions.set(id, local.get(id)!)
    placedIslands.push({ root, members: island, R: extent })
  }

  // ── Islands side by side, largest first, centres on one line ────────────
  placedIslands.sort((a, b) => b.members.length - a.members.length || order.get(a.root)! - order.get(b.root)!)
  let cursor = 0
  placedIslands.forEach((isl, i) => {
    const cx = i === 0 ? 0 : cursor + isl.R
    for (const id of isl.members) {
      const p = positions.get(id)!
      positions.set(id, { x: p.x + cx, y: p.y })
    }
    cursor = cx + isl.R + gap * 2
  })

  const extraEdgeIds = new Set(usableEdges.filter((e) => !treeEdgeIds.has(e.id)).map((e) => e.id))
  return { positions, radii, depths, rootIds, treeEdgeIds, extraEdgeIds, containmentLinks, labelAngles }
}

export interface RadialSegment {
  sx: number; sy: number; sr: number
  tx: number; ty: number; tr: number
  extra: boolean
}

/**
 * Straight segment between two circles, from rim to rim. An extra link (cycle,
 * redundant path) bows out a little so it does not hide under a tree link.
 */
export function radialEdgePath(d: RadialSegment): string {
  const dx = d.tx - d.sx
  const dy = d.ty - d.sy
  const len = Math.hypot(dx, dy) || 1
  const ux = dx / len
  const uy = dy / len
  const x1 = d.sx + ux * d.sr
  const y1 = d.sy + uy * d.sr
  const x2 = d.tx - ux * d.tr
  const y2 = d.ty - uy * d.tr
  if (!d.extra) return `M ${x1} ${y1} L ${x2} ${y2}`
  const bow = Math.min(80, len * 0.15)
  const cx = (x1 + x2) / 2 - uy * bow
  const cy = (y1 + y2) / 2 + ux * bow
  return `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`
}

/** Room kept round the circles for their labels when fitting the view. */
const LABEL_MARGIN = 48

/** Box holding every circle and its label, or null on an empty canvas. */
export function radialBounds(
  r: Pick<RadialLayoutResult, 'positions' | 'radii'>,
): { x: number; y: number; width: number; height: number } | null {
  if (r.positions.size === 0) return null
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const [id, p] of r.positions) {
    const reach = r.radii.get(id)! + LABEL_MARGIN
    minX = Math.min(minX, p.x - reach)
    minY = Math.min(minY, p.y - reach)
    maxX = Math.max(maxX, p.x + reach)
    maxY = Math.max(maxY, p.y + reach)
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}
