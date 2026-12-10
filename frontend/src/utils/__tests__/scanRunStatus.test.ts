import { describe, it, expect } from 'vitest'
import { runStatusColor, runStatusToken } from '../scanRunStatus'
import { THEMES } from '../themes'

describe('runStatusToken', () => {
  it.each([
    ['done', 'online'],
    ['running', 'pending'],
    ['error', 'offline'],
    ['cancelled', 'unknown'],
    ['something-new', 'unknown'],
  ])('maps %s to %s', (status, token) => {
    expect(runStatusToken(status)).toBe(token)
  })
})

describe('runStatusColor', () => {
  it('reads the colour from the given theme, not a fixed palette', () => {
    for (const theme of Object.values(THEMES)) {
      const c = theme.colors.statusColors
      expect(runStatusColor('done', c)).toBe(c.online)
      expect(runStatusColor('running', c)).toBe(c.pending)
      expect(runStatusColor('error', c)).toBe(c.offline)
      expect(runStatusColor('cancelled', c)).toBe(c.unknown)
    }
  })

  it('differs between two themes with different palettes', () => {
    expect(runStatusColor('done', THEMES.light.colors.statusColors))
      .not.toBe(runStatusColor('done', THEMES.neon.colors.statusColors))
  })
})
