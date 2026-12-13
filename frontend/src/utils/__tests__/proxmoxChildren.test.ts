import { describe, it, expect } from 'vitest'
import { childrenSummary } from '../proxmoxChildren'
import type { InventoryEntry } from '@/types'

const entry = (type: string | null, suggested_type: string | null = null) =>
  ({ id: Math.random().toString(), type, suggested_type }) as unknown as InventoryEntry

describe('childrenSummary', () => {
  it('counts guests alone when no bridge was imported', () => {
    expect(childrenSummary([entry('vm'), entry('lxc')], 'guest')).toBe('2 guests')
    expect(childrenSummary([entry('vm')], 'guest')).toBe('1 guest')
  })

  it('counts bridges apart, by type or suggested type', () => {
    expect(childrenSummary([entry('vm'), entry(null, 'switch'), entry('switch')], 'guest')).toBe('1 guest and 2 bridges')
  })

  it('names only the bridges when there are no guests', () => {
    expect(childrenSummary([entry(null, 'switch')], 'guest')).toBe('1 bridge')
  })
})
