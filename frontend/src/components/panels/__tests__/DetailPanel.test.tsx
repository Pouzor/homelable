import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { DetailPanel } from '../DetailPanel'
import * as canvasStore from '@/stores/canvasStore'
import type { NodeData } from '@/types'
import type { Node } from '@xyflow/react'

vi.mock('@/stores/canvasStore', async (importActual) => ({
  ...(await importActual<typeof canvasStore>()),
  useCanvasStore: vi.fn(),
}))

function makeNode(data: Partial<NodeData>): Node<NodeData> {
  return {
    id: 'n1',
    type: data.type ?? 'server',
    position: { x: 0, y: 0 },
    data: {
      label: 'Test Node',
      type: 'server',
      status: 'online',
      services: [],
      ...data,
    },
  }
}

function setupStore(nodeData: Partial<NodeData> = {}, serviceStatuses: Record<string, string> = {}) {
  const state = {
    nodes: [makeNode(nodeData)],
    selectedNodeId: 'n1',
    selectedNodeIds: [],
    setSelectedNode: vi.fn(),
    deleteNode: vi.fn(),
    updateNode: vi.fn(),
    snapshotHistory: vi.fn(),
    createGroup: vi.fn(),
    ungroup: vi.fn(),
    setNodeSize: vi.fn(),
    serviceStatuses,
  }
  // Support both the bare destructure call and the selector-based call.
  vi.mocked(canvasStore.useCanvasStore).mockImplementation(
    ((sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state)) as unknown as typeof canvasStore.useCanvasStore,
  )
}

describe('DetailPanel', () => {
  beforeEach(() => {
    vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
      nodes: [],
      selectedNodeId: null,
      selectedNodeIds: [],
      setSelectedNode: vi.fn(),
      deleteNode: vi.fn(),
      updateNode: vi.fn(),
      snapshotHistory: vi.fn(),
      createGroup: vi.fn(),
      ungroup: vi.fn(),
    } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
  })

  it('renders nothing with no node selected, or for a groupRect', () => {
    const { container, unmount } = render(<DetailPanel onEdit={vi.fn()} />)
    expect(container.firstChild).toBeNull()
    unmount()
    setupStore({ type: 'groupRect', label: 'Zone' })
    const zone = render(<DetailPanel onEdit={vi.fn()} />)
    expect(zone.container.firstChild).toBeNull()
  })

  it('renders nothing for a legend, which has its own editor', () => {
    setupStore({ type: 'legend', label: 'Legend' })
    const { container } = render(<DetailPanel onEdit={vi.fn()} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders node label and status', () => {
    setupStore({ label: 'My Server', status: 'online' })
    render(<DetailPanel onEdit={vi.fn()} />)
    expect(screen.getByText('My Server')).toBeDefined()
    expect(screen.getByText('online')).toBeDefined()
  })


  describe('Properties section', () => {
    it('renders empty state when no properties', () => {
      setupStore({ properties: [] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText(/No properties/)).toBeDefined()
    })

    it('renders properties with key and value', () => {
      setupStore({
        properties: [
          { key: 'CPU Model', value: 'i7-12700K', icon: 'Cpu', visible: true },
          { key: 'RAM', value: '32 GB', icon: 'MemoryStick', visible: false },
        ],
      })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('CPU Model')).toBeDefined()
      // Value is rendered with a middle-dot prefix: "· 32 GB"
      expect(screen.getByText(/32 GB/)).toBeDefined()
    })

    it('shows Properties count when properties exist', () => {
      setupStore({
        properties: [
          { key: 'CPU Model', value: 'i7', icon: null, visible: true },
          { key: 'RAM', value: '16 GB', icon: null, visible: true },
        ],
      })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('Properties (2)')).toBeDefined()
    })

    it('shows add form when Add is clicked', () => {
      setupStore({ properties: [] })
      render(<DetailPanel onEdit={vi.fn()} />)
      // There are multiple "Add" buttons (services + properties) — find the one after "Properties"
      const addButtons = screen.getAllByText('Add')
      fireEvent.click(addButtons[0]) // first Add = properties (rendered above services)
      expect(screen.getByPlaceholderText('Label (e.g. CPU Model)')).toBeDefined()
    })

    it('calls updateNode with new property on Add confirm', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ properties: [] })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      const addButtons = screen.getAllByText('Add')
      fireEvent.click(addButtons[0]) // first Add = properties
      // Form is now open — fill key and value
      fireEvent.change(screen.getByPlaceholderText('Label (e.g. CPU Model)'), { target: { value: 'GPU' } })
      fireEvent.change(screen.getByPlaceholderText(/^Value/), { target: { value: 'RTX 4090' } })
      // The PropertyForm confirm button is labeled "Add" — use the form's confirm button
      fireEvent.keyDown(screen.getByPlaceholderText(/^Value/), { key: 'Enter' })
      expect(updateNode).toHaveBeenCalledOnce()
      const [, payload] = updateNode.mock.calls[0]
      expect(payload.properties[0]).toMatchObject({ key: 'GPU', value: 'RTX 4090', visible: true })
    })

    it('calls updateNode with toggled visibility when eye button is clicked', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ properties: [{ key: 'RAM', value: '32 GB', icon: 'MemoryStick', visible: true }] })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByTitle('Hide on node'))
      expect(updateNode).toHaveBeenCalledOnce()
      const [, payload] = updateNode.mock.calls[0]
      expect(payload.properties[0].visible).toBe(false)
    })

    it('calls updateNode without the property when remove button is clicked', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ properties: [{ key: 'GPU', value: 'RTX 4090', icon: null, visible: true }] })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByTitle('Remove property'))
      expect(updateNode).toHaveBeenCalledOnce()
      const [, payload] = updateNode.mock.calls[0]
      expect(payload.properties).toHaveLength(0)
    })

    it('reorders properties on drag and drop', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ properties: [
          { key: 'A', value: '1', icon: null, visible: true },
          { key: 'B', value: '2', icon: null, visible: true },
          { key: 'C', value: '3', icon: null, visible: true },
        ] })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      const rows = screen.getAllByTitle('Drag to reorder').map(
        (g) => g.closest('[draggable="true"]') as HTMLElement,
      )
      // Drag last (C) onto first (A) position
      fireEvent.dragStart(rows[2])
      fireEvent.dragEnter(rows[0])
      fireEvent.drop(rows[0])

      expect(updateNode).toHaveBeenCalledOnce()
      const [, payload] = updateNode.mock.calls[0]
      expect(payload.properties.map((p: { key: string }) => p.key)).toEqual(['C', 'A', 'B'])
    })

    it('is not draggable with a single property', () => {
      setupStore({ properties: [{ key: 'A', value: '1', icon: null, visible: true }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.queryByTitle('Drag to reorder')).toBeNull()
    })

    it('does not submit add form when key is empty', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ properties: [] })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      const addButtons = screen.getAllByText('Add')
      fireEvent.click(addButtons[0])
      // Only fill value, leave key empty
      fireEvent.change(screen.getByPlaceholderText(/^Value/), { target: { value: 'some value' } })
      const confirmButtons = screen.getAllByRole('button', { name: 'Add' })
      fireEvent.click(confirmButtons[confirmButtons.length - 1])
      expect(updateNode).not.toHaveBeenCalled()
    })
  })

  describe('Inventory timestamps', () => {
    it('renders Created, Last Scan and Last Modified rows when present', () => {
      setupStore({
        created_at: '2026-01-02T10:00:00Z',
        last_scan: '2026-06-01T08:30:00Z',
        updated_at: '2026-06-20T12:00:00Z',
        last_seen: '2026-06-25T09:15:00Z',
      })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('Created')).toBeInTheDocument()
      expect(screen.getByText('Last Scan')).toBeInTheDocument()
      expect(screen.getByText('Last Modified')).toBeInTheDocument()
      expect(screen.getByText('Last Seen')).toBeInTheDocument()
    })

    it('omits rows whose timestamps are absent', () => {
      setupStore({ created_at: '2026-01-02T10:00:00Z' })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('Created')).toBeInTheDocument()
      expect(screen.queryByText('Last Scan')).not.toBeInTheDocument()
      expect(screen.queryByText('Last Modified')).not.toBeInTheDocument()
    })

    it('parses naive (suffix-less) UTC timestamps without throwing', () => {
      setupStore({ created_at: '2026-01-02 10:00:00' })
      render(<DetailPanel onEdit={vi.fn()} />)
      // Renders a locale string for the date (year is locale-independent).
      expect(screen.getByText(/2026/)).toBeInTheDocument()
    })
  })

  describe('Panel actions', () => {
    it('calls setSelectedNode(null) when close button is clicked', () => {
      const setSelectedNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({})],
        selectedNodeId: 'n1',
        setSelectedNode,
        deleteNode: vi.fn(),
        updateNode: vi.fn(),
        snapshotHistory: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByLabelText('Close panel'))
      expect(setSelectedNode).toHaveBeenCalledWith(null)
    })

    it('calls onEdit with node id when Edit button is clicked', () => {
      setupStore({})
      const onEdit = vi.fn()
      render(<DetailPanel onEdit={onEdit} />)
      fireEvent.click(screen.getByRole('button', { name: /edit/i }))
      expect(onEdit).toHaveBeenCalledWith('n1')
    })

    it('calls snapshotHistory then deleteNode when delete confirmed', () => {
      const deleteNode = vi.fn()
      const snapshotHistory = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ label: 'My Server' })],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode,
        updateNode: vi.fn(),
        snapshotHistory,
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      vi.spyOn(window, 'confirm').mockReturnValue(true)
      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByLabelText('Delete node'))
      expect(snapshotHistory).toHaveBeenCalledOnce()
      expect(deleteNode).toHaveBeenCalledWith('n1')
    })

    it('does not call deleteNode or snapshotHistory when delete is cancelled', () => {
      const deleteNode = vi.fn()
      const snapshotHistory = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({})],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode,
        updateNode: vi.fn(),
        snapshotHistory,
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      vi.spyOn(window, 'confirm').mockReturnValue(false)
      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByLabelText('Delete node'))
      expect(snapshotHistory).not.toHaveBeenCalled()
      expect(deleteNode).not.toHaveBeenCalled()
    })
  })

  describe('Services — add/remove', () => {
    it('opens the Add Service modal when Add is clicked', () => {
      setupStore({})
      render(<DetailPanel onEdit={vi.fn()} />)
      // Two "Add" buttons: first = properties, second = services
      const addButtons = screen.getAllByText('Add')
      fireEvent.click(addButtons[addButtons.length - 1])
      expect(screen.getByText('Add Service')).toBeDefined()
      expect(screen.getByPlaceholderText('Service name')).toBeDefined()
    })

    it('renders no service form until the modal is opened', () => {
      setupStore({})
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.queryByPlaceholderText('Service name')).toBeNull()
    })

    it('persists the icon chosen in the modal', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({})],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      render(<DetailPanel onEdit={vi.fn()} />)
      const addHeaders = screen.getAllByText('Add')
      fireEvent.click(addHeaders[addHeaders.length - 1])
      fireEvent.change(screen.getByPlaceholderText('Service name'), { target: { value: 'plex' } })
      fireEvent.click(screen.getByLabelText('Icon picker trigger'))
      fireEvent.click(screen.getByRole('tab', { name: 'Brand' }))
      fireEvent.change(screen.getByLabelText('Brand icon search'), { target: { value: 'plex' } })
      fireEvent.click(screen.getByRole('button', { name: 'plex' }))
      fireEvent.click(screen.getAllByRole('button', { name: 'Add' }).at(-1) as HTMLButtonElement)

      expect(updateNode.mock.calls[0][1].services[0]).toMatchObject({ service_name: 'plex', icon: 'brand:plex' })
    })

    it('closes the modal after adding', () => {
      setupStore({})
      render(<DetailPanel onEdit={vi.fn()} />)
      const addHeaders = screen.getAllByText('Add')
      fireEvent.click(addHeaders[addHeaders.length - 1])
      fireEvent.change(screen.getByPlaceholderText('Service name'), { target: { value: 'nginx' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'Add' }).at(-1) as HTMLButtonElement)
      expect(screen.queryByPlaceholderText('Service name')).toBeNull()
    })

    it('calls updateNode with new service on Add confirm', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({})],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      render(<DetailPanel onEdit={vi.fn()} />)
      // Two "Add" header buttons: first = properties, second = services
      const addHeaders = screen.getAllByText('Add')
      fireEvent.click(addHeaders[addHeaders.length - 1])
      fireEvent.change(screen.getByPlaceholderText('Service name'), { target: { value: 'nginx' } })
      fireEvent.change(screen.getByPlaceholderText('Port'), { target: { value: '80' } })
      fireEvent.change(screen.getByPlaceholderText('Path (/admin)'), { target: { value: '/admin' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'Add' }).at(-1) as HTMLButtonElement)
      expect(updateNode).toHaveBeenCalledOnce()
      expect(updateNode.mock.calls[0][1].services[0]).toMatchObject({ service_name: 'nginx', port: 80, protocol: 'tcp', path: '/admin' })
    })

    it('allows adding a service without a port', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ ip: '192.168.1.10:8080' })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      render(<DetailPanel onEdit={vi.fn()} />)
      const addHeaders = screen.getAllByText('Add')
      fireEvent.click(addHeaders[addHeaders.length - 1])
      fireEvent.change(screen.getByPlaceholderText('Service name'), { target: { value: 'health' } })
      fireEvent.change(screen.getByPlaceholderText('Path (/admin)'), { target: { value: 'healthz' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'Add' }).at(-1) as HTMLButtonElement)

      expect(updateNode).toHaveBeenCalledOnce()
      expect(updateNode.mock.calls[0][1].services[0]).toMatchObject({ service_name: 'health', protocol: 'tcp', path: 'healthz' })
      expect(updateNode.mock.calls[0][1].services[0].port).toBeUndefined()
    })

    it('stores a host override on the added service and links it', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ ip: '192.168.1.10' })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      render(<DetailPanel onEdit={vi.fn()} />)
      const addHeaders = screen.getAllByText('Add')
      fireEvent.click(addHeaders[addHeaders.length - 1])
      fireEvent.change(screen.getByPlaceholderText('Service name'), { target: { value: 'blog' } })
      fireEvent.change(screen.getByPlaceholderText('Port'), { target: { value: '443' } })
      fireEvent.change(screen.getByPlaceholderText('Node host (app.example.com)'), { target: { value: 'blog.example.com' } })
      fireEvent.click(screen.getAllByRole('button', { name: 'Add' }).at(-1) as HTMLButtonElement)

      expect(updateNode.mock.calls[0][1].services[0]).toMatchObject({ service_name: 'blog', host: 'blog.example.com' })
    })

    it('links a service badge to its host override rather than the node IP', () => {
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ ip: '192.168.1.10', services: [{ port: 443, protocol: 'tcp', service_name: 'blog', host: 'blog.example.com' }] })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode: vi.fn(),
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByRole('link', { name: 'blog' }).getAttribute('href')).toBe('https://blog.example.com')
    })

    it('calls updateNode without the removed service when X is clicked', () => {
      const updateNode = vi.fn()
      const svc = { port: 80, protocol: 'tcp' as const, service_name: 'nginx' }
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ services: [svc] })],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByTitle('Remove service'))
      expect(updateNode).toHaveBeenCalledOnce()
      expect(updateNode.mock.calls[0][1].services).toHaveLength(0)
    })

    it('does not crash when data.services is undefined', () => {
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ services: undefined as unknown as [] })],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode: vi.fn(),
        snapshotHistory: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)
      expect(() => render(<DetailPanel onEdit={vi.fn()} />)).not.toThrow()
    })

    it('reorders services on drag and drop', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ services: [
          { port: 80, protocol: 'tcp', service_name: 'A' },
          { port: 81, protocol: 'tcp', service_name: 'B' },
          { port: 82, protocol: 'tcp', service_name: 'C' },
        ] })],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      const rows = screen.getAllByTitle('Drag to reorder').map(
        (g) => g.closest('[draggable="true"]') as HTMLElement,
      )
      // Drag last (C) onto first (A) position
      fireEvent.dragStart(rows[2])
      fireEvent.dragEnter(rows[0])
      fireEvent.drop(rows[0])

      expect(updateNode).toHaveBeenCalledOnce()
      const [, payload] = updateNode.mock.calls[0]
      expect(payload.services.map((s: { service_name: string }) => s.service_name)).toEqual(['C', 'A', 'B'])
    })

    it('hides a service on this node without touching the service itself', () => {
      // Visibility is the node's answer, not the device's: the rest of the
      // service record goes back unchanged so other canvases keep drawing it.
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockImplementation(
        ((sel?: (s: Record<string, unknown>) => unknown) => {
          const state = {
            nodes: [makeNode({ services: [{ port: 3001, protocol: 'tcp' as const, service_name: 'Uptime Kuma' }] })],
            selectedNodeId: 'n1',
            selectedNodeIds: [],
            setSelectedNode: vi.fn(),
            deleteNode: vi.fn(),
            updateNode,
            snapshotHistory: vi.fn(),
            createGroup: vi.fn(),
            ungroup: vi.fn(),
            setNodeSize: vi.fn(),
            serviceStatuses: {},
          }
          return sel ? sel(state) : state
        }) as unknown as typeof canvasStore.useCanvasStore,
      )
      render(<DetailPanel onEdit={vi.fn()} />)

      fireEvent.click(screen.getByTitle('Hide on node'))
      expect(updateNode.mock.calls[0][1].services).toEqual([
        { port: 3001, protocol: 'tcp', service_name: 'Uptime Kuma', visible: false },
      ])
    })

    it('shows a hidden service again', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockImplementation(
        ((sel?: (s: Record<string, unknown>) => unknown) => {
          const state = {
            nodes: [makeNode({
              services: [{ port: 3001, protocol: 'tcp' as const, service_name: 'Uptime Kuma', visible: false }],
            })],
            selectedNodeId: 'n1',
            selectedNodeIds: [],
            setSelectedNode: vi.fn(),
            deleteNode: vi.fn(),
            updateNode,
            snapshotHistory: vi.fn(),
            createGroup: vi.fn(),
            ungroup: vi.fn(),
            setNodeSize: vi.fn(),
            serviceStatuses: {},
          }
          return sel ? sel(state) : state
        }) as unknown as typeof canvasStore.useCanvasStore,
      )
      render(<DetailPanel onEdit={vi.fn()} />)

      fireEvent.click(screen.getByTitle('Show on node'))
      expect(updateNode.mock.calls[0][1].services[0].visible).toBe(true)
    })

    it('is not draggable with a single service', () => {
      setupStore({ services: [{ port: 80, protocol: 'tcp', service_name: 'A' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.queryByTitle('Drag to reorder')).toBeNull()
    })
  })

  describe('Services — edit', () => {
    const svc = { port: 80, protocol: 'tcp' as const, service_name: 'nginx' }

    it('opens the Edit Service modal pre-filled when pencil is clicked', () => {
      setupStore({ services: [{ ...svc, path: '/admin' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      // Hover to reveal edit button (fireEvent.mouseOver isn't needed — opacity is CSS only)
      const editBtn = screen.getByTitle('Edit service')
      fireEvent.click(editBtn)
      expect(screen.getByText('Edit Service')).toBeDefined()
      const nameInput = screen.getByPlaceholderText('Service name') as HTMLInputElement
      expect(nameInput.value).toBe('nginx')
      const portInput = screen.getByPlaceholderText('Port') as HTMLInputElement
      expect(portInput.value).toBe('80')
      const pathInput = screen.getByPlaceholderText('Path (/admin)') as HTMLInputElement
      expect(pathInput.value).toBe('/admin')
    })

    it('calls updateNode with updated values on Save', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ services: [svc] })],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByTitle('Edit service'))

      const nameInput = screen.getByPlaceholderText('Service name')
      fireEvent.change(nameInput, { target: { value: 'apache' } })
      fireEvent.change(screen.getByPlaceholderText('Path (/admin)'), { target: { value: '/admin' } })
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))

      expect(updateNode).toHaveBeenCalledOnce()
      expect(updateNode.mock.calls[0][1].services[0].service_name).toBe('apache')
      expect(updateNode.mock.calls[0][1].services[0].port).toBe(80)
      expect(updateNode.mock.calls[0][1].services[0].path).toBe('/admin')
    })

    it('keeps fields the modal does not own, like category', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ services: [{ ...svc, category: 'web' }] })],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByTitle('Edit service'))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))

      expect(updateNode.mock.calls[0][1].services[0].category).toBe('web')
    })

    it('saves a brand icon picked while editing', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ services: [svc] })],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByTitle('Edit service'))
      fireEvent.click(screen.getByLabelText('Icon picker trigger'))
      fireEvent.click(screen.getByRole('tab', { name: 'Brand' }))
      fireEvent.change(screen.getByLabelText('Brand icon search'), { target: { value: 'nginx' } })
      fireEvent.click(screen.getByRole('button', { name: 'nginx' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save' }))

      expect(updateNode.mock.calls[0][1].services[0].icon).toBe('brand:nginx')
    })

    it('cancels edit without updating', () => {
      const updateNode = vi.fn()
      vi.mocked(canvasStore.useCanvasStore).mockReturnValue({
        nodes: [makeNode({ services: [svc] })],
        selectedNodeId: 'n1',
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode,
        snapshotHistory: vi.fn(),
      } as unknown as ReturnType<typeof canvasStore.useCanvasStore>)

      render(<DetailPanel onEdit={vi.fn()} />)
      fireEvent.click(screen.getByTitle('Edit service'))
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

      expect(updateNode).not.toHaveBeenCalled()
      expect(screen.getByText('nginx')).toBeDefined()
    })
  })

  describe('IP Address — clickable link', () => {
    it('renders a link for a single IP', () => {
      setupStore({ ip: '192.168.1.10' })
      render(<DetailPanel onEdit={vi.fn()} />)
      const link = screen.getByRole('link', { name: /192\.168\.1\.10/ })
      expect(link).toBeDefined()
      expect(link.getAttribute('href')).toBe('http://192.168.1.10')
      expect(link.getAttribute('target')).toBe('_blank')
    })

    it('renders no IP link when ip is absent', () => {
      setupStore({ ip: undefined })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.queryByText('IP Address')).toBeNull()
    })

    it('uses primary IP as href for comma-separated IPs', () => {
      setupStore({ ip: '192.168.1.10, 192.168.1.11' })
      render(<DetailPanel onEdit={vi.fn()} />)
      const link = screen.getByRole('link', { name: /192\.168\.1\.10/ })
      expect(link.getAttribute('href')).toBe('http://192.168.1.10')
    })

    it('displays full comma-separated IP string as link text', () => {
      setupStore({ ip: '192.168.1.10, 192.168.1.11' })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByRole('link', { name: /192\.168\.1\.10/ })).toBeDefined()
      expect(screen.getByRole('link', { name: /192\.168\.1\.11/ })).toBeDefined()
      expect(screen.queryByText(',')).toBeNull()
    })

    it('renders separate links for semicolon-separated IPs', () => {
      setupStore({ ip: '192.168.1.10; 192.168.1.11' })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByRole('link', { name: /192\.168\.1\.10/ }).getAttribute('href')).toBe('http://192.168.1.10')
      expect(screen.getByRole('link', { name: /192\.168\.1\.11/ }).getAttribute('href')).toBe('http://192.168.1.11')
    })

    it('renders separate links for newline-separated IPs', () => {
      setupStore({ ip: '192.168.1.10\n192.168.1.11' })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByRole('link', { name: /192\.168\.1\.10/ }).getAttribute('href')).toBe('http://192.168.1.10')
      expect(screen.getByRole('link', { name: /192\.168\.1\.11/ }).getAttribute('href')).toBe('http://192.168.1.11')
    })
  })

  describe('ServiceBadge rendering', () => {
    it('renders service name and port/protocol label', () => {
      setupStore({ services: [{ port: 8080, protocol: 'tcp', service_name: 'nginx', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('nginx')).toBeDefined()
      expect(screen.getByText('8080/tcp')).toBeDefined()
    })

    it('renders a brand icon image when the service carries one', () => {
      setupStore({ services: [{ port: 32400, protocol: 'tcp', service_name: 'plex', icon: 'brand:plex' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      const img = screen.getByAltText('plex') as HTMLImageElement
      expect(img.src).toContain('dashboard-icons/svg/plex.svg')
    })

    it.each([
      ['no icon', undefined],
      ['an unresolvable legacy icon key', 'bar-chart-2'],
    ])('renders no icon image for a service with %s', (_, icon) => {
      setupStore({ services: [{ port: 80, protocol: 'tcp', service_name: 'nginx', icon }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.queryByRole('img')).not.toBeInTheDocument()
    })

    it('renders the path label only when a path is set', () => {
      setupStore({ services: [{ port: 80, protocol: 'tcp', service_name: 'web', path: '/admin' }] })
      const { unmount } = render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('/admin')).toBeInTheDocument()
      unmount()
      setupStore({ services: [{ port: 80, protocol: 'tcp', service_name: 'web', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.queryByText('/')).not.toBeInTheDocument()
    })

    it('renders port/protocol omitted when port is absent', () => {
      setupStore({ services: [{ protocol: 'tcp', service_name: 'health', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('health')).toBeDefined()
      expect(screen.queryByText(/\/tcp/)).toBeNull()
    })

    it('renders service name as link when ip and port are set', () => {
      setupStore({ ip: '192.168.1.10', services: [{ port: 8080, protocol: 'tcp', service_name: 'nginx', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      const link = screen.getByRole('link', { name: 'nginx' })
      expect(link.getAttribute('href')).toContain('192.168.1.10')
      expect(link.getAttribute('target')).toBe('_blank')
    })

    it('renders service name as plain text when no url can be built', () => {
      setupStore({ ip: undefined, services: [{ protocol: 'tcp', service_name: 'health', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('health').tagName).not.toBe('A')
    })

    it('colors a categoryless but reachable web service blue, not grey', () => {
      setupStore({ ip: '192.168.1.10', services: [{ port: 8080, protocol: 'tcp', service_name: 'nginx', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      const link = screen.getByRole('link', { name: 'nginx' })
      expect(link.style.color).toBe('rgb(0, 212, 255)') // #00d4ff (web)
    })

    it('keeps a categoryless unreachable service grey', () => {
      setupStore({ ip: undefined, services: [{ protocol: 'tcp', service_name: 'health', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('health').style.color).toBe('rgb(139, 148, 158)') // #8b949e
    })

    it('respects an explicit category over the url fallback', () => {
      setupStore({ ip: '192.168.1.10', services: [{ port: 5432, protocol: 'tcp', service_name: 'pg', category: 'database', path: '' }] })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('pg').style.color).toBe('rgb(168, 85, 247)') // #a855f7 (database)
    })

    it('paints a service red when its live status is offline', () => {
      setupStore(
        { ip: '192.168.1.10', services: [{ port: 8080, protocol: 'tcp', service_name: 'nginx', path: '' }] },
        { 'n1:8080/tcp@': 'offline' },
      )
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByRole('link', { name: 'nginx' }).style.color).toBe('rgb(248, 81, 73)') // #f85149
    })

    it('keeps the category colour when the live status is online', () => {
      setupStore(
        { ip: '192.168.1.10', services: [{ port: 8080, protocol: 'tcp', service_name: 'nginx', path: '' }] },
        { 'n1:8080/tcp@': 'online' },
      )
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByRole('link', { name: 'nginx' }).style.color).toBe('rgb(0, 212, 255)') // #00d4ff (web)
    })

    it('paints only the offline vhost red when two services share a port', () => {
      setupStore(
        {
          ip: '192.168.1.10',
          services: [
            { port: 443, protocol: 'tcp', service_name: 'blog', host: 'blog.example.com', path: '' },
            { port: 443, protocol: 'tcp', service_name: 'shop', host: 'shop.example.com', path: '' },
          ],
        },
        { 'n1:443/tcp@shop.example.com': 'offline' },
      )
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByRole('link', { name: 'blog' }).style.color).toBe('rgb(0, 212, 255)') // #00d4ff (web)
      expect(screen.getByRole('link', { name: 'shop' }).style.color).toBe('rgb(248, 81, 73)') // #f85149
    })
  })

  describe('Last Seen formatting', () => {
    it('renders a valid date when last_seen has +00:00 offset (no Z)', () => {
      setupStore({ last_seen: '2026-05-10T17:54:38.221403+00:00' })
      render(<DetailPanel onEdit={vi.fn()} />)
      const row = screen.getByText('Last Seen').parentElement
      expect(row?.textContent).not.toMatch(/Invalid Date/)
    })

    it('renders a valid date when last_seen ends with Z', () => {
      setupStore({ last_seen: '2026-05-10T17:54:38.221403Z' })
      render(<DetailPanel onEdit={vi.fn()} />)
      const row = screen.getByText('Last Seen').parentElement
      expect(row?.textContent).not.toMatch(/Invalid Date/)
    })

    it('treats naive ISO strings as UTC', () => {
      setupStore({ last_seen: '2026-05-10T17:54:38' })
      render(<DetailPanel onEdit={vi.fn()} />)
      const row = screen.getByText('Last Seen').parentElement
      expect(row?.textContent).not.toMatch(/Invalid Date/)
    })
  })

  describe('Position section', () => {
    function setupPositioned(nodes: Partial<Node<NodeData>>[], setNodePosition = vi.fn(), snapshotHistory = vi.fn()) {
      const state = {
        nodes: nodes.map((n, i) => ({ ...makeNode({}), id: `n${i + 1}`, ...n })),
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode: vi.fn(),
        snapshotHistory,
        createGroup: vi.fn(),
        ungroup: vi.fn(),
        setNodeSize: vi.fn(),
        setNodePosition,
        serviceStatuses: {},
      }
      vi.mocked(canvasStore.useCanvasStore).mockImplementation(
        ((sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state)) as unknown as typeof canvasStore.useCanvasStore,
      )
      return { setNodePosition, snapshotHistory }
    }

    it('shows the current position, rounded', () => {
      setupPositioned([{ position: { x: 120.6, y: -40.2 } }])
      render(<DetailPanel onEdit={vi.fn()} />)
      expect((screen.getByLabelText('Position X') as HTMLInputElement).value).toBe('121')
      expect((screen.getByLabelText('Position Y') as HTMLInputElement).value).toBe('-40')
    })

    it('commits a manual X on blur, with an undo snapshot', () => {
      const { setNodePosition, snapshotHistory } = setupPositioned([{ position: { x: 0, y: 0 } }])
      render(<DetailPanel onEdit={vi.fn()} />)
      const x = screen.getByLabelText('Position X')
      fireEvent.change(x, { target: { value: '320' } })
      fireEvent.blur(x)
      expect(snapshotHistory).toHaveBeenCalled()
      expect(setNodePosition).toHaveBeenCalledWith('n1', { x: 320 })
    })

    it('accepts zero and negative Y', () => {
      const { setNodePosition } = setupPositioned([{ position: { x: 5, y: 5 } }])
      render(<DetailPanel onEdit={vi.fn()} />)
      const y = screen.getByLabelText('Position Y')
      fireEvent.change(y, { target: { value: '-64' } })
      fireEvent.keyDown(y, { key: 'Enter' })
      fireEvent.blur(y)
      expect(setNodePosition).toHaveBeenCalledWith('n1', { y: -64 })
      fireEvent.change(y, { target: { value: '0' } })
      fireEvent.blur(y)
      expect(setNodePosition).toHaveBeenLastCalledWith('n1', { y: 0 })
    })

    it('reverts invalid input without committing', () => {
      const { setNodePosition } = setupPositioned([{ position: { x: 80, y: 0 } }])
      render(<DetailPanel onEdit={vi.fn()} />)
      const x = screen.getByLabelText('Position X') as HTMLInputElement
      fireEvent.change(x, { target: { value: '' } })
      fireEvent.blur(x)
      expect(setNodePosition).not.toHaveBeenCalled()
      expect(x.value).toBe('80')
    })

    it('resyncs the field when the node is dragged', () => {
      setupPositioned([{ position: { x: 10, y: 10 } }])
      const { rerender } = render(<DetailPanel onEdit={vi.fn()} />)
      setupPositioned([{ position: { x: 96, y: 10 } }])
      rerender(<DetailPanel onEdit={vi.fn()} />)
      expect((screen.getByLabelText('Position X') as HTMLInputElement).value).toBe('96')
    })

    it('labels a nested node position as relative to its parent', () => {
      setupPositioned([
        { parentId: 'n2', position: { x: 16, y: 40 } },
        { data: makeNode({ label: 'pve-01', type: 'proxmox' }).data },
      ])
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.getByText('relative to pve-01')).toBeInTheDocument()
    })

    it('shows no relative hint for a top-level node', () => {
      setupPositioned([{ position: { x: 0, y: 0 } }])
      render(<DetailPanel onEdit={vi.fn()} />)
      expect(screen.queryByText(/relative to/)).not.toBeInTheDocument()
    })
  })

  describe('Size section', () => {
    function setupSized(node: Partial<Node<NodeData>>, setNodeSize = vi.fn()) {
      const state = {
        nodes: [{ ...makeNode({}), ...node }],
        selectedNodeId: 'n1',
        selectedNodeIds: [],
        setSelectedNode: vi.fn(),
        deleteNode: vi.fn(),
        updateNode: vi.fn(),
        snapshotHistory: vi.fn(),
        createGroup: vi.fn(),
        ungroup: vi.fn(),
        setNodeSize,
        serviceStatuses: {},
      }
      vi.mocked(canvasStore.useCanvasStore).mockImplementation(
        ((sel?: (s: typeof state) => unknown) => (sel ? sel(state) : state)) as unknown as typeof canvasStore.useCanvasStore,
      )
      return setNodeSize
    }

    it('shows the current width/height, preferring explicit over measured', () => {
      setupSized({ width: 220, height: 130, measured: { width: 999, height: 999 } })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect((screen.getByLabelText('Width') as HTMLInputElement).value).toBe('220')
      expect((screen.getByLabelText('Height') as HTMLInputElement).value).toBe('130')
    })

    it('falls back to the measured size before a resize', () => {
      setupSized({ measured: { width: 187, height: 73 } })
      render(<DetailPanel onEdit={vi.fn()} />)
      expect((screen.getByLabelText('Width') as HTMLInputElement).value).toBe('187')
      expect((screen.getByLabelText('Height') as HTMLInputElement).value).toBe('73')
    })

    it('commits a manual width on blur', () => {
      const setNodeSize = setupSized({ width: 200, height: 100 })
      render(<DetailPanel onEdit={vi.fn()} />)
      const w = screen.getByLabelText('Width')
      fireEvent.change(w, { target: { value: '260' } })
      fireEvent.blur(w)
      expect(setNodeSize).toHaveBeenCalledWith('n1', { width: 260 })
    })

    it('reverts invalid input without committing', () => {
      const setNodeSize = setupSized({ width: 200, height: 100 })
      render(<DetailPanel onEdit={vi.fn()} />)
      const w = screen.getByLabelText('Width') as HTMLInputElement
      fireEvent.change(w, { target: { value: 'abc' } })
      fireEvent.blur(w)
      expect(setNodeSize).not.toHaveBeenCalled()
      expect(w.value).toBe('200')
    })

    it('resyncs the field when the node is resized by corner drag', () => {
      setupSized({ width: 200, height: 100 })
      const { rerender } = render(<DetailPanel onEdit={vi.fn()} />)
      expect((screen.getByLabelText('Width') as HTMLInputElement).value).toBe('200')
      // Simulate a corner-drag resize updating the store dimension.
      setupSized({ width: 340, height: 100 })
      rerender(<DetailPanel onEdit={vi.fn()} />)
      expect((screen.getByLabelText('Width') as HTMLInputElement).value).toBe('340')
    })
  })
})
