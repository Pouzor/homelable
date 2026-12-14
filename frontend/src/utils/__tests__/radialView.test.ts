import { describe, it, expect } from 'vitest'
import { DEFAULT_RADIAL_VIEW, parseRadialView, sameRadialView, serializeRadialView } from '../radialView'

describe('parseRadialView', () => {
  it('reads stored settings', () => {
    expect(parseRadialView({ enabled: true, spacing: 'compact', root_id: 'n1' }))
      .toEqual({ enabled: true, spacing: 'compact', rootId: 'n1' })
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
    const view = { enabled: true, spacing: 'compact' as const, rootId: 'n1' }
    const wire = serializeRadialView(view)
    expect(wire).toEqual({ enabled: true, spacing: 'compact', root_id: 'n1' })
    expect(parseRadialView(wire)).toEqual(view)
  })

  it('keeps settings chosen while the free view is on', () => {
    // Back on the free canvas, the radial spacing and centre wait for the next switch.
    expect(serializeRadialView({ enabled: false, spacing: 'compact', rootId: null }))
      .toEqual({ enabled: false, spacing: 'compact', root_id: null })
  })
})

describe('sameRadialView', () => {
  it('compares field by field', () => {
    expect(sameRadialView(DEFAULT_RADIAL_VIEW, { ...DEFAULT_RADIAL_VIEW })).toBe(true)
    expect(sameRadialView(DEFAULT_RADIAL_VIEW, { ...DEFAULT_RADIAL_VIEW, rootId: 'x' })).toBe(false)
  })
})
