import { describe, it, expect } from 'vitest'
import type { Edge, Node } from '@xyflow/react'
import type { EdgeData, NodeData, NodeType } from '@/types'
import { makeEdge, makeNode } from '@/test/factories'
import { computeRadialLayout, defaultRadiusAtDepth, DEFAULT_RADIAL_GAP, minRadialLength, radialBounds, radialDrag, radialEdgePath, radialSubtree, radialTopologyKey, type RadialLayoutResult } from '../radialLayout'

const node = (id: string, type: NodeType = 'server', x = 0, parentId?: string): Node<NodeData> =>
  makeNode({ id, type, position: { x, y: 0 }, ...(parentId ? { parentId } : {}) }, { type })
const link = (a: string, b: string): Edge<EdgeData> => makeEdge(`${a}-${b}`, a, b)

/** Direction from `from` to `to`, degrees in [0, 360), screen coordinates (y down). */
function angle(r: RadialLayoutResult, from: string, to: string): number {
  const a = r.positions.get(from)!
  const b = r.positions.get(to)!
  const deg = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI
  return Math.round(((deg % 360) + 360) % 360)
}

function dist(r: RadialLayoutResult, a: string, b: string): number {
  const p = r.positions.get(a)!
  const q = r.positions.get(b)!
  return Math.hypot(p.x - q.x, p.y - q.y)
}

function expectNoOverlap(r: RadialLayoutResult) {
  const ids = [...r.positions.keys()]
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const min = r.radii.get(ids[i])! + r.radii.get(ids[j])!
      expect(dist(r, ids[i], ids[j]), `${ids[i]} / ${ids[j]}`).toBeGreaterThanOrEqual(min)
    }
  }
}

/** No tree link runs through a circle other than its own two ends. */
function expectLinksClear(r: RadialLayoutResult, edges: Edge<EdgeData>[]) {
  for (const e of edges.filter((x) => r.treeEdgeIds.has(x.id))) {
    const p = r.positions.get(e.source)!
    const q = r.positions.get(e.target)!
    for (const [id, c] of r.positions) {
      if (id === e.source || id === e.target) continue
      const dx = q.x - p.x
      const dy = q.y - p.y
      const t = Math.max(0, Math.min(1, ((c.x - p.x) * dx + (c.y - p.y) * dy) / (dx * dx + dy * dy)))
      const gapToLink = Math.hypot(p.x + t * dx - c.x, p.y + t * dy - c.y)
      expect(gapToLink, `${e.id} through ${id}`).toBeGreaterThanOrEqual(r.radii.get(id)!)
    }
  }
}

/** No two tree links cross (links sharing a node may meet there). */
function expectNoCrossingLinks(r: RadialLayoutResult, edges: Edge<EdgeData>[]) {
  const segs = edges.filter((e) => r.treeEdgeIds.has(e.id)).map((e) => ({ e, p: r.positions.get(e.source)!, q: r.positions.get(e.target)! }))
  const orient = (a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }) =>
    Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x))
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      const s = segs[i]
      const t = segs[j]
      const crosses = orient(s.p, s.q, t.p) * orient(s.p, s.q, t.q) < 0 && orient(t.p, t.q, s.p) * orient(t.p, t.q, s.q) < 0
      expect(crosses, `${s.e.id} crosses ${t.e.id}`).toBe(false)
    }
  }
}

/** Star: `hub` with `n` leaves, leaves ordered left to right. */
function star(hub: string, n: number, hubType: NodeType = 'router') {
  const nodes = [node(hub, hubType)]
  const edges: Edge<EdgeData>[] = []
  for (let i = 0; i < n; i++) {
    nodes.push(node(`${hub}${i}`, 'server', i * 100))
    edges.push(link(hub, `${hub}${i}`))
  }
  return { nodes, edges }
}

describe('computeRadialLayout — angles', () => {
  it('puts a single child of the root straight down', () => {
    const r = computeRadialLayout([node('r', 'router'), node('a')], [link('r', 'a')])
    expect(r.positions.get('r')).toEqual({ x: 0, y: 0 })
    expect(angle(r, 'r', 'a')).toBe(90)
  })

  it.each([
    [2, [90, 270]],
    [3, [90, 210, 330]],
    [4, [90, 180, 270, 0]],
  ])('spreads %i root children evenly from straight down', (n, expected) => {
    const { nodes, edges } = star('r', n)
    const r = computeRadialLayout(nodes, edges)
    expect(Array.from({ length: n }, (_, i) => angle(r, 'r', `r${i}`))).toEqual(expected)
  })

  it('counts the parent link as one of the slots of a non-root node', () => {
    // root → a (straight down) → a0, a1: three links at a, 120° apart.
    const nodes = [node('r', 'router'), node('a'), node('a0', 'server', 0), node('a1', 'server', 100)]
    const edges = [link('r', 'a'), link('a', 'a0'), link('a', 'a1')]
    const r = computeRadialLayout(nodes, edges)
    expect(angle(r, 'a', 'r')).toBe(270)
    expect(angle(r, 'a', 'a0')).toBe(30)
    expect(angle(r, 'a', 'a1')).toBe(150)
  })

  it('continues a chain of single children in a straight line', () => {
    const nodes = [node('r', 'router'), node('a'), node('b'), node('c')]
    const r = computeRadialLayout(nodes, [link('r', 'a'), link('a', 'b'), link('b', 'c')])
    expect(angle(r, 'r', 'a')).toBe(90)
    expect(angle(r, 'a', 'b')).toBe(90)
    expect(angle(r, 'b', 'c')).toBe(90)
  })

  it('turns the whole snowflake with rotation', () => {
    const { nodes, edges } = star('r', 2)
    const r = computeRadialLayout(nodes, edges, { rotation: 0 })
    expect(angle(r, 'r', 'r0')).toBe(0)
    expect(angle(r, 'r', 'r1')).toBe(180)
  })

  it('orders siblings by their x on the free canvas', () => {
    const nodes = [node('r', 'router'), node('right', 'server', 500), node('left', 'server', -500)]
    const r = computeRadialLayout(nodes, [link('r', 'right'), link('r', 'left')])
    expect(angle(r, 'r', 'left')).toBe(90)
    expect(angle(r, 'r', 'right')).toBe(270)
  })
})

describe('computeRadialLayout — spacing', () => {
  it('sizes circles by depth', () => {
    const nodes = [node('r', 'router'), node('a'), node('b')]
    const r = computeRadialLayout(nodes, [link('r', 'a'), link('a', 'b')])
    expect(r.radii.get('r')).toBe(defaultRadiusAtDepth(0))
    expect(r.radii.get('a')).toBe(defaultRadiusAtDepth(1))
    expect(r.radii.get('b')).toBe(defaultRadiusAtDepth(2))
    expect(r.depths.get('b')).toBe(2)
  })

  it('keeps a gap between a leaf and its parent', () => {
    const r = computeRadialLayout([node('r', 'router'), node('a')], [link('r', 'a')])
    expect(dist(r, 'r', 'a')).toBeCloseTo(defaultRadiusAtDepth(0) + defaultRadiusAtDepth(1) + DEFAULT_RADIAL_GAP)
  })

  it('lengthens links when many siblings share the circle', () => {
    const small = star('r', 3)
    const big = star('r', 30)
    const a = computeRadialLayout(small.nodes, small.edges)
    const b = computeRadialLayout(big.nodes, big.edges)
    expect(dist(b, 'r', 'r0')).toBeGreaterThan(dist(a, 'r', 'r0'))
    expectNoOverlap(b)
  })

  it('never overlaps circles on an unbalanced tree', () => {
    // A deep, bushy branch next to a lone leaf, with fan-out at every level.
    const nodes = [node('r', 'router'), node('lone', 'server', -100)]
    const edges = [link('r', 'lone')]
    const grow = (id: string, depth: number) => {
      if (depth === 0) return
      for (let i = 0; i < 3; i++) {
        const c = `${id}.${i}`
        nodes.push(node(c, 'server', i * 10))
        edges.push(link(id, c))
        grow(c, depth - 1)
      }
    }
    nodes.push(node('big', 'switch', 100))
    edges.push(link('r', 'big'))
    grow('big', 3)
    for (const spacing of ['symmetric', 'compact'] as const) {
      const r = computeRadialLayout(nodes, edges, { spacing })
      expectNoOverlap(r)
      expectLinksClear(r, edges)
    }
  })

  it('uses one link length per depth in symmetric mode only', () => {
    // r → a (6 leaves) and r → b (1 leaf): a needs longer links than b.
    const nodes = [node('r', 'router'), node('a', 'switch', 0), node('b', 'switch', 100), node('b0')]
    const edges = [link('r', 'a'), link('r', 'b'), link('b', 'b0')]
    for (let i = 0; i < 6; i++) {
      nodes.push(node(`a${i}`, 'server', i))
      edges.push(link('a', `a${i}`))
    }
    const sym = computeRadialLayout(nodes, edges, { spacing: 'symmetric' })
    expect(dist(sym, 'a', 'a0')).toBeCloseTo(dist(sym, 'b', 'b0'))
    const compact = computeRadialLayout(nodes, edges, { spacing: 'compact' })
    expect(dist(compact, 'b', 'b0')).toBeLessThan(dist(compact, 'a', 'a0'))
    expectNoOverlap(sym)
    expectNoOverlap(compact)
  })
})

describe('computeRadialLayout — compact', () => {
  it('lets a big branch reach out without pushing its leaf siblings', () => {
    const nodes = [node('r', 'router'), node('leaf', 'server', 0), node('big', 'switch', 100)]
    const edges = [link('r', 'leaf'), link('r', 'big')]
    for (let i = 0; i < 8; i++) {
      nodes.push(node(`b${i}`, 'server', i))
      edges.push(link('big', `b${i}`))
    }
    const compact = computeRadialLayout(nodes, edges, { spacing: 'compact' })
    expect(dist(compact, 'r', 'leaf')).toBeCloseTo(defaultRadiusAtDepth(0) + defaultRadiusAtDepth(1) + DEFAULT_RADIAL_GAP)
    expect(dist(compact, 'r', 'big')).toBeGreaterThan(dist(compact, 'r', 'leaf'))
    const sym = computeRadialLayout(nodes, edges, { spacing: 'symmetric' })
    expect(dist(sym, 'r', 'leaf')).toBeCloseTo(dist(sym, 'r', 'big'))
    expectNoOverlap(compact)
    expectNoOverlap(sym)
  })
})

describe('computeRadialLayout — real subtree shapes', () => {
  it('keeps a straight chain close instead of treating it as a disc around its head', () => {
    // Root with 9 leaves and one chain head → mid → tail, all in a straight line.
    const { nodes, edges } = star('r', 9)
    nodes.push(node('head', 'switch', 1000), node('mid'), node('tail'))
    edges.push(link('r', 'head'), link('head', 'mid'), link('mid', 'tail'))
    const r = computeRadialLayout(nodes, edges, { spacing: 'compact' })
    // Just past the ring of leaves; a disc around the head put it ~1100 out.
    expect(dist(r, 'r', 'head')).toBeLessThan(dist(r, 'r', 'r0') * 1.3)
    expectNoOverlap(r)
    expectLinksClear(r, edges)
  })

  it('never overlaps nor crosses a link on random trees', () => {
    let seed = 42
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
    for (let run = 0; run < 25; run++) {
      const nodes = [node('n0', 'router')]
      const edges: Edge<EdgeData>[] = []
      const count = 5 + Math.floor(rand() * 40)
      for (let i = 1; i < count; i++) {
        // Skewed parent pick: a few hubs and some long chains.
        const parent = `n${Math.floor(rand() ** 2 * i)}`
        nodes.push(node(`n${i}`, 'server', rand() * 1000))
        edges.push(link(parent, `n${i}`))
      }
      for (const spacing of ['symmetric', 'compact'] as const) {
        const r = computeRadialLayout(nodes, edges, { spacing })
        expectNoOverlap(r)
        expectLinksClear(r, edges)
        expectNoCrossingLinks(r, edges)
      }
    }
  })

  it('keeps a big branch just past a ring of leaves, not out of a narrow wedge (#687 review)', () => {
    // A Zigbee coordinator: 26 plain devices and one router carrying 11 more.
    const { nodes, edges } = star('coord', 26)
    nodes.push(node('lidl', 'switch', 1300))
    edges.push(link('coord', 'lidl'))
    for (let i = 0; i < 11; i++) {
      nodes.push(node(`l${i}`, 'server', i))
      edges.push(link('lidl', `l${i}`))
    }
    const r = computeRadialLayout(nodes, edges, { spacing: 'compact' })
    const ring = dist(r, 'coord', 'coord0')
    // The leaves keep one ring...
    for (let i = 1; i < 26; i++) expect(dist(r, 'coord', `coord${i}`)).toBeCloseTo(ring)
    // ...and the branch sits just past it — a narrow-wedge rule put it ~3.5 rings out.
    expect(dist(r, 'coord', 'lidl')).toBeLessThan(ring * 2)
    expectNoOverlap(r)
    expectLinksClear(r, edges)
    expectNoCrossingLinks(r, edges)
  })
})

describe('computeRadialLayout — graph shape', () => {
  it('lays a cycle out as a tree and reports the closing link as extra', () => {
    const nodes = [node('r', 'router'), node('a', 'switch', 0), node('b', 'switch', 100)]
    const edges = [link('r', 'a'), link('r', 'b'), link('a', 'b')]
    const r = computeRadialLayout(nodes, edges)
    expect([...r.treeEdgeIds].sort()).toEqual(['r-a', 'r-b'])
    expect([...r.extraEdgeIds]).toEqual(['a-b'])
  })

  it('treats a nested VM as a child of its host, link or not', () => {
    const nodes = [node('r', 'router'), node('pve', 'proxmox'), node('vm', 'vm', 0, 'pve')]
    const r = computeRadialLayout(nodes, [link('r', 'pve')])
    expect(r.depths.get('vm')).toBe(2)
    expect(r.containmentLinks).toEqual([{ source: 'pve', target: 'vm' }])
  })

  it('draws no containment link where a real edge already joins host and child', () => {
    const nodes = [node('r', 'router'), node('pve', 'proxmox'), node('vm', 'vm', 0, 'pve')]
    const r = computeRadialLayout(nodes, [link('r', 'pve'), link('pve', 'vm')])
    expect(r.containmentLinks).toEqual([])
    expect(r.treeEdgeIds.has('pve-vm')).toBe(true)
  })

  it('leaves canvas furniture and its links out', () => {
    const nodes = [node('r', 'router'), node('zone', 'groupRect'), node('t', 'text'), node('a', 'server', 0, 'zone')]
    const r = computeRadialLayout(nodes, [link('r', 'a'), link('r', 'zone')])
    expect([...r.positions.keys()].sort()).toEqual(['a', 'r'])
    expect(r.extraEdgeIds.size + r.treeEdgeIds.size).toBe(1)
  })

  it('gives each island its own root, side by side without overlap', () => {
    const nodes = [node('r', 'router'), node('a'), node('lonely', 'nas'), node('x'), node('y')]
    const edges = [link('r', 'a'), link('x', 'y')]
    const r = computeRadialLayout(nodes, edges)
    expect(r.rootIds).toHaveLength(3)
    expect(r.rootIds).toContain('r')
    expectNoOverlap(r)
  })

  it('picks the ISP, then the router, then the busiest node as root', () => {
    const isp = computeRadialLayout([node('s', 'switch'), node('i', 'isp'), node('ro', 'router')], [link('s', 'i'), link('s', 'ro')])
    expect(isp.rootIds).toEqual(['i'])
    const busy = star('hub', 3, 'switch')
    const tail = node('tail')
    const r = computeRadialLayout([tail, ...busy.nodes], [link('tail', 'hub0'), ...busy.edges])
    expect(r.rootIds).toEqual(['hub'])
  })

  it('honours a chosen root', () => {
    const nodes = [node('r', 'router'), node('a'), node('b')]
    const r = computeRadialLayout(nodes, [link('r', 'a'), link('a', 'b')], { rootId: 'b' })
    expect(r.rootIds).toEqual(['b'])
    expect(r.positions.get('b')).toEqual({ x: 0, y: 0 })
    expect(r.depths.get('r')).toBe(2)
  })

  it('ignores a chosen root that is not on the canvas', () => {
    const r = computeRadialLayout([node('r', 'router'), node('a')], [link('r', 'a')], { rootId: 'gone' })
    expect(r.rootIds).toEqual(['r'])
  })

  it('handles an empty canvas', () => {
    const r = computeRadialLayout([], [])
    expect(r.positions.size).toBe(0)
    expect(r.rootIds).toEqual([])
  })
})

describe('computeRadialLayout — label angles', () => {
  const deg = (r: RadialLayoutResult, id: string) => Math.round((((r.labelAngles.get(id)! * 180) / Math.PI) % 360 + 360) % 360)

  it('puts a lone root label below', () => {
    expect(deg(computeRadialLayout([node('r')], []), 'r')).toBe(90)
  })

  it('puts the label of a root with one child above, away from the link', () => {
    expect(deg(computeRadialLayout([node('r', 'router'), node('a')], [link('r', 'a')]), 'r')).toBe(270)
  })

  it('puts a leaf label straight away from its parent', () => {
    const r = computeRadialLayout([node('r', 'router'), node('a')], [link('r', 'a')])
    expect(deg(r, 'a')).toBe(90)
  })

  it('puts a branching node label halfway between two of its links', () => {
    // a: parent link at 270°, children at 30° and 150° → label at 330°.
    const nodes = [node('r', 'router'), node('a'), node('a0', 'server', 0), node('a1', 'server', 100)]
    const r = computeRadialLayout(nodes, [link('r', 'a'), link('a', 'a0'), link('a', 'a1')])
    expect(deg(r, 'a')).toBe(330)
    // Root with two children (90°, 270°) → 180°.
    const s = star('h', 2)
    expect(deg(computeRadialLayout(s.nodes, s.edges), 'h')).toBe(180)
  })
})

describe('radialEdgePath', () => {
  it('runs a tree link straight from rim to rim', () => {
    expect(radialEdgePath({ sx: 0, sy: 0, sr: 10, tx: 100, ty: 0, tr: 20, extra: false })).toBe('M 10 0 L 80 0')
  })

  it('bows an extra link out to one side', () => {
    const d = radialEdgePath({ sx: 0, sy: 0, sr: 10, tx: 100, ty: 0, tr: 10, extra: true })
    expect(d).toBe('M 10 0 Q 50 15 90 0')
  })

  it('survives two circles on the same spot', () => {
    expect(radialEdgePath({ sx: 5, sy: 5, sr: 10, tx: 5, ty: 5, tr: 10, extra: false })).not.toContain('NaN')
  })
})

describe('radialBounds', () => {
  it('is null on an empty canvas', () => {
    expect(radialBounds(computeRadialLayout([], []))).toBeNull()
  })

  it('holds every circle with room for its label', () => {
    const r = computeRadialLayout([node('r', 'router'), node('a')], [link('r', 'a')])
    const b = radialBounds(r)!
    const a = r.positions.get('a')!
    expect(b.x).toBeLessThan(-defaultRadiusAtDepth(0))
    expect(b.y).toBeLessThan(-defaultRadiusAtDepth(0))
    expect(b.y + b.height).toBeGreaterThan(a.y + defaultRadiusAtDepth(1))
  })
})

describe('radialTopologyKey', () => {
  const base = () => ({ nodes: [node('r', 'router'), node('a', 'server', 10)], edges: [link('r', 'a')] })
  const key = (x: ReturnType<typeof base>) => radialTopologyKey(x.nodes, x.edges)

  it('ignores what the layout does not read: status, label, y', () => {
    const before = key(base())
    const after = base()
    after.nodes[1] = { ...after.nodes[1], position: { x: 10, y: 999 }, data: { ...after.nodes[1].data, status: 'online', label: 'NAS' } }
    expect(key(after)).toBe(before)
  })

  it('changes with a link, a type, a nesting or the sibling order', () => {
    const before = key(base())
    const linked = base(); linked.edges.push(link('a', 'r'))
    const typed = base(); typed.nodes[1] = node('a', 'isp', 10)
    const nested = base(); nested.nodes[1] = node('a', 'server', 10, 'r')
    const moved = base(); moved.nodes[1] = node('a', 'server', -10)
    for (const x of [linked, typed, nested, moved]) expect(key(x)).not.toBe(before)
  })
})

describe('computeRadialLayout — hand placement', () => {
  const tree = () => {
    const { nodes, edges } = star('r', 6)
    nodes.push(node('b0', 'server', 10), node('b1', 'server', 11))
    edges.push(link('r0', 'b0'), link('r0', 'b1'))
    return { nodes, edges }
  }

  it('puts a dragged branch at the length it was dropped, angle unchanged', () => {
    const { nodes, edges } = tree()
    const auto = computeRadialLayout(nodes, edges, { spacing: 'compact' })
    const r = computeRadialLayout(nodes, edges, { spacing: 'compact', lengths: { r0: 600 } })
    expect(dist(r, 'r', 'r0')).toBeCloseTo(600)
    expect(angle(r, 'r', 'r0')).toBe(angle(auto, 'r', 'r0'))
    // The branch moves whole.
    expect(dist(r, 'r0', 'b0')).toBeCloseTo(dist(auto, 'r0', 'b0'))
  })

  it('lets its siblings clear a branch dropped among them', () => {
    const { nodes, edges } = tree()
    for (const spacing of ['compact', 'symmetric'] as const) {
      const r = computeRadialLayout(nodes, edges, { spacing, lengths: { r0: 130 } })
      expectNoOverlap(r)
      expectLinksClear(r, edges)
    }
  })

  it('never puts a hand-set link inside the circles it joins', () => {
    const r = computeRadialLayout(...Object.values(tree()) as [Node<NodeData>[], Edge<EdgeData>[]], { lengths: { r0: 1 } })
    expect(dist(r, 'r', 'r0')).toBeCloseTo(minRadialLength(defaultRadiusAtDepth(0), defaultRadiusAtDepth(1)))
  })

  it('moves a dragged island whole, and only it', () => {
    const nodes = [node('r', 'router'), node('a'), node('x'), node('y')]
    const edges = [link('r', 'a'), link('x', 'y')]
    const auto = computeRadialLayout(nodes, edges)
    const moved = computeRadialLayout(nodes, edges, { offsets: { x: { x: -50, y: 300 } } })
    for (const id of ['x', 'y']) {
      expect(moved.positions.get(id)).toEqual({ x: auto.positions.get(id)!.x - 50, y: auto.positions.get(id)!.y + 300 })
    }
    for (const id of ['r', 'a']) expect(moved.positions.get(id)).toEqual(auto.positions.get(id))
  })

  it('ignores placements naming nodes it does not lay out', () => {
    const { nodes, edges } = tree()
    const auto = computeRadialLayout(nodes, edges)
    const r = computeRadialLayout(nodes, edges, { lengths: { gone: 900 }, offsets: { gone: { x: 9, y: 9 } } })
    expect(r.positions).toEqual(auto.positions)
  })

  it('exposes the tree, and a node\'s subtree', () => {
    const { nodes, edges } = tree()
    const r = computeRadialLayout(nodes, edges)
    expect(r.parents.get('b0')).toBe('r0')
    expect(r.parents.has('r')).toBe(false)
    expect(radialSubtree(r, 'r0').sort()).toEqual(['b0', 'b1', 'r0'])
    expect(radialSubtree(r, 'r')).toHaveLength(nodes.length)
  })
})

describe('radialDrag', () => {
  const laid = () => {
    const { nodes, edges } = star('r', 3)
    nodes.push(node('b0', 'server', 10))
    edges.push(link('r0', 'b0'))
    return computeRadialLayout(nodes, edges)
  }

  it('slides a branch along its link, wherever the pointer goes sideways', () => {
    const r = laid()
    const p = r.positions.get('r')!
    const c = r.positions.get('r0')! // straight below the root
    const drag = radialDrag(r, 'r0', { x: c.x + 80, y: c.y + 50 })!
    expect(drag.ids.sort()).toEqual(['b0', 'r0'])
    expect(drag.dx).toBeCloseTo(0)
    expect(drag.dy).toBeCloseTo(50)
    expect(drag.commit).toEqual({ kind: 'length', id: 'r0', length: expect.closeTo(c.y - p.y + 50) })
  })

  it('stops a branch short of its parent circle', () => {
    const r = laid()
    const drag = radialDrag(r, 'r0', r.positions.get('r')!)!
    expect(drag.commit).toMatchObject({ kind: 'length', length: minRadialLength(r.radii.get('r')!, r.radii.get('r0')!) })
  })

  it('moves an island freely from its centre', () => {
    const r = laid()
    const drag = radialDrag(r, 'r', { x: 30, y: -40 })!
    expect(drag.ids).toHaveLength(5)
    expect(drag.commit).toEqual({ kind: 'offset', rootId: 'r', dx: 30, dy: -40 })
  })

  it('ignores a node it did not lay out', () => {
    expect(radialDrag(laid(), 'gone', { x: 0, y: 0 })).toBeNull()
  })
})
