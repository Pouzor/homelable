import type { RadialSpacing } from '@/utils/radialLayout'

/**
 * How one design is drawn: hand-placed (the free canvas) or as the radial
 * snowflake of `utils/radialLayout`. A view only: the radial view computes its
 * positions and never writes them back, so switching to it and back leaves the
 * hand-made layout exactly as it was.
 *
 * Stored per design, beside the floor plan, in the canvas state's `viewport`
 * blob (`viewport.radial`) — and in the standalone canvas entry. It comes back
 * from storage untyped, so `parseRadialView` narrows every field.
 */
export interface RadialViewSettings {
  enabled: boolean
  spacing: RadialSpacing
  /** Chosen centre; null lets the layout pick one. */
  rootId: string | null
  /** Link lengths the user set by dragging a branch, by the id of the node the link leads to. */
  lengths: Record<string, number>
  /** Where the user dragged whole islands, by the id of the island's centre. */
  offsets: Record<string, { x: number; y: number }>
}

export const DEFAULT_RADIAL_VIEW: RadialViewSettings = {
  enabled: false, spacing: 'symmetric', rootId: null, lengths: {}, offsets: {},
}

const SPACINGS: ReadonlySet<string> = new Set<RadialSpacing>(['symmetric', 'compact'])

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

function parseLengths(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => finite(v) && v > 0)) as Record<string, number>
}

function parseOffsets(raw: unknown): Record<string, { x: number; y: number }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, { x: number; y: number }> = {}
  for (const [id, v] of Object.entries(raw)) {
    const p = v as { x?: unknown; y?: unknown } | null
    if (p && finite(p.x) && finite(p.y)) out[id] = { x: p.x, y: p.y }
  }
  return out
}

/** Settings from storage; anything missing or malformed falls back to the default. */
export function parseRadialView(raw: unknown): RadialViewSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_RADIAL_VIEW }
  const r = raw as Record<string, unknown>
  return {
    enabled: r.enabled === true,
    spacing: typeof r.spacing === 'string' && SPACINGS.has(r.spacing) ? (r.spacing as RadialSpacing) : DEFAULT_RADIAL_VIEW.spacing,
    rootId: typeof r.root_id === 'string' && r.root_id !== '' ? r.root_id : null,
    lengths: parseLengths(r.lengths),
    offsets: parseOffsets(r.offsets),
  }
}

/**
 * Wire shape (snake_case, like the rest of the canvas state), or undefined when
 * the settings are the default — a design never put in radial stores nothing.
 * Hand placements are sent only when there are some.
 */
export interface RadialViewWire {
  enabled: boolean
  spacing: RadialSpacing
  root_id: string | null
  lengths?: Record<string, number>
  offsets?: Record<string, { x: number; y: number }>
}

export function serializeRadialView(view: RadialViewSettings): RadialViewWire | undefined {
  if (sameRadialView(view, DEFAULT_RADIAL_VIEW)) return undefined
  return {
    enabled: view.enabled,
    spacing: view.spacing,
    root_id: view.rootId,
    ...(Object.keys(view.lengths).length ? { lengths: view.lengths } : {}),
    ...(Object.keys(view.offsets).length ? { offsets: view.offsets } : {}),
  }
}

function sameRecord<T>(a: Record<string, T>, b: Record<string, T>, same: (x: T, y: T) => boolean): boolean {
  const ka = Object.keys(a)
  return ka.length === Object.keys(b).length && ka.every((k) => k in b && same(a[k], b[k]))
}

export function sameRadialView(a: RadialViewSettings, b: RadialViewSettings): boolean {
  return a.enabled === b.enabled && a.spacing === b.spacing && a.rootId === b.rootId
    && sameRecord(a.lengths, b.lengths, (x, y) => x === y)
    && sameRecord(a.offsets, b.offsets, (x, y) => x.x === y.x && x.y === y.y)
}

/** Has the user placed anything by hand? */
export function hasHandPlacement(view: RadialViewSettings): boolean {
  return Object.keys(view.lengths).length > 0 || Object.keys(view.offsets).length > 0
}
