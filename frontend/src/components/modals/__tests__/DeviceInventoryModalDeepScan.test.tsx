/**
 * Bulk deep scan (issue #480): select devices in the inventory, deep-scan them
 * one after another under a single run, and fold the fresh services back onto
 * the canvas when it ends.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { DeviceInventoryModal } from '../DeviceInventoryModal'
import { useCanvasStore } from '@/stores/canvasStore'

vi.mock('@/stores/canvasStore')

const mockPending = vi.fn()
const mockHidden = vi.fn()
const mockBulkRescan = vi.fn()
const mockRun = vi.fn()
const mockStop = vi.fn()
const mockBulkApprove = vi.fn()
const mockApplyDeviceFacts = vi.fn()
const mockNotifyScanDeviceFound = vi.fn()

vi.mock('@/api/client', () => ({
  scanApi: {
    pending: (...a: unknown[]) => mockPending(...a),
    hidden: (...a: unknown[]) => mockHidden(...a),
    bulkRescan: (...a: unknown[]) => mockBulkRescan(...a),
    run: (...a: unknown[]) => mockRun(...a),
    stop: (...a: unknown[]) => mockStop(...a),
    bulkApprove: (...a: unknown[]) => mockBulkApprove(...a),
  },
}))

vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())

vi.mock('@/components/modals/InventoryDeviceModal', () => ({
  InventoryDeviceModal: () => null,
}))

function device(id: string, ip: string | null) {
  return {
    id,
    ip,
    hostname: `host-${id}`,
    mac: null,
    os: null,
    services: [],
    suggested_type: 'server',
    status: 'pending',
    discovery_source: 'arp',
    discovered_at: '2026-01-01T00:00:00Z',
  }
}

const NAS = device('nas', '192.168.1.10')
const PI = device('pi', '192.168.1.11')

const RUNNING = { id: 'run-1', status: 'running', kind: 'device', ranges: [], devices_found: 0, error: null }

beforeEach(() => {
  vi.clearAllMocks()
  const store = { addNode: vi.fn(), scanEventTs: 0, setSelectedNode: vi.fn() }
  vi.mocked(useCanvasStore).mockImplementation(((sel?: (s: unknown) => unknown) =>
    sel ? sel(store) : store) as unknown as typeof useCanvasStore)
  ;(useCanvasStore as unknown as { getState: () => unknown }).getState = () => ({
    applyDeviceFacts: mockApplyDeviceFacts,
    notifyScanDeviceFound: mockNotifyScanDeviceFound,
  })
  mockPending.mockResolvedValue({ data: [NAS, PI] })
  mockHidden.mockResolvedValue({ data: [] })
  mockBulkRescan.mockResolvedValue({ data: { run: RUNNING, queued: ['nas', 'pi'], skipped: [] } })
  mockRun.mockResolvedValue({ data: RUNNING })
  mockStop.mockResolvedValue({ data: { stopping: true } })
})

afterEach(() => {
  vi.useRealTimers()
})

Element.prototype.scrollIntoView = vi.fn()

async function selectBoth() {
  await waitFor(() => expect(screen.getByTestId('pending-card-nas')).toBeInTheDocument())
  fireEvent.click(screen.getByRole('button', { name: 'Select mode' }))
  fireEvent.click(screen.getByTestId('pending-card-nas'))
  fireEvent.click(screen.getByTestId('pending-card-pi'))
}

/** Open the port-range dialog from the selection bar and start the scan. */
async function startScan(ports?: string) {
  fireEvent.click(screen.getByTestId('bulk-rescan'))
  const input = await screen.findByTestId('deep-scan-ports')
  if (ports) fireEvent.change(input, { target: { value: ports } })
  await act(async () => { fireEvent.click(screen.getByTestId('deep-scan-start')) })
}

describe('DeviceInventoryModal — bulk deep scan', () => {
  it('needs a selection before it can start', async () => {
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await waitFor(() => expect(screen.getByTestId('pending-card-nas')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Select mode' }))
    expect(screen.getByTestId('bulk-rescan')).toBeDisabled()

    fireEvent.click(screen.getByTestId('pending-card-nas'))
    expect(screen.getByTestId('bulk-rescan')).toBeEnabled()
    expect(screen.getByTestId('bulk-rescan')).toHaveTextContent('Deep scan (1)')
  })

  it('deep-scans the selection over the range picked in the dialog', async () => {
    const { toast } = await import('sonner')
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()

    fireEvent.click(screen.getByTestId('bulk-rescan'))
    expect(await screen.findByText('Deep scan — 2 devices')).toBeInTheDocument()
    expect(screen.getByTestId('deep-scan-ports')).toHaveValue('1-65535')
    fireEvent.change(screen.getByTestId('deep-scan-ports'), { target: { value: '1-1024' } })
    await act(async () => { fireEvent.click(screen.getByTestId('deep-scan-start')) })

    await waitFor(() => expect(mockBulkRescan).toHaveBeenCalledWith(['nas', 'pi'], { ports: '1-1024' }))
    expect(toast.info).toHaveBeenCalledWith(
      'Deep scan started — 2 devices, 1,024 ports each',
      expect.anything(),
    )
    // The selection is spent, and the bar now offers to stop the run.
    expect(screen.getByText('0 selected')).toBeInTheDocument()
    expect(screen.getByTestId('bulk-rescan-stop')).toBeInTheDocument()
    expect(screen.queryByTestId('bulk-rescan')).toBeNull()
  })

  it('does not approve the selection when Enter starts the scan', async () => {
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    fireEvent.click(screen.getByTestId('bulk-rescan'))
    await screen.findByTestId('deep-scan-start')

    // Enter and Escape belong to the dialog while it is up.
    fireEvent.keyDown(window, { key: 'Enter' })
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(mockBulkApprove).not.toHaveBeenCalled()
    expect(screen.getByText('2 selected')).toBeInTheDocument()
  })

  it('says which devices it left out', async () => {
    const { toast } = await import('sonner')
    mockBulkRescan.mockResolvedValue({
      data: {
        run: RUNNING,
        queued: ['nas'],
        skipped: [{ device_id: 'pi', reason: 'already_scanning' }],
      },
    })
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith('1 skipped — 1 already being scanned')
    )
    expect(toast.info).toHaveBeenCalledWith(
      'Deep scan started — 1 device, 65,535 ports each',
      expect.anything(),
    )
  })

  it("shows the backend's reason when nothing can be scanned", async () => {
    const { toast } = await import('sonner')
    mockBulkRescan.mockRejectedValue({
      response: { data: { detail: 'None of the selected devices can be deep-scanned (2 without an IP address)' } },
    })
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'None of the selected devices can be deep-scanned (2 without an IP address)'
      )
    )
    // Nothing started: the selection stays, and so does the button.
    expect(screen.getByText('2 selected')).toBeInTheDocument()
    expect(screen.getByTestId('bulk-rescan')).toBeEnabled()
  })

  it('stops the run through the same ScanRun Scan History shows', async () => {
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()

    fireEvent.click(await screen.findByTestId('bulk-rescan-stop'))
    await waitFor(() => expect(mockStop).toHaveBeenCalledWith('run-1'))
  })

  it('brings the fresh services onto the canvas when the run ends', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { toast } = await import('sonner')
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()
    await screen.findByTestId('bulk-rescan-stop')

    const freshNas = { ...NAS, services: [{ port: 445, protocol: 'tcp', service_name: 'SMB' }] }
    const freshPi = { ...PI, services: [{ port: 22, protocol: 'tcp', service_name: 'SSH' }] }
    const other = device('other', '192.168.1.99')
    mockRun.mockResolvedValue({ data: { ...RUNNING, status: 'done' } })
    // A slow answer, as over a real network: React re-renders before it lands,
    // and the result must still be applied.
    mockPending.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ data: [freshNas, freshPi, other] }), 500)),
    )
    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deep scan done — 2 devices'))
    // Only the rows this run swept are pushed onto their canvas nodes.
    expect(mockApplyDeviceFacts.mock.calls.map((c) => c[0])).toEqual(['nas', 'pi'])
    expect(mockApplyDeviceFacts.mock.calls[0][1].services).toEqual(freshNas.services)
    expect(mockNotifyScanDeviceFound).toHaveBeenCalled()
    expect(screen.getByTestId('bulk-rescan')).toBeInTheDocument()

    // Polling ends with the run.
    const calls = mockRun.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    expect(mockRun.mock.calls.length).toBe(calls)
  })

  it('says partial when the run carries notes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { toast } = await import('sonner')
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()
    await screen.findByTestId('bulk-rescan-stop')

    const notes = 'host-pi: Scanned 3/8 port ranges (1 open) — the rest was not reached'
    mockRun.mockResolvedValue({ data: { ...RUNNING, status: 'done', error: notes } })
    await act(async () => { await vi.advanceTimersByTimeAsync(3100) })

    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith('Deep scan partial — 2 devices', { description: notes })
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('keeps what was scanned before a stop', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { toast } = await import('sonner')
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()
    await screen.findByTestId('bulk-rescan-stop')

    mockRun.mockResolvedValue({ data: { ...RUNNING, status: 'cancelled' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(3100) })

    await waitFor(() => expect(toast.info).toHaveBeenCalledWith('Deep scan stopped', expect.anything()))
    expect(mockApplyDeviceFacts).toHaveBeenCalled()
  })

  it('reports a failed run without touching the canvas', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { toast } = await import('sonner')
    render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()
    await screen.findByTestId('bulk-rescan-stop')

    mockRun.mockResolvedValue({ data: { ...RUNNING, status: 'error', error: 'nmap missing' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(3100) })

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Deep scan failed: nmap missing'))
    expect(mockApplyDeviceFacts).not.toHaveBeenCalled()
    await waitFor(() => expect(screen.getByTestId('bulk-rescan')).toBeInTheDocument())
  })

  it('still reports the result after the inventory is closed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { toast } = await import('sonner')
    const { rerender } = render(<DeviceInventoryModal open onClose={vi.fn()} />)
    await selectBoth()
    await startScan()
    await screen.findByTestId('bulk-rescan-stop')

    rerender(<DeviceInventoryModal open={false} onClose={vi.fn()} />)
    mockRun.mockResolvedValue({ data: { ...RUNNING, status: 'done' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(3100) })

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Deep scan done — 2 devices'))
  })

  it('is not offered for hidden devices', async () => {
    mockHidden.mockResolvedValue({ data: [{ ...NAS, status: 'hidden' }] })
    render(<DeviceInventoryModal open onClose={vi.fn()} initialStatus="hidden" />)
    await waitFor(() => expect(screen.getByTestId('pending-card-nas')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Select mode' }))
    expect(screen.queryByTestId('bulk-rescan')).toBeNull()
  })
})
