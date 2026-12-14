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
 * Link lengths come from a bottom-up pass over each subtree's real shape
 * (circle by circle, link by link): every child sits on a base ring around
 * its node, and a branch moves out along its link only as far as it needs to
 * clear what is really around it. No two circles overlap, no link crosses a
 * circle or another link, balanced tree or not.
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
  /**
   * Link lengths set by hand (a dragged branch), by the id of the node the
   * link leads to. Its siblings then clear it as they would any branch.
   */
  lengths?: Record<string, number>
  /** Hand moves of whole islands, by the id of the island's centre. */
  offsets?: Record<string, { x: number; y: number }>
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
  /** The tree: each node's parent (none for a root) and children, in placement order. */
  parents: Map<string, string>
  children: Map<string, string[]>
}

export const DEFAULT_RADIAL_GAP = 58

/** Shortest hand-set link: the two circles just clear each other. */
export function minRadialLength(parentRadius: number, childRadius: number): number {
  return parentRadius + childRadius + 8
}

/** A node and everything under it in the layout's tree. */
export function radialSubtree(r: Pick<RadialLayoutResult, 'children'>, id: string): string[] {
  const out = [id]
  for (let i = 0; i < out.length; i++) out.push(...(r.children.get(out[i]) ?? []))
  return out
}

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

// ── Geometry of subtree shapes ──────────────────────────────────────────────

interface Disc { x: number; y: number; rho: number; /** The node the shape hangs from. */ parent?: boolean }
interface Seg {
  ax: number; ay: number; bx: number; by: number
  /** Starts at the origin: the link from the node to this child, or a ray standing for one. */
  fromOrigin?: boolean
}
interface Shape { discs: Disc[]; segs: Seg[] }

/** Far enough to stand for "this link, however long it ends up". */
const RAY_LENGTH = 1e7
/** Resolution of the search for a clear link length. */
const LENGTH_STEP = 6
const COARSE_STEP = LENGTH_STEP * 8
const MAX_LENGTH_STEPS = 1000
/** Rounding slack: a length computed to touch a limit exactly must count as clear. */
const EPS = 1e-6

function ray(angle: number): Seg {
  return { ax: 0, ay: 0, bx: RAY_LENGTH * Math.cos(angle), by: RAY_LENGTH * Math.sin(angle), fromOrigin: true }
}

/** A child's shape (child at its own origin) hung from the node at `angle`, `length` away, with the link to it. */
function placeShape(shape: Shape, angle: number, length: number): Shape {
  const cos = Math.cos(angle)
  const sin = Math.sin(angle)
  const ox = length * cos
  const oy = length * sin
  const tx = (x: number, y: number) => [ox + x * cos - y * sin, oy + x * sin + y * cos] as const
  return {
    discs: shape.discs.map((d) => { const [x, y] = tx(d.x, d.y); return { x, y, rho: d.rho } }),
    segs: [
      { ax: 0, ay: 0, bx: ox, by: oy, fromOrigin: true },
      ...shape.segs.map((g) => {
        const [ax, ay] = tx(g.ax, g.ay)
        const [bx, by] = tx(g.bx, g.by)
        return { ax, ay, bx, by }
      }),
    ],
  }
}

/** Farthest reach of a shape from its own node: how big the subtree is. */
function shapeReach(shape: Shape): number {
  return Math.max(...shape.discs.map((d) => Math.hypot(d.x, d.y) + d.rho))
}

/** Box around a shape's circles, rims included. */
function discBox(shape: Shape): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const d of shape.discs) {
    minX = Math.min(minX, d.x - d.rho)
    minY = Math.min(minY, d.y - d.rho)
    maxX = Math.max(maxX, d.x + d.rho)
    maxY = Math.max(maxY, d.y + d.rho)
  }
  return { minX, minY, maxX, maxY }
}

function pointSegDistance(px: number, py: number, g: Seg): number {
  const dx = g.bx - g.ax
  const dy = g.by - g.ay
  const len2 = dx * dx + dy * dy
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - g.ax) * dx + (py - g.ay) * dy) / len2))
  return Math.hypot(g.ax + t * dx - px, g.ay + t * dy - py)
}

/** Proper crossing; two links meeting at the node they share do not cross. */
function segsCross(a: Seg, b: Seg): boolean {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    Math.sign((qx - px) * (ry - py) - (qy - py) * (rx - px))
  const o1 = orient(a.ax, a.ay, a.bx, a.by, b.ax, b.ay)
  const o2 = orient(a.ax, a.ay, a.bx, a.by, b.bx, b.by)
  const o3 = orient(b.ax, b.ay, b.bx, b.by, a.ax, a.ay)
  const o4 = orient(b.ax, b.ay, b.bx, b.by, a.bx, a.by)
  return o1 * o2 < 0 && o3 * o4 < 0
}

/**
 * Does a placed child's shape touch an obstacle shape? Circles keep `gap`
 * between them and `gap/2` from any link; links do not cross.
 */
function shapesClash(a: Shape, b: Shape, gap: number): boolean {
  // Far apart circles cannot touch; links (and rays) are checked one by one.
  const ba = discBox(a)
  const bb = discBox(b)
  const discsApart = ba.minX - bb.maxX > gap || bb.minX - ba.maxX > gap || ba.minY - bb.maxY > gap || bb.minY - ba.maxY > gap
  for (const p of a.discs) {
    if (!discsApart) {
      for (const q of b.discs) {
        if (Math.hypot(p.x - q.x, p.y - q.y) < p.rho + q.rho + gap - EPS) return true
      }
    }
    for (const g of b.segs) if (pointSegDistance(p.x, p.y, g) < p.rho + gap / 2 - EPS) return true
  }
  for (const g of a.segs) {
    for (const q of b.discs) {
      // The link to a child starts inside the node it hangs from.
      if (q.parent && g.fromOrigin) continue
      if (pointSegDistance(q.x, q.y, g) < q.rho + gap / 2 - EPS) return true
    }
    for (const h of b.segs) if (segsCross(g, h)) return true
  }
  return false
}

/**
 * Shortest length from `from` up at which `clear` holds: coarse steps to find
 * a clear length, then fine steps back over the last coarse one. A clear
 * window narrower than a coarse step can be missed; the length found is clear
 * all the same, only a little longer.
 */
function firstClear(from: number, clear: (length: number) => boolean): number {
  if (clear(from)) return from
  let len = from
  for (let i = 0; i < MAX_LENGTH_STEPS; i++) {
    len += COARSE_STEP
    if (clear(len)) break
  }
  for (let fine = Math.max(from, len - COARSE_STEP) + LENGTH_STEP; fine < len; fine += LENGTH_STEP) {
    if (clear(fine)) return fine
  }
  return len
}

export function computeRadialLayout(
  nodes: Node<NodeData>[],
  edges: Edge<EdgeData>[],
  options: RadialLayoutOptions = {},
): RadialLayoutResult {
  const spacing = options.spacing ?? 'symmetric'
  const rotation = options.rotation ?? Math.PI / 2
  const gap = options.gap ?? DEFAULT_RADIAL_GAP
  const radiusAtDepth = options.radiusAtDepth ?? defaultRadiusAtDepth
  const handLengths = options.lengths ?? {}
  const handOffsets = options.offsets ?? {}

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
  const parents = new Map<string, string>()
  const treeChildren = new Map<string, string[]>()
  const labelAngles = new Map<string, number>()

  interface Placed { root: string; members: string[]; R: number }
  const placedIslands: Placed[] = []

  for (const island of islands) {
    const root = pickRoot(island)
    rootIds.push(root)

    // Spanning tree (BFS).
    const children = new Map<string, string[]>(island.map((id) => [id, []]))
    const parentOf = parents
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
    for (const [id, kids] of children) treeChildren.set(id, kids)

    // Angular step between a node's links.
    const stepOf = (id: string) => {
      const k = children.get(id)!.length
      return 2 * Math.PI / (id === root ? k : k + 1)
    }

    // Link lengths, bottom-up. Each subtree is known by its real shape — its
    // circles and links in a local frame with the node at the origin and the
    // link to its parent along −x. Children angles are relative to that link,
    // so the shape is rigid whatever the parent does with it.
    //
    // Around a node, every child first sits on a base ring: the shortest
    // length at which the children's own circles clear each other and the
    // node. Leaves stay there. A child with a subtree then moves out along its
    // link — smallest first — only until its shape clears what is really
    // around it: the siblings already placed, the node, the link to the node's
    // parent, and the links of the siblings still to place (kept as rays,
    // since their length is not known yet). A big branch next to plain leaves
    // so lands just past the ring, instead of being kept inside its own
    // narrow wedge.
    //
    // Symmetric spacing instead takes, per depth, the shortest single length
    // at which every node's children clear each other all at once.
    const shapes = new Map<string, Shape>()
    const childLength = new Map<string, number>()

    /** Child angles in the node's local frame: slot 0 is the parent link, along −x; the root has none. */
    const localAngles = (id: string): number[] => {
      const theta = stepOf(id)
      return children.get(id)!.map((_, i) => (id === root ? i * theta : Math.PI + (i + 1) * theta))
    }

    /** What a child must clear around its parent, besides its siblings. */
    const parentObstacles = (id: string): Shape => ({
      discs: [{ x: 0, y: 0, rho: radii.get(id)!, parent: true }],
      segs: id === root ? [] : [ray(Math.PI)],
    })

    /** Shortest length putting every child's own circle clear of its neighbours and of the node. */
    const baseRing = (id: string): number => {
      const kids = children.get(id)!
      const r = radii.get(id)!
      let len = 0
      for (const c of kids) len = Math.max(len, radii.get(c)! + r + gap)
      if (kids.length >= 2) {
        const half = Math.sin(stepOf(id) / 2)
        const pairs = id === root ? kids.length : kids.length - 1
        for (let i = 0; i < pairs; i++) {
          const a = radii.get(kids[i])!
          const b = radii.get(kids[(i + 1) % kids.length])!
          len = Math.max(len, (a + b + gap) / (2 * half))
        }
      }
      return len
    }

    /** A link length the user set by hand, never shorter than the two circles allow. */
    const handLength = (parent: string, child: string): number | undefined => {
      const set = handLengths[child]
      return set === undefined ? undefined : Math.max(set, minRadialLength(radii.get(parent)!, radii.get(child)!))
    }

    const compactLengths = (id: string) => {
      const kids = children.get(id)!
      const angles = localAngles(id)
      const base = baseRing(id)
      const own = parentObstacles(id)
      const placed: Shape[] = []
      // Hand-set branches first, where the user put them; the rest clear them.
      const free: number[] = []
      kids.forEach((c, i) => {
        const len = handLength(id, c)
        if (len === undefined) { free.push(i); return }
        childLength.set(c, len)
        placed.push(placeShape(shapes.get(c)!, angles[i], len))
      })
      // Smallest subtree first: leaves keep the ring, branches move round them.
      const order = free.sort((i, j) =>
        shapeReach(shapes.get(kids[i])!) - shapeReach(shapes.get(kids[j])!) || i - j)
      const pending = new Set(order)
      for (const i of order) {
        pending.delete(i)
        const obstacles: Shape[] = [own, ...placed, { discs: [], segs: [...pending].map((j) => ray(angles[j])) }]
        const shape = shapes.get(kids[i])!
        const len = firstClear(base, (L) => {
          const at = placeShape(shape, angles[i], L)
          return obstacles.every((o) => !shapesClash(at, o, gap))
        })
        childLength.set(kids[i], len)
        placed.push(placeShape(shape, angles[i], len))
      }
    }

    /** Do this node's children, all at length L (hand-set ones at theirs), clear each other and the node? */
    const clearAt = (id: string, L: number): boolean => {
      const kids = children.get(id)!
      const angles = localAngles(id)
      const own = parentObstacles(id)
      const at = kids.map((c, i) => placeShape(shapes.get(c)!, angles[i], handLength(id, c) ?? L))
      for (let i = 0; i < at.length; i++) {
        if (shapesClash(at[i], own, gap)) return false
        for (let j = i + 1; j < at.length; j++) if (shapesClash(at[i], at[j], gap)) return false
      }
      return true
    }

    const maxDepth = Math.max(...island.map((id) => depths.get(id)!))
    for (let d = maxDepth; d >= 0; d--) {
      const parents = bfs.filter((id) => depths.get(id) === d && children.get(id)!.length > 0)
      if (spacing === 'symmetric') {
        const start = Math.max(0, ...parents.map(baseRing))
        const len = firstClear(start, (L) => parents.every((id) => clearAt(id, L)))
        for (const id of parents) for (const c of children.get(id)!) childLength.set(c, handLength(id, c) ?? len)
      } else {
        for (const id of parents) compactLengths(id)
      }
      // The root needs no shape: nothing places it.
      if (d === 0) break
      for (const id of bfs.filter((x) => depths.get(x) === d)) {
        const shape: Shape = { discs: [{ x: 0, y: 0, rho: radii.get(id)! }], segs: [] }
        const angles = localAngles(id)
        children.get(id)!.forEach((c, i) => {
          const at = placeShape(shapes.get(c)!, angles[i], childLength.get(c)!)
          shape.discs.push(...at.discs)
          // Its links no longer touch a parent: they are this node's inner links now.
          shape.segs.push(...at.segs.map((g) => ({ ...g, fromOrigin: false })))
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

  // Islands the user dragged, moved by hand.
  for (const isl of placedIslands) {
    const off = handOffsets[isl.root]
    if (!off) continue
    for (const id of isl.members) {
      const p = positions.get(id)!
      positions.set(id, { x: p.x + off.x, y: p.y + off.y })
    }
  }

  const extraEdgeIds = new Set(usableEdges.filter((e) => !treeEdgeIds.has(e.id)).map((e) => e.id))
  return { positions, radii, depths, rootIds, treeEdgeIds, extraEdgeIds, containmentLinks, labelAngles, parents, children: treeChildren }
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

/**
 * Everything the layout reads from the canvas, as one string: ids, types (the
 * root pick), nesting, the x order of siblings, and the links. Status polling
 * and label edits leave it unchanged, so the view need not lay out again.
 */
export function radialTopologyKey(nodes: Node<NodeData>[], edges: Edge<EdgeData>[]): string {
  const n = nodes.map((x) => `${x.id}:${x.data?.type ?? x.type}:${x.parentId ?? ''}:${x.position.x}`).join('|')
  const e = edges.map((x) => `${x.id}:${x.source}>${x.target}`).join('|')
  return `${n}#${e}`
}

/**
 * Where a drag takes things. Dragging a node slides its whole branch along the
 * link to its parent — the angles stay fixed, only the link length changes,
 * never short of the two circles. Dragging an island's centre moves the whole
 * island freely. `commit` is what to store when the drag ends.
 */
export type RadialDrag = {
  ids: string[]
  dx: number
  dy: number
  commit: { kind: 'length'; id: string; length: number } | { kind: 'offset'; rootId: string; dx: number; dy: number }
}

export function radialDrag(
  r: Pick<RadialLayoutResult, 'positions' | 'radii' | 'parents' | 'children'>,
  id: string,
  centre: { x: number; y: number },
): RadialDrag | null {
  const at = r.positions.get(id)
  if (!at) return null
  const ids = radialSubtree(r, id)
  const parent = r.parents.get(id)
  if (parent === undefined) {
    const dx = centre.x - at.x
    const dy = centre.y - at.y
    return { ids, dx, dy, commit: { kind: 'offset', rootId: id, dx, dy } }
  }
  const p = r.positions.get(parent)!
  const now = Math.hypot(at.x - p.x, at.y - p.y) || 1
  const ux = (at.x - p.x) / now
  const uy = (at.y - p.y) / now
  const along = (centre.x - p.x) * ux + (centre.y - p.y) * uy
  const length = Math.max(along, minRadialLength(r.radii.get(parent)!, r.radii.get(id)!))
  return { ids, dx: ux * (length - now), dy: uy * (length - now), commit: { kind: 'length', id, length } }
}
