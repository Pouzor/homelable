import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { PfsenseImportModal } from '../PfsenseImportModal'

vi.mock('@/api/client', () => ({
  pfsenseApi: {
    testConnection: vi.fn(),
    importToPending: vi.fn(),
  },
}))
vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())

import { pfsenseApi } from '@/api/client'
import { toast } from 'sonner'

const importResult = {
  data: { device_count: 4, pending_created: 3, pending_updated: 1, infra_count: 1, client_count: 3 },
}

function typeUrl(value = 'https://10.99.0.1') {
  fireEvent.change(screen.getByPlaceholderText('https://192.168.1.1'), { target: { value } })
}

const importButton = () => screen.getByRole('button', { name: /import to inventory/i })

describe('PfsenseImportModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(pfsenseApi.importToPending).mockResolvedValue(importResult as never)
  })

  it('imports the firewall and its DHCP clients by default, credentials from the server', async () => {
    render(<PfsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(importButton())

    await waitFor(() => expect(pfsenseApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(pfsenseApi.importToPending).mock.calls[0][0]).toEqual({
      url: 'https://10.99.0.1',
      api_key: undefined,
      verify_tls: false,
      modes: { infrastructure: true, dhcp_clients: true, arp_clients: false },
    })
  })

  it('sends what the user typed and ticked', async () => {
    render(<PfsenseImportModal open onClose={vi.fn()} />)
    typeUrl('  https://fw.lan:8443 ')
    fireEvent.change(screen.getByPlaceholderText('API key'), { target: { value: ' thekey ' } })
    fireEvent.click(screen.getByLabelText('Firewall'))
    fireEvent.click(screen.getByLabelText('ARP-only hosts'))
    fireEvent.click(screen.getByLabelText(/Verify TLS certificate/))
    fireEvent.click(importButton())

    await waitFor(() => expect(pfsenseApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(pfsenseApi.importToPending).mock.calls[0][0]).toEqual({
      url: 'https://fw.lan:8443',
      api_key: 'thekey',
      verify_tls: true,
      modes: { infrastructure: false, dhcp_clients: true, arp_clients: true },
    })
  })

  it('blocks the import when every source is unticked', () => {
    render(<PfsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(screen.getByLabelText('Firewall'))
    fireEvent.click(screen.getByLabelText('DHCP clients'))
    expect(importButton()).toBeDisabled()
    expect(screen.getByText('Select at least one source.')).toBeInTheDocument()
    expect(pfsenseApi.importToPending).not.toHaveBeenCalled()
  })

  it('shows what a test found: the client count', async () => {
    vi.mocked(pfsenseApi.testConnection).mockResolvedValue({
      data: {
        connected: true,
        message: 'Connected to pfSense 2.7.2 — 3 client(s) to import',
        counts: { infrastructure: 1, clients: 3 },
      },
    } as never)
    render(<PfsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))

    expect(await screen.findByText('3 client(s) with these sources')).toBeInTheDocument()
    expect(screen.getByText('found')).toBeInTheDocument()

    // Another tick: the counts answered for the previous ones.
    fireEvent.click(screen.getByLabelText('ARP-only hosts'))
    expect(screen.queryByText('3 client(s) with these sources')).not.toBeInTheDocument()
  })

  it('reports the connection failure, with no counts', async () => {
    vi.mocked(pfsenseApi.testConnection).mockResolvedValue({
      data: { connected: false, message: 'pfSense rejected the API key', counts: null },
    } as never)
    render(<PfsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))

    expect(await screen.findByText(/rejected the API key/)).toBeInTheDocument()
    expect(screen.queryByText(/client\(s\) with these sources/)).not.toBeInTheDocument()
  })

  it('reports what the import created, refreshes the inventory and closes', async () => {
    const onClose = vi.fn()
    const onInventoryImported = vi.fn()
    render(<PfsenseImportModal open onClose={onClose} onInventoryImported={onInventoryImported} />)
    typeUrl()
    fireEvent.click(importButton())

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith('Imported the firewall and 3 client(s) — 3 new, 1 updated')
    expect(onInventoryImported).toHaveBeenCalled()
  })

  it("shows the backend's reason for a failed import and stays open", async () => {
    const onClose = vi.fn()
    vi.mocked(pfsenseApi.importToPending).mockRejectedValue({
      isAxiosError: true,
      response: { status: 502, data: { detail: 'Cannot reach 10.99.0.1' } },
      message: 'Request failed with status code 502',
    })
    render(<PfsenseImportModal open onClose={onClose} />)
    typeUrl()
    fireEvent.click(importButton())

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Cannot reach 10.99.0.1'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('forgets the test result and the counts when the URL, the key or the TLS box changes', async () => {
    vi.mocked(pfsenseApi.testConnection).mockResolvedValue({
      data: { connected: true, message: 'Connected to pfSense 2.9.0', counts: { infrastructure: 1, clients: 3 } },
    } as never)
    render(<PfsenseImportModal open onClose={vi.fn()} />)
    typeUrl()
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    expect(await screen.findByText('3 client(s) with these sources')).toBeInTheDocument()

    typeUrl('https://10.99.0.2')
    expect(screen.queryByText('3 client(s) with these sources')).not.toBeInTheDocument()
    expect(screen.queryByText(/Connected to pfSense/)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    expect(await screen.findByText('3 client(s) with these sources')).toBeInTheDocument()
    fireEvent.change(screen.getByPlaceholderText('API key'), { target: { value: 'k' } })
    expect(screen.queryByText('3 client(s) with these sources')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    expect(await screen.findByText('3 client(s) with these sources')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(/Verify TLS certificate/))
    expect(screen.queryByText('3 client(s) with these sources')).not.toBeInTheDocument()
  })

  it('refuses to call the API without a URL', () => {
    render(<PfsenseImportModal open onClose={vi.fn()} />)
    fireEvent.click(importButton())
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    expect(toast.error).toHaveBeenCalledWith('Enter the pfSense URL')
    expect(pfsenseApi.importToPending).not.toHaveBeenCalled()
    expect(pfsenseApi.testConnection).not.toHaveBeenCalled()
  })
})
