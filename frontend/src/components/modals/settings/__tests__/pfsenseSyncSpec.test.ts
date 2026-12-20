import { describe, it, expect, vi } from 'vitest'

vi.mock('@/api/client', () => ({
  proxmoxApi: {}, unraidApi: {}, zigbeeApi: {}, zwaveApi: {}, unifiApi: {}, omadaApi: {}, tailscaleApi: {},
  snmpApi: {}, opnsenseApi: {}, pfsenseApi: {},
}))

import { PFSENSE_SYNC, PFSENSE_SOURCES } from '../autoSyncSpecs'
import type { PfsenseConfigData } from '@/api/client'

describe('PFSENSE_SYNC', () => {
  it('starts from the server defaults: the firewall and its DHCP clients', () => {
    expect(PFSENSE_SYNC.initial.modes).toEqual({ infrastructure: true, dhcp_clients: true, arp_clients: false })
  })

  it('reads the saved modes', () => {
    const modes = { infrastructure: false, dhcp_clients: true, arp_clients: true }
    const config: PfsenseConfigData = {
      url: 'https://fw.lan', verify_tls: false, credentials_configured: true,
      sync_enabled: true, sync_interval: 600, modes,
    }
    expect(PFSENSE_SYNC.extra(config)).toEqual({ modes })
  })

  it('offers every mode the backend accepts', () => {
    expect(PFSENSE_SOURCES.map((s) => s.key)).toEqual(['infrastructure', 'dhcp_clients', 'arp_clients'])
  })
})
