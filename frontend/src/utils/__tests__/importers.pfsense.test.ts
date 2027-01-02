import { describe, it, expect } from 'vitest'
import { IMPORTER, IMPORTERS, importerOfRun, importerOfSource } from '../importers'
import { SOURCE_META, orderedSources, sourceBuckets } from '../deviceSources'
import type { InventoryEntry } from '@/components/modals/InventoryDeviceModal'

const device = (over: Partial<InventoryEntry>) => ({ id: 'd', status: 'pending', ...over }) as InventoryEntry

describe('pfSense importer', () => {
  it('files the firewall and its clients under one bucket', () => {
    expect(importerOfSource('pfsense')?.key).toBe('pfsense')
    expect(importerOfSource('pfsense-client')?.key).toBe('pfsense')
    expect([...sourceBuckets(device({ discovery_sources: ['pfsense-client'] }))]).toEqual(['pfsense'])
  })

  it('names its Scan History runs and its inventory badge', () => {
    expect(importerOfRun('pfsense')).toBe(IMPORTER.pfsense)
    expect(SOURCE_META.pfsense).toEqual({ color: IMPORTER.pfsense.accent, label: 'PFSENSE' })
  })

  it('badges a scanned device the firewall also knows under both sources, IP first', () => {
    expect(orderedSources(device({ discovery_sources: ['pfsense-client', 'arp'] }))).toEqual(['ip', 'pfsense'])
  })

  it('sits right after OPNsense in the picker', () => {
    const keys = IMPORTERS.map((i) => i.key)
    expect(keys.indexOf('pfsense')).toBe(keys.indexOf('opnsense') + 1)
    expect(IMPORTER.pfsense.tile.brandSlug).toBe('pfsense')
  })
})
