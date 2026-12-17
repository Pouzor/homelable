import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

vi.mock('sonner', async () => (await import('@/test/mocks')).mockSonner())
vi.mock('@/api/client', () => ({ designsApi: { discoveredLinks: vi.fn() } }))

import { designsApi, type DiscoveredLinksData } from '@/api/client'
import { toast } from 'sonner'
import { LinkReviewButton } from '../LinkReviewButton'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { makeEdge, makeNode } from '@/test/factories'

const LINKS: DiscoveredLinksData = {
  links: [
    { source: 'core', target: 'desk', discovery_source: 'snmp_lldp', type: 'ethernet',
      source_handle: 'bottom', target_handle: 'top', label: 'port 2 → ether1', speed: '1 Gbps' },
    { source: 'desk', target: 'nas', discovery_source: 'snmp_fdb', type: 'ethernet',
      source_handle: 'bottom', target_handle: 'top', label: 'ether4', speed: null },
  ],
  tracked_nodes: ['core', 'desk', 'nas', 'pi'],
  sources: ['snmp_lldp', 'snmp_fdb'],
}
const STALE = makeEdge('stale', 'core', 'pi', { data: { type: 'ethernet', discovery_source: 'snmp_fdb' } })

function serve(data: DiscoveredLinksData) {
  vi.mocked(designsApi.discoveredLinks).mockResolvedValue({ data } as never)
}

describe('LinkReviewButton', () => {
  beforeEach(() => {
    vi.mocked(designsApi.discoveredLinks).mockReset()
    vi.mocked(toast.success).mockReset()
    useDesignStore.setState({ activeDesignId: 'd1' })
    useCanvasStore.setState({
      nodes: ['core', 'desk', 'nas', 'pi'].map((id) => makeNode(id, { label: id.toUpperCase() })),
      edges: [STALE],
      hasUnsavedChanges: false,
      past: [],
      future: [],
    })
  })

  it('stays hidden when the links agree with the canvas', async () => {
    serve({ ...LINKS, links: [] })
    useCanvasStore.setState({ edges: [] })
    const { container } = render(<LinkReviewButton />)
    await waitFor(() => expect(designsApi.discoveredLinks).toHaveBeenCalledWith('d1'))
    expect(container.innerHTML).toBe('')
  })

  it('stays hidden, and asks nothing, without an open design', () => {
    useDesignStore.setState({ activeDesignId: null })
    const { container } = render(<LinkReviewButton />)
    expect(designsApi.discoveredLinks).not.toHaveBeenCalled()
    expect(container.innerHTML).toBe('')
  })

  it('counts the changes and lists them by node label', async () => {
    serve(LINKS)
    render(<LinkReviewButton />)
    fireEvent.click(await screen.findByRole('button', { name: /3 link changes/ }))
    expect(screen.getByLabelText('CORE → DESK')).toBeDefined()
    expect(screen.getByLabelText('DESK → NAS')).toBeDefined()
    expect(screen.getByLabelText('CORE → PI')).toBeDefined()
  })

  it('applies only what is ticked and leaves the canvas to be saved', async () => {
    serve(LINKS)
    render(<LinkReviewButton />)
    fireEvent.click(await screen.findByRole('button', { name: /3 link changes/ }))
    fireEvent.click(screen.getByLabelText('CORE → PI')) // keep the stale edge
    fireEvent.click(screen.getByRole('button', { name: 'Apply 2' }))

    const s = useCanvasStore.getState()
    expect(s.hasUnsavedChanges).toBe(true)
    expect(s.edges.map((e) => [e.source, e.target])).toEqual([['core', 'pi'], ['core', 'desk'], ['desk', 'nas']])
    expect(toast.success).toHaveBeenCalledWith('Applied 2 link change(s) — save the canvas to keep them')
  })

  it('refetches after a scan or sync ends', async () => {
    serve(LINKS)
    render(<LinkReviewButton />)
    await waitFor(() => expect(designsApi.discoveredLinks).toHaveBeenCalledTimes(1))
    act(() => useCanvasStore.getState().notifyScanDeviceFound())
    await waitFor(() => expect(designsApi.discoveredLinks).toHaveBeenCalledTimes(2))
  })

  it('does not compare the links of the design just left with the next one', async () => {
    let resolve: (v: unknown) => void = () => {}
    vi.mocked(designsApi.discoveredLinks)
      .mockResolvedValueOnce({ data: LINKS } as never)
      .mockReturnValueOnce(new Promise((r) => { resolve = r }) as never)
    render(<LinkReviewButton />)
    await screen.findByRole('button', { name: /3 link changes/ })
    act(() => useDesignStore.setState({ activeDesignId: 'd2' }))
    expect(screen.queryByRole('button', { name: /link change/ })).toBeNull()
    await act(async () => resolve({ data: { ...LINKS, links: [], tracked_nodes: [] } }))
    expect(screen.queryByRole('button', { name: /link change/ })).toBeNull()
  })
})
