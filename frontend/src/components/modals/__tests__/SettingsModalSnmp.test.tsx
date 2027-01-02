import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { SettingsModal } from '../SettingsModal'

vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())
vi.mock('@/api/client', () => {
  const unconfigured = () => ({
    getConfig: vi.fn(() => Promise.reject(new Error('not configured'))),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  })
  return {
    settingsApi: { get: vi.fn(() => Promise.resolve({ data: { interval_seconds: 60 } })), save: vi.fn() },
    proxmoxApi: unconfigured(), unraidApi: unconfigured(), zigbeeApi: unconfigured(), zwaveApi: unconfigured(),
    unifiApi: unconfigured(), omadaApi: unconfigured(), tailscaleApi: unconfigured(), portainerApi: unconfigured(), opnsenseApi: unconfigured(),
    snmpApi: { getConfig: vi.fn(), saveConfig: vi.fn(), syncNow: vi.fn() },
  }
})

import { settingsApi, snmpApi } from '@/api/client'
import { toast } from 'sonner'

const snmpConfig = (over = {}) => ({
  data: {
    hosts: ['10.0.0.2'], port: 161, version: '2c', credentials_configured: true,
    sync_enabled: false, sync_interval: 3600,
    modes: { endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 1 },
    ...over,
  },
})

describe('SettingsModal — SNMP auto-sync', () => {
  beforeEach(() => {
    vi.mocked(snmpApi.getConfig).mockReset()
    vi.mocked(snmpApi.saveConfig).mockReset().mockResolvedValue({ data: {} } as never)
    vi.mocked(snmpApi.syncNow).mockReset()
    vi.mocked(settingsApi.save).mockResolvedValue({ data: {} } as never)
  })

  it('stays hidden when the server has no SNMP config', async () => {
    vi.mocked(snmpApi.getConfig).mockRejectedValue(new Error('nope'))
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(snmpApi.getConfig).toHaveBeenCalled())
    expect(screen.queryByText('SNMP auto-sync')).toBeNull()
  })

  it('says what to set when SNMP_HOSTS or the credential is missing', async () => {
    vi.mocked(snmpApi.getConfig).mockResolvedValue(snmpConfig({ hosts: [] }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    expect(await screen.findByText(/No SNMP switches configured/)).toBeDefined()
    expect(screen.queryByLabelText('Toggle SNMP auto-sync')).toBeNull()
  })

  it('saves the activation, interval and modes', async () => {
    vi.mocked(snmpApi.getConfig).mockResolvedValue(snmpConfig() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Toggle SNMP auto-sync'))
    fireEvent.click(screen.getByLabelText('Add unknown SNMP MAC-table hosts'))
    fireEvent.change(screen.getByLabelText('SNMP max MACs on an edge port'), { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(snmpApi.saveConfig).toHaveBeenCalledOnce())
    expect(snmpApi.saveConfig).toHaveBeenCalledWith({
      sync_enabled: true,
      sync_interval: 3600,
      modes: { endpoint_links: true, unknown_endpoints: true, edge_port_max_macs: 3 },
    })
  })

  it('greys out the MAC-table options when hosts are not placed', async () => {
    vi.mocked(snmpApi.getConfig).mockResolvedValue(snmpConfig() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Place SNMP hosts from the MAC tables'))
    const nested = screen.getByLabelText('SNMP max MACs on an edge port').closest('div.pl-3')
    expect(nested?.className).toContain('pointer-events-none')
  })

  it('re-syncs now and reports what came back', async () => {
    vi.mocked(snmpApi.getConfig).mockResolvedValue(snmpConfig() as never)
    vi.mocked(snmpApi.syncNow).mockResolvedValue({
      data: {
        device_count: 2, pending_created: 0, pending_updated: 2, link_count: 1, endpoint_count: 0,
        endpoints_created: 0, shared_ports: [],
        targets: [{ host: '10.0.0.2', ok: true, error: null, name: 'core', neighbours: 1, endpoints: 0 }],
      },
    } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByLabelText('Toggle SNMP auto-sync')
    const buttons = screen.getAllByRole('button', { name: 'Re-sync now' })
    fireEvent.click(buttons[buttons.length - 1])
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('SNMP sync done — 2 device(s), 1 link(s)'))
  })
})
