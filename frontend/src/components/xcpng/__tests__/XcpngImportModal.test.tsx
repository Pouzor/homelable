import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { XcpngImportModal } from '../XcpngImportModal'

vi.mock('@/api/client', () => ({
  xcpngApi: {
    testConnection: vi.fn(),
    importToPending: vi.fn(),
  },
}))
vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())

import { xcpngApi } from '@/api/client'
import { toast } from 'sonner'

function typeHost(value = 'xo.lan') {
  fireEvent.change(screen.getByPlaceholderText('xo.example.lan'), { target: { value } })
}

const importButton = () => screen.getByRole('button', { name: /import to inventory/i })

describe('XcpngImportModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(xcpngApi.importToPending).mockResolvedValue({ data: { id: 'run-1', status: 'running' } } as never)
  })

  it('imports with blank credentials so the server env is used', async () => {
    render(<XcpngImportModal open onClose={vi.fn()} />)
    typeHost()
    fireEvent.click(importButton())

    await waitFor(() => expect(xcpngApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(xcpngApi.importToPending).mock.calls[0][0]).toEqual({
      host: 'xo.lan', username: undefined, password: undefined, verify_tls: false,
    })
  })

  it('sends what the user typed', async () => {
    render(<XcpngImportModal open onClose={vi.fn()} />)
    typeHost('  ws://xo.lan  ')
    fireEvent.change(screen.getByPlaceholderText('user@example.com'), { target: { value: ' me@x.io ' } })
    fireEvent.change(screen.getByPlaceholderText('••••••••'), { target: { value: 's3cret' } })
    fireEvent.click(screen.getByLabelText(/Verify TLS certificate/))
    fireEvent.click(importButton())

    await waitFor(() => expect(xcpngApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(xcpngApi.importToPending).mock.calls[0][0]).toEqual({
      host: 'ws://xo.lan', username: 'me@x.io', password: 's3cret', verify_tls: true,
    })
  })

  it('warns that ws:// sends the password unencrypted', () => {
    render(<XcpngImportModal open onClose={vi.fn()} />)
    expect(screen.getByText(/travels unencrypted/)).toBeInTheDocument()
  })

  it('shows the test result', async () => {
    vi.mocked(xcpngApi.testConnection).mockResolvedValue({
      data: { connected: true, message: 'Connected to XO — 2 host(s), 14 VM(s)' },
    } as never)
    render(<XcpngImportModal open onClose={vi.fn()} />)
    typeHost()
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    expect(await screen.findByText(/2 host\(s\), 14 VM\(s\)/)).toBeInTheDocument()
  })

  it('refreshes the inventory and closes after the import starts', async () => {
    const onClose = vi.fn()
    const onInventoryImported = vi.fn()
    render(<XcpngImportModal open onClose={onClose} onInventoryImported={onInventoryImported} />)
    typeHost()
    fireEvent.click(importButton())

    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith('XCP-ng import started')
    expect(onInventoryImported).toHaveBeenCalled()
  })

  it("shows the backend's reason for a failed import and stays open", async () => {
    const onClose = vi.fn()
    vi.mocked(xcpngApi.importToPending).mockRejectedValue({
      isAxiosError: true,
      response: { status: 400, data: { detail: 'No XCP-ng credentials provided and none configured on the server.' } },
      message: 'Request failed with status code 400',
    })
    render(<XcpngImportModal open onClose={onClose} />)
    typeHost()
    fireEvent.click(importButton())

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'No XCP-ng credentials provided and none configured on the server.',
    ))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('refuses to call the API without a host', () => {
    render(<XcpngImportModal open onClose={vi.fn()} />)
    fireEvent.click(importButton())
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    expect(toast.error).toHaveBeenCalledWith('Enter the Xen Orchestra host')
    expect(xcpngApi.importToPending).not.toHaveBeenCalled()
    expect(xcpngApi.testConnection).not.toHaveBeenCalled()
  })
})
