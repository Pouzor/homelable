import { describe, it, expect } from 'vitest'
import { DEFAULT_RADIAL_VIEW, hasHandPlacement, parseRadialView, sameRadialView, serializeRadialView } from '../radialView'

describe('parseRadialView', () => {
  it('reads stored settings', () => {
    expect(parseRadialView({
      enabled: true, spacing: 'compact', root_id: 'n1', lengths: { a: 220 }, offsets: { r: { x: -300, y: 40 } },
    })).toEqual({ enabled: true, spacing: 'compact', rootId: 'n1', lengths: { a: 220 }, offsets: { r: { x: -300, y: 40 } } })
  })

  it.each([undefined, null, 'radial', 42, []])('falls back to the default for %p', (raw) => {
    expect(parseRadialView(raw)).toEqual(DEFAULT_RADIAL_VIEW)
  })

  it('narrows each malformed field on its own', () => {
    expect(parseRadialView({ enabled: 'yes', spacing: 'spiral', root_id: 7 })).toEqual(DEFAULT_RADIAL_VIEW)
    expect(parseRadialView({ enabled: true, root_id: '' })).toEqual({ ...DEFAULT_RADIAL_VIEW, enabled: true })
  })

  it('returns a fresh object, never the shared default', () => {
    expect(parseRadialView(null)).not.toBe(DEFAULT_RADIAL_VIEW)
  })
})

describe('serializeRadialView', () => {
  it('stores nothing for a design never put in radial', () => {
    expect(serializeRadialView(DEFAULT_RADIAL_VIEW)).toBeUndefined()
  })

  it('writes snake_case and round-trips through parse', () => {
    const view = { enabled: true, spacing: 'compact' as const, rootId: 'n1', lengths: { a: 220 }, offsets: { r: { x: 5, y: 6 } } }
    const wire = serializeRadialView(view)
    expect(wire).toEqual({ enabled: true, spacing: 'compact', root_id: 'n1', lengths: { a: 220 }, offsets: { r: { x: 5, y: 6 } } })
    expect(parseRadialView(wire)).toEqual(view)
  })

  it('keeps settings chosen while the free view is on', () => {
    // Back on the free canvas, the radial spacing and centre wait for the next switch.
    expect(serializeRadialView({ ...DEFAULT_RADIAL_VIEW, spacing: 'compact' }))
      .toEqual({ enabled: false, spacing: 'compact', root_id: null })
  })
})

describe('sameRadialView', () => {
  it('compares field by field', () => {
    expect(sameRadialView(DEFAULT_RADIAL_VIEW, { ...DEFAULT_RADIAL_VIEW })).toBe(true)
    expect(sameRadialView(DEFAULT_RADIAL_VIEW, { ...DEFAULT_RADIAL_VIEW, rootId: 'x' })).toBe(false)
  })
})

describe('hand placements', () => {
  it('drops malformed lengths and offsets one by one', () => {
    const v = parseRadialView({
      enabled: true,
      lengths: { ok: 200, neg: -5, nan: 'x', inf: Infinity },
      offsets: { ok: { x: 1, y: 2 }, half: { x: 1 }, bad: null },
    })
    expect(v.lengths).toEqual({ ok: 200 })
    expect(v.offsets).toEqual({ ok: { x: 1, y: 2 } })
    expect(parseRadialView({ lengths: [1, 2], offsets: 'x' })).toMatchObject({ lengths: {}, offsets: {} })
  })

  it('sends no empty placement maps', () => {
    expect(serializeRadialView({ ...DEFAULT_RADIAL_VIEW, enabled: true })).toEqual({ enabled: true, spacing: 'symmetric', root_id: null })
  })

  it('compares placements by value', () => {
    const a = { ...DEFAULT_RADIAL_VIEW, lengths: { x: 1 }, offsets: { r: { x: 1, y: 2 } } }
    expect(sameRadialView(a, { ...a, lengths: { x: 1 }, offsets: { r: { x: 1, y: 2 } } })).toBe(true)
    expect(sameRadialView(a, { ...a, lengths: { x: 2 } })).toBe(false)
    expect(sameRadialView(a, { ...a, offsets: { r: { x: 1, y: 3 } } })).toBe(false)
    expect(sameRadialView(a, { ...a, lengths: {} })).toBe(false)
  })

  it('tells whether anything was placed by hand', () => {
    expect(hasHandPlacement(DEFAULT_RADIAL_VIEW)).toBe(false)
    expect(hasHandPlacement({ ...DEFAULT_RADIAL_VIEW, lengths: { a: 1 } })).toBe(true)
    expect(hasHandPlacement({ ...DEFAULT_RADIAL_VIEW, offsets: { r: { x: 0, y: 0 } } })).toBe(true)
  })
})
