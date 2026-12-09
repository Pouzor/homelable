import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { SettingsModal } from '../SettingsModal'

vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())
vi.mock('@/api/client', () => ({
  settingsApi: {
    get: vi.fn(),
    save: vi.fn(),
  },
  proxmoxApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  },
  zigbeeApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  },
  zwaveApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  },
  unifiApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  },
  unraidApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  },
  omadaApi: {
    getConfig: vi.fn(),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  },
  // Not configured unless a test opts in, so its section stays hidden.
  tailscaleApi: {
    getConfig: vi.fn(() => Promise.reject(new Error('not configured'))),
    saveConfig: vi.fn(),
    syncNow: vi.fn(),
  },
}))

import { settingsApi, proxmoxApi, zigbeeApi, zwaveApi, unifiApi, unraidApi, omadaApi, tailscaleApi } from '@/api/client'
import { toast } from 'sonner'
import { useCanvasStore } from '@/stores/canvasStore'

describe('SettingsModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(omadaApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: false, service_check_interval: 300 } } as never)
    vi.mocked(settingsApi.save).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: false, service_check_interval: 300 } } as never)
    vi.mocked(proxmoxApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unraidApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(proxmoxApi.saveConfig).mockResolvedValue({ data: {} } as never)
    // Zigbee/Z-Wave default to "not configured" so the mesh sections stay hidden
    // unless a test opts in — keeps the single Proxmox "Re-sync now" unambiguous.
    vi.mocked(zigbeeApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zigbeeApi.saveConfig).mockResolvedValue({ data: {} } as never)
    vi.mocked(zigbeeApi.syncNow).mockResolvedValue({ data: { status: 'running' } } as never)
    vi.mocked(zwaveApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zwaveApi.saveConfig).mockResolvedValue({ data: {} } as never)
    vi.mocked(zwaveApi.syncNow).mockResolvedValue({ data: { status: 'running' } } as never)
    vi.mocked(unifiApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unifiApi.saveConfig).mockResolvedValue({ data: {} } as never)
    vi.mocked(unifiApi.syncNow).mockResolvedValue({ data: { infra_count: 4, client_count: 1 } } as never)
    vi.mocked(toast.success).mockReset()
    vi.mocked(toast.error).mockReset()
  })

  const zbConfig = (over = {}) => ({
    data: { mqtt_host: 'broker', mqtt_port: 1883, base_topic: 'zigbee2mqtt', mqtt_tls: false, sync_enabled: false, sync_interval: 3600, host_configured: true, ...over },
  })
  const zwConfig = (over = {}) => ({
    data: { mqtt_host: 'broker', mqtt_port: 1883, prefix: 'zwave', gateway_name: 'zwavejs2mqtt', mqtt_tls: false, sync_enabled: false, sync_interval: 3600, host_configured: true, ...over },
  })

  it('loads interval from API when opened', async () => {
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(settingsApi.get).toHaveBeenCalledOnce())
    expect(screen.getByText('Status check interval (s)')).toBeDefined()
  })

  it('does not fetch when closed', () => {
    render(<SettingsModal open={false} onClose={vi.fn()} />)
    expect(settingsApi.get).not.toHaveBeenCalled()
  })

  it('displays interval loaded from API', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 120 } } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    expect(await screen.findByDisplayValue('120')).toBeDefined()
  })

  it('saves interval and closes on Save click', async () => {
    const onClose = vi.fn()
    render(<SettingsModal open onClose={onClose} />)
    const input = await screen.findByDisplayValue('60')
    fireEvent.change(input, { target: { value: '180' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(settingsApi.save).toHaveBeenCalledWith({ interval_seconds: 180, service_check_enabled: false, service_check_interval: 300 })
      expect(toast.success).toHaveBeenCalledWith('Settings saved')
      expect(onClose).toHaveBeenCalled()
    })
  })

  it('shows error toast and stays open when save fails', async () => {
    vi.mocked(settingsApi.save).mockRejectedValue(new Error('network'))
    const onClose = vi.fn()
    render(<SettingsModal open onClose={onClose} />)
    await screen.findByDisplayValue('60')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Failed to save settings')
    })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('reflects and persists the hide-IP preference', async () => {
    useCanvasStore.setState({ hideIp: false })
    localStorage.removeItem('homelable.hideIp')
    render(<SettingsModal open onClose={vi.fn()} />)
    const checkbox = screen.getByLabelText('Toggle IP address masking') as HTMLInputElement
    expect(checkbox.checked).toBe(false)
    fireEvent.click(checkbox)
    expect(useCanvasStore.getState().hideIp).toBe(true)
    expect(localStorage.getItem('homelable.hideIp')).toBe('true')
  })

  it('shows the hover highlight on by default and persists turning it off', async () => {
    localStorage.removeItem('homelable.hoverHighlight')
    render(<SettingsModal open onClose={vi.fn()} />)
    const checkbox = screen.getByLabelText('Toggle hover highlight') as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    fireEvent.click(checkbox)
    expect(checkbox.checked).toBe(false)
    expect(JSON.parse(localStorage.getItem('homelable.hoverHighlight')!)).toEqual({ enabled: false })
  })

  it('loads and toggles the per-service check setting, saving its interval', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: true, service_check_interval: 600 } } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const toggle = await screen.findByLabelText('Toggle per-service status checks') as HTMLInputElement
    // The toggle label renders immediately; its checked state only flips once
    // settingsApi.get() resolves, so wait for that before asserting.
    await waitFor(() => expect(toggle.checked).toBe(true))
    expect(await screen.findByDisplayValue('600')).toBeDefined()

    fireEvent.click(toggle) // disable
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(settingsApi.save).toHaveBeenCalledWith({ interval_seconds: 60, service_check_enabled: false, service_check_interval: 600 })
    })
  })

  it('shows that status checks are off server-side and disables their controls', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: true, service_check_interval: 300, status_checker_enabled: false } } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    expect(await screen.findByText(/STATUS_CHECKER_ENABLED=false/)).toBeDefined()
    expect((screen.getByLabelText('Status check interval') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('Toggle per-service status checks') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByLabelText('Service check interval') as HTMLInputElement).disabled).toBe(true)
  })

  it('leaves the check controls enabled when the server runs status checks', async () => {
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: true, service_check_interval: 300, status_checker_enabled: true } } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(settingsApi.get).toHaveBeenCalledOnce())
    await screen.findByDisplayValue('300')
    expect(screen.queryByText(/STATUS_CHECKER_ENABLED=false/)).toBeNull()
    expect((screen.getByLabelText('Status check interval') as HTMLInputElement).disabled).toBe(false)
    expect((screen.getByLabelText('Toggle per-service status checks') as HTMLInputElement).disabled).toBe(false)
  })

  it('persists only sync fields (not connection config) on Save', async () => {
    vi.mocked(proxmoxApi.getConfig).mockResolvedValue({
      data: { host: 'pve', port: 8006, verify_tls: true, sync_enabled: true, sync_interval: 3600, token_configured: true },
    } as never)
    vi.mocked(proxmoxApi.saveConfig).mockResolvedValue({ data: {} } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByDisplayValue('60')
    // Wait for the async proxmox getConfig to hydrate the toggle before saving —
    // otherwise Save can fire with the default sync_enabled=false under CI load.
    await waitFor(() => expect(screen.getByLabelText('Toggle Proxmox auto-sync')).toBeChecked())
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(proxmoxApi.saveConfig).toHaveBeenCalledWith({ sync_enabled: true, sync_interval: 3600 })
    })
  })

  it('triggers an immediate Proxmox sync from the Re-sync now button', async () => {
    vi.mocked(proxmoxApi.getConfig).mockResolvedValue({
      data: { host: 'pve', port: 8006, verify_tls: true, sync_enabled: false, sync_interval: 3600, token_configured: true },
    } as never)
    vi.mocked(proxmoxApi.syncNow).mockResolvedValue({ data: { status: 'running' } } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const btn = await screen.findByRole('button', { name: 'Re-sync now' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(proxmoxApi.syncNow).toHaveBeenCalledOnce()
      expect(toast.success).toHaveBeenCalledWith('Proxmox sync started')
    })
  })

  it('shows a PROXMOX_HOST hint instead of the button when host is unset', async () => {
    vi.mocked(proxmoxApi.getConfig).mockResolvedValue({
      data: { host: '', port: 8006, verify_tls: true, sync_enabled: false, sync_interval: 3600, token_configured: true },
    } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByText('PROXMOX_HOST')
    expect(screen.queryByRole('button', { name: 'Re-sync now' })).toBeNull()
  })

  it('lists the Proxmox servers auto-sync covers, named or not', async () => {
    vi.mocked(proxmoxApi.getConfig).mockResolvedValue({
      data: {
        host: 'pve', port: 8006, verify_tls: true, sync_enabled: false, sync_interval: 3600, token_configured: true,
        endpoints: [
          { name: '', host: 'pve', port: 8006, verify_tls: true },
          { name: 'lab2', host: '10.0.0.12', port: 8007, verify_tls: false },
        ],
      },
    } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const list = await screen.findByRole('list', { name: 'Proxmox servers synced' })
    const items = within(list).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual(['pve:8006', 'lab210.0.0.12:8007'])
    expect(within(items[1]).getByText('lab2')).toBeInTheDocument()
  })

  it('offers Re-sync now when only PROXMOX_ENDPOINTS is configured', async () => {
    vi.mocked(proxmoxApi.getConfig).mockResolvedValue({
      data: {
        host: '', port: 8006, verify_tls: true, sync_enabled: false, sync_interval: 3600, token_configured: true,
        endpoints: [{ name: 'lab1', host: '10.0.0.11', port: 8006, verify_tls: true }],
      },
    } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    expect(await screen.findByRole('button', { name: 'Re-sync now' })).toBeInTheDocument()
    expect(screen.queryByText(/to enable manual re-sync/)).toBeNull()
  })

  it('hides Re-sync now when no Proxmox token is configured', async () => {
    vi.mocked(proxmoxApi.getConfig).mockResolvedValue({
      data: { host: 'pve', port: 8006, verify_tls: true, sync_enabled: false, sync_interval: 3600, token_configured: false },
    } as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByDisplayValue('60')
    expect(screen.queryByRole('button', { name: 'Re-sync now' })).toBeNull()
  })

  it('persists only Zigbee sync fields (not connection config) on Save', async () => {
    vi.mocked(zigbeeApi.getConfig).mockResolvedValue(zbConfig({ sync_enabled: true, sync_interval: 1800 }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByDisplayValue('60')
    await screen.findByText('Zigbee auto-sync')
    // Wait for the async zigbee getConfig to hydrate the toggle before saving —
    // otherwise Save can fire with the default sync_enabled=false under CI load.
    await waitFor(() => expect(screen.getByLabelText('Toggle Zigbee auto-sync')).toBeChecked())
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(zigbeeApi.saveConfig).toHaveBeenCalledWith({ sync_enabled: true, sync_interval: 1800 })
    })
  })

  it('hydrates the Zigbee mesh-links opt-in and persists a change on Save', async () => {
    vi.mocked(zigbeeApi.getConfig).mockResolvedValue(zbConfig({ sync_enabled: true, sync_interval: 1800, include_mesh_links: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByDisplayValue('60')
    await waitFor(() => expect(screen.getByLabelText('Toggle Zigbee auto-sync')).toBeChecked())
    const mesh = screen.getByLabelText('Import Zigbee mesh links')
    expect(mesh).not.toBeChecked()
    fireEvent.click(mesh)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(zigbeeApi.saveConfig).toHaveBeenCalledWith({ sync_enabled: true, sync_interval: 1800, include_mesh_links: true })
    })
  })

  it('shows a saved Zigbee mesh-links opt-in as checked, even with auto-sync off', async () => {
    vi.mocked(zigbeeApi.getConfig).mockResolvedValue(zbConfig({ sync_enabled: false, include_mesh_links: true }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    // Re-sync now honours it too, so it stays usable while auto-sync is off.
    await waitFor(() => expect(screen.getByLabelText('Import Zigbee mesh links')).toBeChecked())
    expect(screen.getByLabelText('Import Zigbee mesh links')).toBeEnabled()
  })

  it('offers the mesh-links option on Zigbee only, not Z-Wave', async () => {
    vi.mocked(zwaveApi.getConfig).mockResolvedValue(zwConfig() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByText('Z-Wave auto-sync')
    expect(screen.queryByLabelText('Import Zigbee mesh links')).toBeNull()
  })

  it('triggers an immediate Z-Wave sync from its Re-sync now button', async () => {
    vi.mocked(zwaveApi.getConfig).mockResolvedValue(zwConfig() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByText('Z-Wave auto-sync')
    const btn = await screen.findByRole('button', { name: 'Re-sync now' })
    fireEvent.click(btn)
    await waitFor(() => {
      expect(zwaveApi.syncNow).toHaveBeenCalledOnce()
      expect(toast.success).toHaveBeenCalledWith('Z-Wave sync started')
    })
  })

  it('shows an env-var hint instead of the section controls when mesh host is unset', async () => {
    vi.mocked(zigbeeApi.getConfig).mockResolvedValue(zbConfig({ host_configured: false, mqtt_host: '' }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByText('ZIGBEE_MQTT_HOST')
    expect(screen.queryByRole('button', { name: 'Re-sync now' })).toBeNull()
  })

  it('calls onClose on Cancel', async () => {
    const onClose = vi.fn()
    render(<SettingsModal open onClose={onClose} />)
    await screen.findByDisplayValue('60')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledOnce()
  })
})

describe('SettingsModal — UniFi', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(omadaApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: false, service_check_interval: 300 } } as never)
    vi.mocked(settingsApi.save).mockResolvedValue({ data: {} } as never)
    vi.mocked(proxmoxApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unraidApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zigbeeApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zwaveApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unifiApi.saveConfig).mockResolvedValue({ data: {} } as never)
    vi.mocked(unifiApi.syncNow).mockResolvedValue({ data: { infra_count: 4, client_count: 1 } } as never)
    vi.mocked(toast.success).mockReset()
    vi.mocked(toast.error).mockReset()
  })

  const config = (over = {}) => ({
    data: {
      host: 'unifi.local', port: 8443, site: 'default', verify_tls: false,
      sync_enabled: false, sync_interval: 3600, credentials_configured: true,
      modes: { infrastructure: true, known_clients: false, active_clients: false },
      ...over,
    },
  })

  it('stays hidden when the controller is not configured', async () => {
    vi.mocked(unifiApi.getConfig).mockRejectedValue(new Error('not configured'))
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(unifiApi.getConfig).toHaveBeenCalled())
    expect(screen.queryByText('UniFi auto-sync')).not.toBeInTheDocument()
  })

  it('asks for credentials instead of the toggle when none are set', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config({ credentials_configured: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())
    expect(screen.getByText(/UNIFI_USER/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Toggle UniFi auto-sync')).not.toBeInTheDocument()
  })

  it('offers an API key as the other way to configure credentials', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config({ credentials_configured: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())
    expect(screen.getByText('UNIFI_API_KEY')).toBeInTheDocument()
  })

  it('persists the import modes the user ticked', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())

    fireEvent.click(screen.getByLabelText('Import Known clients'))
    fireEvent.click(screen.getByLabelText('Toggle UniFi auto-sync'))
    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    await waitFor(() => expect(unifiApi.saveConfig).toHaveBeenCalled())
    expect(vi.mocked(unifiApi.saveConfig).mock.calls[0][0]).toEqual({
      sync_enabled: true,
      sync_interval: 3600,
      modes: { infrastructure: true, known_clients: true, active_clients: false },
    })
  })

  it('reflects the modes the server already had', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(
      config({ modes: { infrastructure: false, known_clients: true, active_clients: true } }) as never,
    )
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())

    expect(screen.getByLabelText('Import Infrastructure')).not.toBeChecked()
    expect(screen.getByLabelText('Import Known clients')).toBeChecked()
    expect(screen.getByLabelText('Import Active clients')).toBeChecked()
  })

  it('blocks Re-sync now when no source is selected', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())

    fireEvent.click(screen.getByLabelText('Import Infrastructure'))

    expect(screen.getByRole('button', { name: /re-sync now/i })).toBeDisabled()
    expect(screen.getByText(/select at least one source/i)).toBeInTheDocument()
  })

  it('blocks Save when no source is selected, so nothing partially persists', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())

    fireEvent.click(screen.getByLabelText('Import Infrastructure'))

    const save = screen.getByRole('button', { name: /save/i })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    // Before the fix the status-check config saved, then UniFi 422'd and the
    // user got a cause-less "Failed to save settings".
    expect(settingsApi.save).not.toHaveBeenCalled()
    expect(unifiApi.saveConfig).not.toHaveBeenCalled()
  })

  it('leaves Save enabled when the UniFi panel is absent', async () => {
    vi.mocked(unifiApi.getConfig).mockRejectedValue(new Error('not configured'))
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(unifiApi.getConfig).toHaveBeenCalled())
    expect(screen.getByRole('button', { name: /save/i })).not.toBeDisabled()
  })

  it('clamps a typed sync interval below the backend minimum', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())

    // min={300} on the input never stopped a typed value; the backend's
    // sync_interval ge=300 would 422 and abort the whole save.
    fireEvent.change(screen.getByLabelText('UniFi sync interval'), { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    await waitFor(() => expect(unifiApi.saveConfig).toHaveBeenCalled())
    expect(vi.mocked(unifiApi.saveConfig).mock.calls[0][0].sync_interval).toBe(300)
  })

  it('clamps a typed sync interval above the backend maximum', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())

    fireEvent.change(screen.getByLabelText('UniFi sync interval'), { target: { value: '999999' } })
    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    await waitFor(() => expect(unifiApi.saveConfig).toHaveBeenCalled())
    expect(vi.mocked(unifiApi.saveConfig).mock.calls[0][0].sync_interval).toBe(86400)
  })

  it('reports what a manual re-sync imported', async () => {
    vi.mocked(unifiApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByText('UniFi auto-sync')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /re-sync now/i }))

    await waitFor(() => expect(unifiApi.syncNow).toHaveBeenCalledOnce())
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringContaining('4 device(s), 1 client(s)'),
    )
  })
})

describe('SettingsModal - Unraid', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(omadaApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: false, service_check_interval: 300 } } as never)
    vi.mocked(settingsApi.save).mockResolvedValue({ data: {} } as never)
    vi.mocked(proxmoxApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zigbeeApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zwaveApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unifiApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unraidApi.saveConfig).mockResolvedValue({ data: {} } as never)
    vi.mocked(unraidApi.syncNow).mockResolvedValue({ data: { status: 'running' } } as never)
    vi.mocked(toast.success).mockReset()
  })

  const config = (over = {}) => ({
    data: {
      host: 'tower', port: 443, verify_tls: true, sync_enabled: true,
      sync_interval: 3600, include_offline: true, api_key_configured: true, ...over,
    },
  })

  it('persists the stopped-devices choice with the sync fields', async () => {
    vi.mocked(unraidApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const offline = await screen.findByLabelText('Include stopped Unraid containers and VMs')
    await waitFor(() => expect(offline).toBeChecked())
    fireEvent.click(offline)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(unraidApi.saveConfig).toHaveBeenCalledWith({ sync_enabled: true, sync_interval: 3600, include_offline: false })
    })
  })

  it('clamps a typed sync interval into the range the backend accepts', async () => {
    vi.mocked(unraidApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const input = await screen.findByLabelText('Unraid sync interval')
    await waitFor(() => expect(input).toHaveValue(3600))
    fireEvent.change(input, { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(unraidApi.saveConfig).toHaveBeenCalled())
    expect(vi.mocked(unraidApi.saveConfig).mock.calls[0][0].sync_interval).toBe(300)
  })

  it('shows the env vars to set when no server is configured', async () => {
    vi.mocked(unraidApi.getConfig).mockResolvedValue(config({ api_key_configured: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByText('UNRAID_API_KEY')
    expect(screen.queryByLabelText('Toggle Unraid auto-sync')).toBeNull()
  })

  it('triggers an immediate sync from Re-sync now', async () => {
    vi.mocked(unraidApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Re-sync now' }))
    await waitFor(() => {
      expect(unraidApi.syncNow).toHaveBeenCalledOnce()
      expect(toast.success).toHaveBeenCalledWith('Unraid sync started')
    })
  })
})

describe('SettingsModal — Omada', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: false, service_check_interval: 300 } } as never)
    vi.mocked(settingsApi.save).mockResolvedValue({ data: {} } as never)
    vi.mocked(proxmoxApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unraidApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zigbeeApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zwaveApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unifiApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(omadaApi.saveConfig).mockResolvedValue({ data: {} } as never)
    vi.mocked(omadaApi.syncNow).mockResolvedValue({ data: { infra_count: 3, client_count: 7 } } as never)
    vi.mocked(toast.success).mockReset()
    vi.mocked(toast.error).mockReset()
  })

  const config = (over = {}) => ({
    data: {
      url: 'https://omada.lan:8043', omada_id: '', site: '', verify_tls: false,
      sync_enabled: false, sync_interval: 3600, credentials_configured: true,
      modes: { infrastructure: true, clients: false },
      ...over,
    },
  })

  it('stays hidden when the controller is not configured', async () => {
    render(<SettingsModal open onClose={vi.fn()} />)
    await waitFor(() => expect(omadaApi.getConfig).toHaveBeenCalled())
    expect(screen.queryByText('Omada auto-sync')).not.toBeInTheDocument()
  })

  it('names the env vars to set when the controller has no credentials', async () => {
    vi.mocked(omadaApi.getConfig).mockResolvedValue(config({ credentials_configured: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByText('OMADA_CLIENT_SECRET')
    expect(screen.queryByLabelText('Toggle Omada auto-sync')).not.toBeInTheDocument()
  })

  it('persists the activation, a clamped interval and the modes', async () => {
    vi.mocked(omadaApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const input = await screen.findByLabelText('Omada sync interval')
    await waitFor(() => expect(input).toHaveValue(3600))

    fireEvent.click(screen.getByLabelText('Toggle Omada auto-sync'))
    fireEvent.click(screen.getByLabelText('Import Omada Clients'))
    fireEvent.change(input, { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    await waitFor(() => expect(omadaApi.saveConfig).toHaveBeenCalled())
    expect(vi.mocked(omadaApi.saveConfig).mock.calls[0][0]).toEqual({
      sync_enabled: true,
      sync_interval: 300,
      modes: { infrastructure: true, clients: true },
    })
  })

  it('blocks Save and Re-sync now when no source is selected', async () => {
    vi.mocked(omadaApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByLabelText('Import Omada Infrastructure'))

    expect(screen.getByRole('button', { name: /re-sync now/i })).toBeDisabled()
    const save = screen.getByRole('button', { name: /save/i })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(settingsApi.save).not.toHaveBeenCalled()
    expect(omadaApi.saveConfig).not.toHaveBeenCalled()
  })

  it('reports what a manual re-sync imported', async () => {
    vi.mocked(omadaApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /re-sync now/i }))

    await waitFor(() => expect(omadaApi.syncNow).toHaveBeenCalledOnce())
    expect(toast.success).toHaveBeenCalledWith('Omada sync done — 3 device(s), 7 client(s)')
  })

  it("shows the controller's reason when a manual re-sync fails", async () => {
    vi.mocked(omadaApi.getConfig).mockResolvedValue(config() as never)
    vi.mocked(omadaApi.syncNow).mockRejectedValue(
      Object.assign(new Error('Request failed with status code 502'), {
        response: { status: 502, data: { detail: 'Authorization failed: invalid secret (error -44106)' } },
      }),
    )
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: /re-sync now/i }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Failed to run Omada sync — Authorization failed: invalid secret (error -44106)',
      ),
    )
  })
})

describe('SettingsModal - Tailscale', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(settingsApi.get).mockResolvedValue({ data: { interval_seconds: 60, service_check_enabled: false, service_check_interval: 300 } } as never)
    vi.mocked(settingsApi.save).mockResolvedValue({ data: {} } as never)
    vi.mocked(proxmoxApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unraidApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zigbeeApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(zwaveApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(unifiApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(omadaApi.getConfig).mockRejectedValue(new Error('not configured'))
    vi.mocked(tailscaleApi.saveConfig).mockResolvedValue({ data: {} } as never)
    vi.mocked(tailscaleApi.syncNow).mockResolvedValue({
      data: { device_count: 7, pending_created: 2, pending_updated: 5, online_count: 6 },
    } as never)
    vi.mocked(toast.success).mockReset()
  })

  const config = (over = {}) => ({
    data: {
      tailnet: '-', sync_enabled: true, sync_interval: 3600, include_shared: false,
      tags: ['tag:server'], credentials_configured: true, ...over,
    },
  })

  it('persists the filters with the sync fields, tags as a list', async () => {
    vi.mocked(tailscaleApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const tags = await screen.findByLabelText('Tailscale tag filter')
    await waitFor(() => expect(tags).toHaveValue('tag:server'))
    fireEvent.change(tags, { target: { value: 'tag:server, tag:nas , ' } })
    fireEvent.click(screen.getByLabelText('Include shared-in Tailscale devices'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => {
      expect(tailscaleApi.saveConfig).toHaveBeenCalledWith({
        sync_enabled: true,
        sync_interval: 3600,
        include_shared: true,
        tags: ['tag:server', 'tag:nas'],
      })
    })
  })

  it('clamps a typed sync interval into the range the backend accepts', async () => {
    vi.mocked(tailscaleApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    const input = await screen.findByLabelText('Tailscale sync interval')
    await waitFor(() => expect(input).toHaveValue(3600))
    fireEvent.change(input, { target: { value: '100' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(tailscaleApi.saveConfig).toHaveBeenCalled())
    expect(vi.mocked(tailscaleApi.saveConfig).mock.calls[0][0].sync_interval).toBe(300)
  })

  it('shows the env vars to set when no credential is configured', async () => {
    vi.mocked(tailscaleApi.getConfig).mockResolvedValue(config({ credentials_configured: false }) as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    await screen.findByText('TAILSCALE_OAUTH_CLIENT_ID')
    expect(screen.queryByLabelText('Toggle Tailscale auto-sync')).toBeNull()
  })

  it('reports what a manual re-sync imported', async () => {
    vi.mocked(tailscaleApi.getConfig).mockResolvedValue(config() as never)
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Re-sync now' }))
    await waitFor(() => {
      expect(tailscaleApi.syncNow).toHaveBeenCalledOnce()
      expect(toast.success).toHaveBeenCalledWith('Tailscale sync done — 7 device(s), 6 online')
    })
  })

  it("shows the backend's reason when a manual re-sync fails", async () => {
    vi.mocked(tailscaleApi.getConfig).mockResolvedValue(config() as never)
    vi.mocked(tailscaleApi.syncNow).mockRejectedValue(
      Object.assign(new Error('Request failed with status code 502'), {
        response: { status: 502, data: { detail: 'Tailscale rejected the credential — it is invalid or has expired' } },
      }),
    )
    render(<SettingsModal open onClose={vi.fn()} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Re-sync now' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Failed to run Tailscale sync — Tailscale rejected the credential — it is invalid or has expired',
      ),
    )
  })
})
