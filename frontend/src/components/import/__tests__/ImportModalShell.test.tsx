import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Server } from 'lucide-react'
import { ImportModalShell } from '../ImportModalShell'
import type { ConnectionTest, ConnectionStatus } from '@/hooks/useConnectionTest'
import { IMPORTER } from '@/utils/importers'

const connection = (status: ConnectionStatus = 'idle', message = ''): ConnectionTest => ({
  status,
  message,
  testing: status === 'testing',
  run: vi.fn(),
  reset: vi.fn(),
})

const renderShell = (props: Partial<Parameters<typeof ImportModalShell>[0]> = {}) => {
  const handlers = { onClose: vi.fn(), onTest: vi.fn(), onImport: vi.fn() }
  render(
    <ImportModalShell
      importer="unifi"
      open
      onClose={handlers.onClose}
      connection={connection()}
      onTest={handlers.onTest}
      action={{ label: 'Import to Inventory', onClick: handlers.onImport }}
      busy={false}
      {...props}
    >
      <input aria-label="Controller host" />
    </ImportModalShell>,
  )
  return handlers
}

const actionButton = () => screen.getByRole('button', { name: /import to inventory/i })
const testButton = () => screen.getByRole('button', { name: /test connection/i })

describe('ImportModalShell', () => {
  it('renders nothing when closed', () => {
    renderShell({ open: false })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it("titles the dialog with the registry's product name", () => {
    renderShell()
    expect(screen.getByText('UniFi Import')).toBeInTheDocument()
  })

  it('takes a title override', () => {
    renderShell({ importer: 'zwave', title: 'Z-Wave Import' })
    expect(screen.getByText('Z-Wave Import')).toBeInTheDocument()
  })

  it('renders the source fields it is given', () => {
    renderShell()
    expect(screen.getByLabelText('Controller host')).toBeInTheDocument()
  })

  it("paints the import button in the importer's accent, with its readable text colour", () => {
    renderShell({ importer: 'proxmox' })
    expect(actionButton()).toHaveStyle({ background: IMPORTER.proxmox.accent, color: IMPORTER.proxmox.onAccent })
  })

  it('keeps the actions in the body and Cancel alone in the footer', () => {
    renderShell()
    const named = screen.getAllByRole('button').map((b) => b.textContent?.trim()).filter(Boolean)
    // 'Close' is the dialog's own corner button, rendered last.
    expect(named).toEqual(['Test Connection', 'Import to Inventory', 'Cancel', 'Close'])
  })

  it('puts the footer slot after Cancel', () => {
    renderShell({ footer: <button type="button">Add 2 to Canvas</button> })
    const named = screen.getAllByRole('button').map((b) => b.textContent?.trim()).filter(Boolean)
    expect(named.slice(2)).toEqual(['Cancel', 'Add 2 to Canvas', 'Close'])
  })

  it('wires Test Connection, the action and Cancel', () => {
    const { onTest, onImport, onClose } = renderShell()
    fireEvent.click(testButton())
    fireEvent.click(actionButton())
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onTest).toHaveBeenCalledOnce()
    expect(onImport).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('shows no banner while idle', () => {
    renderShell()
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('shows the answer once a test has run', () => {
    renderShell({ connection: connection('fail', 'Connection refused') })
    expect(screen.getByRole('status')).toHaveTextContent('Connection refused')
  })

  it('says Testing… and locks both buttons while a test runs', () => {
    renderShell({ connection: connection('testing', 'stale answer') })
    expect(screen.getByRole('status')).toHaveTextContent('Testing…')
    expect(testButton()).toBeDisabled()
    expect(actionButton()).toBeDisabled()
  })

  it('locks both buttons while the import runs', () => {
    renderShell({ busy: true })
    expect(testButton()).toBeDisabled()
    expect(actionButton()).toBeDisabled()
  })

  it('refuses the action when the modal says so, and leaves the test available', () => {
    renderShell({ action: { label: 'Import to Inventory', onClick: vi.fn(), disabled: true } })
    expect(actionButton()).toBeDisabled()
    expect(testButton()).toBeEnabled()
  })

  it('renders the options, hint and results slots', () => {
    renderShell({
      options: <p>Import from</p>,
      hint: 'Leave the credentials blank',
      results: <p>Devices (2/2 selected)</p>,
      action: { label: 'Fetch Guests', icon: Server, onClick: vi.fn() },
    })
    expect(screen.getByText('Import from')).toBeInTheDocument()
    expect(screen.getByText('Leave the credentials blank')).toBeInTheDocument()
    expect(screen.getByText('Devices (2/2 selected)')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /fetch guests/i })).toBeInTheDocument()
  })
})
