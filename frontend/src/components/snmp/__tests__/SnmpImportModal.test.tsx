import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { SnmpImportModal } from '../SnmpImportModal'

vi.mock('@/api/client', () => ({
  snmpApi: {
    getConfig: vi.fn(),
    testConnection: vi.fn(),
    importToPending: vi.fn(),
  },
}))
vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())

import { snmpApi } from '@/api/client'
import { toast } from 'sonner'

const NO_ENV = { hosts: [], port: 161, version: '2c', credentials_configured: false }
const IMPORTED = {
  device_count: 5, pending_created: 4, pending_updated: 1, link_count: 4,
  endpoint_count: 0, endpoints_created: 0, shared_ports: [],
  targets: [{ host: '10.0.0.2', ok: true, error: null, name: 'core-sw', neighbours: 3 }],
}

function setup(props: Partial<Parameters<typeof SnmpImportModal>[0]> = {}) {
  const all = { open: true, onClose: vi.fn(), onInventoryImported: vi.fn(), ...props }
  render(<SnmpImportModal {...all} />)
  return all
}

const typeTargets = (value: string) =>
  fireEvent.change(screen.getByLabelText('Switches'), { target: { value } })
const importButton = () => screen.getByRole('button', { name: /import to inventory/i })

describe('SnmpImportModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(snmpApi.getConfig).mockResolvedValue({ data: NO_ENV } as never)
    vi.mocked(snmpApi.importToPending).mockResolvedValue({ data: IMPORTED } as never)
  })

  it('refuses to import before a switch is entered', async () => {
    setup()
    await waitFor(() => expect(snmpApi.getConfig).toHaveBeenCalled())
    expect(importButton()).toBeDisabled()
    typeTargets('10.0.0.2')
    expect(importButton()).toBeEnabled()
  })

  it('sends the parsed targets, port and v2c community', async () => {
    setup()
    typeTargets('10.0.0.2\n10.0.0.3, 10.0.0.2')
    fireEvent.change(screen.getByLabelText('Port'), { target: { value: '1161' } })
    fireEvent.change(screen.getByLabelText(/^Community/), { target: { value: 'lab' } })
    fireEvent.click(importButton())

    await waitFor(() => expect(snmpApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(snmpApi.importToPending).mock.calls[0][0]).toEqual({
      targets: ['10.0.0.2', '10.0.0.3'],
      port: 1161,
      credentials: { version: '2c', community: 'lab' },
      modes: { endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 1 },
    })
  })

  it('prefills the server hosts and imports with the server credential', async () => {
    vi.mocked(snmpApi.getConfig).mockResolvedValue({
      data: { hosts: ['10.0.0.2', '10.0.0.3'], port: 161, version: '2c', credentials_configured: true },
    } as never)
    setup()
    await waitFor(() => expect(screen.getByLabelText('Switches')).toHaveValue('10.0.0.2\n10.0.0.3'))
    expect(screen.getByRole('note')).toHaveTextContent("Using the server's credential (10.0.0.2, 10.0.0.3 only)")

    fireEvent.click(importButton())
    await waitFor(() => expect(snmpApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(snmpApi.importToPending).mock.calls[0][0].credentials).toBeUndefined()
  })

  it('drops the server-credential note once a community is typed', async () => {
    vi.mocked(snmpApi.getConfig).mockResolvedValue({
      data: { hosts: ['10.0.0.2'], port: 161, version: '2c', credentials_configured: true },
    } as never)
    setup()
    await screen.findByRole('note')
    fireEvent.change(screen.getByLabelText(/^Community/), { target: { value: 'mine' } })
    expect(screen.queryByRole('note')).not.toBeInTheDocument()
  })

  it('switches to v3 fields and disables the privacy password when privacy is off', async () => {
    setup()
    fireEvent.click(screen.getByLabelText('SNMP v3'))
    expect(screen.queryByLabelText(/^Community/)).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('User'), { target: { value: 'lab' } })
    fireEvent.change(screen.getByLabelText('Auth'), { target: { value: 'SHA512' } })
    fireEvent.change(screen.getByLabelText('Auth password'), { target: { value: 'authpass1' } })
    fireEvent.change(screen.getByLabelText('Privacy'), { target: { value: 'none' } })
    expect(screen.getByLabelText('Privacy password')).toBeDisabled()

    typeTargets('10.0.0.2')
    fireEvent.click(importButton())
    await waitFor(() => expect(snmpApi.importToPending).toHaveBeenCalled())
    expect(vi.mocked(snmpApi.importToPending).mock.calls[0][0].credentials).toEqual({
      version: '3', v3_user: 'lab', v3_auth_protocol: 'SHA512', v3_auth_key: 'authpass1',
      v3_priv_protocol: 'none', v3_priv_key: undefined,
    })
  })

  it('lists how each target answered the test', async () => {
    vi.mocked(snmpApi.testConnection).mockResolvedValue({
      data: {
        connected: true,
        message: 'Connected — 1/2 target(s) answered, 3 LLDP neighbour(s)',
        targets: [
          { host: '10.0.0.2', ok: true, error: null, name: 'core-sw', neighbours: 3 },
          { host: '10.0.0.9', ok: false, error: 'No SNMP response received before timeout', name: null, neighbours: 0 },
        ],
      },
    } as never)
    setup()
    typeTargets('10.0.0.2 10.0.0.9')
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))

    const list = await screen.findByRole('list', { name: 'Targets' })
    expect(list).toHaveTextContent('core-sw · 3 LLDP neighbour(s)')
    expect(list).toHaveTextContent('10.0.0.9No SNMP response received before timeout')
    expect(screen.getByRole('status')).toHaveTextContent('1/2 target(s) answered')
  })

  it('reports the import, opens the inventory and closes', async () => {
    const props = setup()
    typeTargets('10.0.0.2')
    fireEvent.click(importButton())
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
      'Imported 5 device(s) and 4 link(s) — 4 new, 1 updated',
    ))
    expect(props.onInventoryImported).toHaveBeenCalled()
    expect(props.onClose).toHaveBeenCalled()
  })

  it('warns about the targets that did not answer', async () => {
    vi.mocked(snmpApi.importToPending).mockResolvedValue({
      data: { ...IMPORTED, targets: [...IMPORTED.targets, { host: '10.0.0.9', ok: false, error: 'timeout', name: null, neighbours: 0 }] },
    } as never)
    setup()
    typeTargets('10.0.0.2 10.0.0.9')
    fireEvent.click(importButton())
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('No answer from 10.0.0.9')))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows the backend reason when the import fails', async () => {
    vi.mocked(snmpApi.importToPending).mockRejectedValue({
      isAxiosError: true,
      response: { data: { detail: 'No SNMP credential provided and none configured on the server.' } },
    })
    const props = setup()
    typeTargets('10.0.0.2')
    fireEvent.click(importButton())
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
      'No SNMP credential provided and none configured on the server.',
    ))
    expect(props.onClose).not.toHaveBeenCalled()
  })

  it('does not ask the server for its config while closed', () => {
    setup({ open: false })
    expect(snmpApi.getConfig).not.toHaveBeenCalled()
  })
})

describe('SnmpImportModal — hosts from the MAC tables', () => {
  const FULL = {
    ...IMPORTED, endpoint_count: 0, endpoints_created: 0, shared_ports: [],
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(snmpApi.getConfig).mockResolvedValue({ data: NO_ENV } as never)
    vi.mocked(snmpApi.importToPending).mockResolvedValue({ data: FULL } as never)
  })

  const sentModes = () => vi.mocked(snmpApi.importToPending).mock.calls[0][0].modes

  it('sends the default modes: known hosts only, one MAC per port', async () => {
    setup()
    typeTargets('10.0.0.2')
    fireEvent.click(importButton())
    await waitFor(() => expect(snmpApi.importToPending).toHaveBeenCalled())
    expect(sentModes()).toEqual({ endpoint_links: true, unknown_endpoints: false, edge_port_max_macs: 1 })
  })

  it('sends what the user set', async () => {
    setup()
    typeTargets('10.0.0.2')
    fireEvent.click(screen.getByLabelText('Add hosts the inventory does not know'))
    fireEvent.change(screen.getByLabelText('Max MACs per port'), { target: { value: '4' } })
    fireEvent.click(importButton())
    await waitFor(() => expect(snmpApi.importToPending).toHaveBeenCalled())
    expect(sentModes()).toEqual({ endpoint_links: true, unknown_endpoints: true, edge_port_max_macs: 4 })
  })

  it('greys out the sub-options when the MAC tables are off', async () => {
    setup()
    fireEvent.click(screen.getByLabelText('Hosts from the MAC tables'))
    expect(screen.getByLabelText('Add hosts the inventory does not know')).toBeDisabled()
    expect(screen.getByLabelText('Max MACs per port')).toBeDisabled()
    typeTargets('10.0.0.2')
    fireEvent.click(importButton())
    await waitFor(() => expect(snmpApi.importToPending).toHaveBeenCalled())
    expect(sentModes()?.endpoint_links).toBe(false)
  })

  it('shows hosts per switch and the shared ports after a test', async () => {
    vi.mocked(snmpApi.testConnection).mockResolvedValue({
      data: {
        connected: true,
        message: 'Connected — 1/1 target(s) answered, 3 LLDP neighbour(s)',
        targets: [{ host: '10.0.0.2', ok: true, error: null, name: 'core-sw', neighbours: 3, endpoints: 1 }],
        shared_ports: [{ switch: 'core-sw', port: 'port 5', macs: 3 }],
      },
    } as never)
    setup()
    typeTargets('10.0.0.2')
    fireEvent.click(screen.getByRole('button', { name: /test connection/i }))
    const list = await screen.findByRole('list', { name: 'Targets' })
    expect(list).toHaveTextContent('core-sw · 3 LLDP neighbour(s) · 1 host(s) by MAC')
    expect(screen.getByRole('list', { name: 'Shared ports' })).toHaveTextContent('core-sw port 5 · 3 MACs')
  })

  it('reports the hosts tied and the ports skipped', async () => {
    vi.mocked(snmpApi.importToPending).mockResolvedValue({
      data: {
        ...FULL, link_count: 6, endpoint_count: 2, endpoints_created: 1,
        shared_ports: [{ switch: 'core-sw', port: 'port 5', macs: 3 }],
      },
    } as never)
    setup()
    typeTargets('10.0.0.2')
    fireEvent.click(importButton())
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
      'Imported 5 device(s) and 6 link(s) — 4 new, 1 updated, 2 host(s) tied to their port (1 new), ' +
      '1 shared port(s) skipped',
    ))
  })
})
