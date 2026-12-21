import { describe, it, expect } from 'vitest'
import { IMPORTER, IMPORTERS, importerOfRun, importerOfSource } from '../importers'
import { SOURCE_META, sourceBuckets } from '../deviceSources'
import type { InventoryEntry } from '@/components/modals/InventoryDeviceModal'

const device = (over: Partial<InventoryEntry>) => ({ id: 'd', status: 'pending', ...over }) as InventoryEntry

describe('XCP-ng importer', () => {
  it('files its hosts and VMs under one bucket', () => {
    expect(importerOfSource('xcpng')?.key).toBe('xcpng')
    expect([...sourceBuckets(device({ discovery_sources: ['xcpng'] }))]).toEqual(['xcpng'])
  })

  it('names its Scan History runs and its inventory badge', () => {
    expect(importerOfRun('xcpng')).toBe(IMPORTER.xcpng)
    expect(SOURCE_META.xcpng).toEqual({ color: IMPORTER.xcpng.accent, label: 'XCP-NG' })
  })

  it('sits right after Unraid in the picker', () => {
    const keys = IMPORTERS.map((i) => i.key)
    expect(keys.indexOf('xcpng')).toBe(keys.indexOf('unraid') + 1)
  })
})
