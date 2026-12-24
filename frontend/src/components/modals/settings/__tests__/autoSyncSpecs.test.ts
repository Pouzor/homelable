import { describe, it, expect, vi } from 'vitest'

vi.mock('@/api/client', () => ({
  proxmoxApi: {}, unraidApi: {}, zigbeeApi: {}, zwaveApi: {}, unifiApi: {}, omadaApi: {}, tailscaleApi: {}, opnsenseApi: {}, portainerApi: {},
  snmpApi: { getConfig: vi.fn(), saveConfig: vi.fn(), syncNow: vi.fn() },
}))

import { SNMP_SYNC } from '../autoSyncSpecs'
import type { SnmpConfigData } from '@/api/client'

const config = (modes: SnmpConfigData['modes']): SnmpConfigData => ({
  hosts: ['10.0.0.2'], port: 161, version: '2c', credentials_configured: true,
  sync_enabled: false, sync_interval: 3600, modes,
})

describe('SNMP_SYNC', () => {
  it('starts from the server defaults', () => {
    expect(SNMP_SYNC.initial.modes).toEqual({ endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 1 })
  })

  it('reads the saved modes', () => {
    const modes = { endpoint_links: false, unknown_endpoints: true, edge_port_max_macs: 4 }
    expect(SNMP_SYNC.extra(config(modes))).toEqual({ modes })
  })

  it('clamps the shared-port limit the server would refuse', () => {
    const payload = SNMP_SYNC.payload!({ modes: { endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 0 } })
    expect(payload).toEqual({ modes: { endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 1 } })
    const high = SNMP_SYNC.payload!({ modes: { endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 99 } })
    expect((high.modes as { edge_port_max_macs: number }).edge_port_max_macs).toBe(64)
  })

  it('never asks for unknown hosts without the MAC tables', () => {
    const payload = SNMP_SYNC.payload!({ modes: { endpoint_links: false, unknown_endpoints: true, edge_port_max_macs: 2 } })
    expect(payload.modes).toEqual({ endpoint_links: false, unknown_endpoints: false, edge_port_max_macs: 2 })
  })
})
