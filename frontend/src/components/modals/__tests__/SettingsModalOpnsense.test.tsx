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
    unifiApi: unconfigured(), omadaApi: unconfigured(), tailscaleApi: unconfigured(), portainerApi: unconfigured(), snmpApi: unconfigured(),
    opnsenseApi: { getConfig: vi.fn(), saveConfig: vi.fn(), syncNow: vi.fn() },
  }
})

import { settingsApi, opnsenseApi } from '@/api/client'
import { toast } from 'sonner'

const opnsenseConfig = (over = {}) => ({
  data: {
    url: 'https://fw.lan', verify_tls: false, credentials_configured: true,
    sync_enabled: false, sync_interval: 3600,
    modes: { infrastructure: true, dhcp_clients: true, arp_clients: false },
    ...over,
  },
})

describe('SettingsModal — OPNsense auto-sync', () => {
  beforeEach(() => {
    vi.mocked(opnsenseApi.getConfig).mockReset()
    vi.mocked(opnsenseApi.saveConfig).mockReset().mockResolvedValue({ data: {} } as never)
    vi.mocked(opnsenseApi.syncNow).mockReset()
    vi.mocked(settingsApi.save).mockReset().mockResolvedValue({ data: {} } as never)
    vi.mocked(toast.success).mockReset()
  })

  it('says what to set when the firewall is not configured', async () => {
    vi.mocked(opnsenseApi.getConfig).mockResolvedValue(opnsenseConfig({ url: '', credentials_configured: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    expect(await screen.findByText(/No OPNsense firewall configured/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Toggle OPNsense auto-sync')).toBeNull()
  })

  it('saves the activation, interval and modes', async () => {
    vi.mocked(opnsenseApi.getConfig).mockResolvedValue(opnsenseConfig() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Toggle OPNsense auto-sync'))
    fireEvent.click(screen.getByLabelText('Import OPNsense ARP-only hosts'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(opnsenseApi.saveConfig).toHaveBeenCalledOnce())
    expect(opnsenseApi.saveConfig).toHaveBeenCalledWith({
      sync_enabled: true,
      sync_interval: 3600,
      modes: { infrastructure: true, dhcp_clients: true, arp_clients: true },
    })
  })

  it('blocks Save when no source is selected', async () => {
    vi.mocked(opnsenseApi.getConfig).mockResolvedValue(opnsenseConfig() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Import OPNsense Firewall'))
    fireEvent.click(screen.getByLabelText('Import OPNsense DHCP clients'))

    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    expect(save).toHaveAttribute('title', 'Select at least one OPNsense source to import.')
    fireEvent.click(save)
    expect(settingsApi.save).not.toHaveBeenCalled()
    expect(opnsenseApi.saveConfig).not.toHaveBeenCalled()
  })

  it('re-syncs now and reports what came back', async () => {
    vi.mocked(opnsenseApi.getConfig).mockResolvedValue(opnsenseConfig() as never)
    vi.mocked(opnsenseApi.syncNow).mockResolvedValue({
      data: { device_count: 4, pending_created: 0, pending_updated: 4, infra_count: 1, client_count: 3 },
    } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByLabelText('Toggle OPNsense auto-sync')
    fireEvent.click(screen.getByRole('button', { name: 'Re-sync now' }))
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('OPNsense sync done — 1 firewall, 3 client(s)'),
    )
  })
})
