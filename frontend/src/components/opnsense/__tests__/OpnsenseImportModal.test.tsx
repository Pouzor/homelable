import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { OpnsenseImportModal } from '../OpnsenseImportModal'

vi.mock('@/api/client', () => ({
  opnsenseApi: {
    testConnection: vi.fn(),
    importToPending: vi.fn(),
  },
}))
vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())

import { opnsenseApi } from '@/api/client'
import { toast } from 'sonner'

const importResult = {
  data: { device_count: 4, pending_created: 3, pending_updated: 1, infra_count: 1, client_count: 3 },
}

function typeUrl(value = 'https://10.99.0.1') {
  fireEvent.change(screen.getByPlaceholderText('https://192.168.1.1'), { target: { value } })
}

const importButton = () => screen.getByRole('button', { name: /import to inventory/i })

describe('OpnsenseImportModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(opnsenseApi.importToPending).mockResolvedValue(importResult as never)
  })

  it('imports the firewall and its DHCP clients by default, credentials from the server', async () => {
    render(<OpnsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(importButton())

    await waitFor(() => expect(opnsenseApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(opnsenseApi.importToPending).mock.calls[0][0]).toEqual({
      url: 'https://10.99.0.1',
      api_key: undefined,
      api_secret: undefined,
      verify_tls: false,
      modes: { infrastructure: true, dhcp_clients: true, arp_clients: false },
    })
  })

  it('sends what the user typed and ticked', async () => {
    render(<OpnsenseImportModal open onClose={vi.fn()} />)
    typeUrl('  https://fw.lan:8443 ')
    fireEvent.change(screen.getByPlaceholderText('API key'), { target: { value: ' thekey ' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByLabelText('Firewall'))
    fireEvent.click(screen.getByLabelText('ARP-only hosts'))
    fireEvent.click(screen.getByLabelText(/Verify TLS certificate/))
    fireEvent.click(importButton())

    await waitFor(() => expect(opnsenseApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(opnsenseApi.importToPending).mock.calls[0][0]).toEqual({
      url: 'https://fw.lan:8443',
      api_key: 'thekey',
      api_secret: 's3cret',
      verify_tls: true,
      modes: { infrastructure: false, dhcp_clients: true, arp_clients: true },
    })
  })

  it('blocks the import when every source is unticked', () => {
    render(<OpnsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(screen.getByLabelText('Firewall'))
    fireEvent.click(screen.getByLabelText('DHCP clients'))
    expect(importButton()).toBeDisabled()
    expect(screen.getByText('Select at least one source.')).toBeInTheDocument()
    expect(opnsenseApi.importToPending).not.toHaveBeenCalled()
  })

  it('shows what a test found: the DHCP servers and the client count', async () => {
    vi.mocked(opnsenseApi.testConnection).mockResolvedValue({
      data: {
        connected: true,
        message: 'Connected to OPNsense 26.7 — 3 client(s) to import (DHCP: dnsmasq)',
        counts: { infrastructure: 1, clients: 3, dhcp_servers: ['dnsmasq'] },
      },
    } as never)
    render(<OpnsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))

    expect(await screen.findByText('DHCP: dnsmasq')).toBeInTheDocument()
    expect(screen.getByText('3 client(s) with these sources')).toBeInTheDocument()
    expect(screen.getByText('found')).toBeInTheDocument()

    // Another tick: the counts answered for the previous ones.
    fireEvent.click(screen.getByLabelText('ARP-only hosts'))
    expect(screen.queryByText('3 client(s) with these sources')).not.toBeInTheDocument()
  })

  it('reports the connection failure, with no counts', async () => {
    vi.mocked(opnsenseApi.testConnection).mockResolvedValue({
      data: { connected: false, message: 'OPNsense rejected the API key and secret', counts: null },
    } as never)
    render(<OpnsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))

    expect(await screen.findByText(/rejected the API key/)).toBeInTheDocument()
    expect(screen.queryByText(/client\(s\) with these sources/)).not.toBeInTheDocument()
  })

  it('reports what the import created, refreshes the inventory and closes', async () => {
    const onClose = vi.fn()
    const onInventoryImported = vi.fn()
    render(<OpnsenseImportModal open onClose={onClose} onInventoryImported={onInventoryImported} />)
    typeUrl()
    fireEvent.click(importButton())

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith('Imported the firewall and 3 client(s) — 3 new, 1 updated')
    expect(onInventoryImported).toHaveBeenCalled()
  })

  it("shows the backend's reason for a failed import and stays open", async () => {
    const onClose = vi.fn()
    vi.mocked(opnsenseApi.importToPending).mockRejectedValue({
      isAxiosError: true,
      response: { status: 502, data: { detail: 'Cannot reach 10.99.0.1' } },
      message: 'Request failed with status code 502',
    })
    render(<OpnsenseImportModal open onClose={onClose} />)
    typeUrl()
    fireEvent.click(importButton())

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot reach 10.99.0.1'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('refuses to call the API without a URL', () => {
    render(<OpnsenseImportModal open onClose={vi.fn()} />)
    fireEvent.click(importButton())
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    expect(toast.error).toHaveBeenCalledWith('Enter the OPNsense URL')
    expect(opnsenseApi.importToPending).not.toHaveBeenCalled()
    expect(opnsenseApi.testConnection).not.toHaveBeenCalled()
  })
})
