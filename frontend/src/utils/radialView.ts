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
}

export const DEFAULT_RADIAL_VIEW: RadialViewSettings = { enabled: false, spacing: 'symmetric', rootId: null }

const SPACINGS: ReadonlySet<string> = new Set<RadialSpacing>(['symmetric', 'compact'])

/** Settings from storage; anything missing or malformed falls back to the default. */
export function parseRadialView(raw: unknown): RadialViewSettings {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_RADIAL_VIEW }
  const r = raw as Record<string, unknown>
  return {
    enabled: r.enabled === true,
    spacing: typeof r.spacing === 'string' && SPACINGS.has(r.spacing) ? (r.spacing as RadialSpacing) : DEFAULT_RADIAL_VIEW.spacing,
    rootId: typeof r.root_id === 'string' && r.root_id !== '' ? r.root_id : null,
  }
}

/**
 * Wire shape (snake_case, like the rest of the canvas state), or undefined when
 * the settings are the default — a design never put in radial stores nothing.
 */
export interface RadialViewWire { enabled: boolean; spacing: RadialSpacing; root_id: string | null }

export function serializeRadialView(view: RadialViewSettings): RadialViewWire | undefined {
  if (sameRadialView(view, DEFAULT_RADIAL_VIEW)) return undefined
  return { enabled: view.enabled, spacing: view.spacing, root_id: view.rootId }
}

export function sameRadialView(a: RadialViewSettings, b: RadialViewSettings): boolean {
  return a.enabled === b.enabled && a.spacing === b.spacing && a.rootId === b.rootId
}
