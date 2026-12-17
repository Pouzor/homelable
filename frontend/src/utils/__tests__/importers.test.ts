import { describe, it, expect } from 'vitest'
import { IMPORTER, IMPORTERS, importerOfRun, importerOfSource } from '../importers'
import { SOURCE_META, SOURCE_ORDER } from '../deviceSources'

describe('importers registry', () => {
  it('keys every importer once, sources included', () => {
    const keys = IMPORTERS.map((i) => i.key)
    expect(new Set(keys).size).toBe(keys.length)
    const sources = IMPORTERS.flatMap((i) => i.sources)
    expect(new Set(sources).size).toBe(sources.length)
  })

  it('files each discovery source under its importer', () => {
    expect(importerOfSource('unifi-client')?.key).toBe('unifi')
    expect(importerOfSource('omada-client')?.key).toBe('omada')
    expect(importerOfSource('arp')).toBeUndefined()
  })

  it('finds the importer of a Scan History run, and none for an IP scan', () => {
    expect(importerOfRun('tailscale')).toBe(IMPORTER.tailscale)
    expect(importerOfRun('ip')).toBeUndefined()
    expect(importerOfRun(undefined)).toBeUndefined()
    // A plain-object lookup would answer Object.prototype's members.
    expect(importerOfRun('constructor')).toBeUndefined()
  })

  it('gives every importer an inventory badge and a place in the badge order', () => {
    for (const i of IMPORTERS) {
      expect(SOURCE_META[i.key]).toEqual({ color: i.accent, label: i.name.toUpperCase() })
      expect(SOURCE_ORDER).toContain(i.key)
    }
    expect(SOURCE_ORDER[0]).toBe('ip')
  })
})

describe('SNMP importer', () => {
  it('files SNMP rows and runs under its own bucket', () => {
    expect(importerOfSource('snmp')?.key).toBe('snmp')
    expect(importerOfRun('snmp')).toBe(IMPORTER.snmp)
    expect(SOURCE_META.snmp.label).toBe('SNMP')
    expect(SOURCE_ORDER).toContain('snmp')
  })

  it('has no brand logo to fetch', () => {
    // A protocol, not a product: the picker draws its glyph directly.
    expect(IMPORTER.snmp.tile.brandSlug).toBeUndefined()
  })
})
