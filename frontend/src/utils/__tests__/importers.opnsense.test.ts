import { describe, it, expect } from 'vitest'
import { IMPORTER, IMPORTERS, importerOfRun, importerOfSource } from '../importers'
import { SOURCE_META, orderedSources, sourceBuckets } from '../deviceSources'
import type { InventoryEntry } from '@/components/modals/InventoryDeviceModal'

const device = (over: Partial<InventoryEntry>) => ({ id: 'd', status: 'pending', ...over }) as InventoryEntry

describe('OPNsense importer', () => {
  it('files the firewall and its clients under one bucket', () => {
    expect(importerOfSource('opnsense')?.key).toBe('opnsense')
    expect(importerOfSource('opnsense-client')?.key).toBe('opnsense')
    expect([...sourceBuckets(device({ discovery_sources: ['opnsense-client'] }))]).toEqual(['opnsense'])
  })

  it('names its Scan History runs and its inventory badge', () => {
    expect(importerOfRun('opnsense')).toBe(IMPORTER.opnsense)
    expect(SOURCE_META.opnsense).toEqual({ color: IMPORTER.opnsense.accent, label: 'OPNSENSE' })
  })

  it('badges a scanned device the firewall also knows under both sources, IP first', () => {
    expect(orderedSources(device({ discovery_sources: ['opnsense-client', 'arp'] }))).toEqual(['ip', 'opnsense'])
  })

  it('sits between the controllers and Tailscale in the picker', () => {
    const keys = IMPORTERS.map((i) => i.key)
    expect(keys.indexOf('opnsense')).toBe(keys.indexOf('omada') + 1)
    expect(IMPORTER.opnsense.tile.brandSlug).toBe('opnsense')
  })
})
