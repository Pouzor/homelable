import { describe, it, expect, vi } from 'vitest'

vi.mock('@/api/client', () => ({
  proxmoxApi: {}, unraidApi: {}, xcpngApi: {}, zigbeeApi: {}, zwaveApi: {}, unifiApi: {}, omadaApi: {},
  tailscaleApi: {}, snmpApi: {}, opnsenseApi: {},
}))

import { XCPNG_SYNC } from '../autoSyncSpecs'

describe('XCPNG_SYNC', () => {
  it('has no options beyond the activation and interval', () => {
    expect(XCPNG_SYNC.initial).toEqual({})
    expect(XCPNG_SYNC.extra({ host: 'xo.lan', verify_tls: false, sync_enabled: true, sync_interval: 600, credentials_configured: true })).toEqual({})
  })

  it('reports a started sync', () => {
    expect(XCPNG_SYNC.synced?.({} as never)).toBe('XCP-ng sync started')
  })
})
