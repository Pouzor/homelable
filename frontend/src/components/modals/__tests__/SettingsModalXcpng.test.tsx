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
    unifiApi: unconfigured(), omadaApi: unconfigured(), tailscaleApi: unconfigured(), snmpApi: unconfigured(),
    opnsenseApi: unconfigured(),
    xcpngApi: { getConfig: vi.fn(), saveConfig: vi.fn(), syncNow: vi.fn() },
  }
})

import { settingsApi, xcpngApi } from '@/api/client'
import { toast } from 'sonner'

const xcpngConfig = (over = {}) => ({
  data: {
    host: 'xo.lan', verify_tls: false, credentials_configured: true,
    sync_enabled: false, sync_interval: 3600,
    ...over,
  },
})

describe('SettingsModal — XCP-ng auto-sync', () => {
  beforeEach(() => {
    vi.mocked(xcpngApi.getConfig).mockReset()
    vi.mocked(xcpngApi.saveConfig).mockReset().mockResolvedValue({ data: {} } as never)
    vi.mocked(xcpngApi.syncNow).mockReset()
    vi.mocked(settingsApi.save).mockReset().mockResolvedValue({ data: {} } as never)
    vi.mocked(toast.success).mockReset()
  })

  it('says what to set when XCP-ng is not configured', async () => {
    vi.mocked(xcpngApi.getConfig).mockResolvedValue(xcpngConfig({ host: '', credentials_configured: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    expect(await screen.findByText(/No XCP-ng host configured/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Toggle XCP-ng auto-sync')).toBeNull()
  })

  it('saves the activation and interval', async () => {
    vi.mocked(xcpngApi.getConfig).mockResolvedValue(xcpngConfig() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Toggle XCP-ng auto-sync'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(xcpngApi.saveConfig).toHaveBeenCalledOnce())
    expect(xcpngApi.saveConfig).toHaveBeenCalledWith({ sync_enabled: true, sync_interval: 3600 })
  })

  it('re-syncs now', async () => {
    vi.mocked(xcpngApi.getConfig).mockResolvedValue(xcpngConfig() as never)
    vi.mocked(xcpngApi.syncNow).mockResolvedValue({ data: { id: 'run-1' } } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByLabelText('Toggle XCP-ng auto-sync')
    fireEvent.click(screen.getByRole('button', { name: 'Re-sync now' }))
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('XCP-ng sync started'))
  })
})
