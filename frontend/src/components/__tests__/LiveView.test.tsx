import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import type { Node, NodeMouseHandler } from '@xyflow/react'
import type { NodeData } from '@/types'
import { useCanvasStore } from '@/stores/canvasStore'
import { useThemeStore } from '@/stores/themeStore'
import * as standaloneStorage from '@/utils/standaloneStorage'

// ── Mock heavy dependencies ────────────────────────────────────────────────

// Capture props passed to ReactFlow so we can assert zoom bounds etc.
let rfProps: Record<string, unknown> = {}

vi.mock('@xyflow/react', () => ({
  ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ReactFlow: (props: Record<string, unknown>) => {
    rfProps = props
    return <div data-testid="react-flow" />
  },
  Background: () => null,
  Controls: () => null,
  BackgroundVariant: { Dots: 'dots' },
  ConnectionMode: { Loose: 'loose' },
  Position: { Top: 'top', Right: 'right', Bottom: 'bottom', Left: 'left' },
  useReactFlow: () => ({ fitView: vi.fn() }),
}))
vi.mock('@xyflow/react/dist/style.css', () => ({}))

vi.mock('@/api/client', () => ({
  liveviewApi: { load: vi.fn() },
}))

import { liveviewApi } from '@/api/client'
import LiveView from '../LiveView'

// ── Helpers ────────────────────────────────────────────────────────────────

function setSearch(params: string) {
  Object.defineProperty(window, 'location', {
    writable: true,
    value: { ...window.location, search: params, pathname: '/view' },
  })
}

const canvasPayload = {
  data: {
    nodes: [{
      id: 'n1', type: 'server', label: 'CI Node', status: 'online',
      services: [], pos_x: 0, pos_y: 0,
      created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
    }],
    edges: [],
    viewport: { x: 0, y: 0, zoom: 1 },
  },
}

// ── Tests ──────────────────────────────────────────────────────────────────

describe('LiveView (non-standalone)', () => {
  beforeEach(() => {
    rfProps = {}
    vi.mocked(liveviewApi.load).mockReset()
    useCanvasStore.setState({ nodes: [], edges: [] })
  })

  afterEach(() => { setSearch('') })

  // ── No key ────────────────────────────────────────────────────────────────

  it('shows no-key error when ?key= is missing', async () => {
    setSearch('')
    render(<LiveView />)
    await waitFor(() => {
      expect(screen.getByText('Access Denied')).toBeDefined()
      expect(screen.getByText(/Missing key/)).toBeDefined()
    })
    expect(liveviewApi.load).not.toHaveBeenCalled()
  })

  // ── Disabled ──────────────────────────────────────────────────────────────

  it('shows disabled error when backend returns "Live view is disabled"', async () => {
    setSearch('?key=anything')
    vi.mocked(liveviewApi.load).mockRejectedValue({
      response: { data: { detail: 'Live view is disabled' } },
    })
    render(<LiveView />)
    await waitFor(() => {
      expect(screen.getByText(/disabled on this instance/)).toBeDefined()
    })
  })

  // ── Invalid key ───────────────────────────────────────────────────────────

  it('shows invalid-key error when backend returns "Invalid live view key"', async () => {
    setSearch('?key=wrong')
    vi.mocked(liveviewApi.load).mockRejectedValue({
      response: { data: { detail: 'Invalid live view key' } },
    })
    render(<LiveView />)
    await waitFor(() => {
      expect(screen.getByText(/Invalid or expired/)).toBeDefined()
    })
  })

  it('shows network-error for non-response errors (offline, CORS, 500)', async () => {
    setSearch('?key=anything')
    vi.mocked(liveviewApi.load).mockRejectedValue(new Error('network'))
    render(<LiveView />)
    await waitFor(() => {
      expect(screen.getByText(/Could not reach the server/)).toBeDefined()
    })
  })

  // ── Valid key → canvas rendered ───────────────────────────────────────────

  it('renders the canvas on valid key', async () => {
    setSearch('?key=correct-key')
    vi.mocked(liveviewApi.load).mockResolvedValue(canvasPayload as never)
    render(<LiveView />)
    await waitFor(() => {
      expect(screen.getByTestId('react-flow')).toBeDefined()
    })
    expect(liveviewApi.load).toHaveBeenCalledWith('correct-key', undefined)
  })

  it.each([
    ['2001:db8::2', 'http://[2001:db8::2]'],
    ['[2001:db8::2]', 'http://[2001:db8::2]'],
    ['192.0.2.8', 'http://192.0.2.8'],
    ['192.0.2.8:8080', 'http://192.0.2.8:8080'],
    [undefined, undefined],
  ])('opens the device URL for IP %s', async (ip, expectedUrl) => {
    setSearch('?key=correct-key')
    vi.mocked(liveviewApi.load).mockResolvedValue({
      data: { ...canvasPayload.data, nodes: [{ ...canvasPayload.data.nodes[0], ip }] },
    } as never)
    render(<LiveView />)
    await waitFor(() => expect(screen.getByTestId('react-flow')).toBeDefined())

    const [node] = rfProps.nodes as Node<NodeData>[]
    const onNodeClick = rfProps.onNodeClick as NodeMouseHandler<Node<NodeData>>
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    try {
      onNodeClick({} as React.MouseEvent, node)
      if (expectedUrl) {
        expect(open).toHaveBeenCalledExactlyOnceWith(expectedUrl, '_blank', 'noopener,noreferrer')
      } else {
        expect(open).not.toHaveBeenCalled()
      }
    } finally {
      open.mockRestore()
    }
  })

  it('forwards ?design=<id> to the API so a specific canvas is loaded', async () => {
    setSearch('?key=correct-key&design=elec-123')
    vi.mocked(liveviewApi.load).mockResolvedValue(canvasPayload as never)
    render(<LiveView />)
    await waitFor(() => expect(screen.getByTestId('react-flow')).toBeDefined())
    expect(liveviewApi.load).toHaveBeenCalledWith('correct-key', 'elec-123')
  })

  it('allows zooming out to 0.25 so large infra fits (matches the editor)', async () => {
    setSearch('?key=correct-key')
    vi.mocked(liveviewApi.load).mockResolvedValue(canvasPayload as never)
    render(<LiveView />)
    await waitFor(() => expect(screen.getByTestId('react-flow')).toBeDefined())
    // Without an explicit minZoom, React Flow defaults to 0.5 and big canvases
    // can't zoom out far enough to fit.
    expect(rfProps.minZoom).toBe(0.25)
    expect(rfProps.maxZoom).toBe(2.5)
  })

  it('loads nodes into the canvas store on success', async () => {
    setSearch('?key=secret')
    vi.mocked(liveviewApi.load).mockResolvedValue(canvasPayload as never)
    render(<LiveView />)
    await waitFor(() => {
      expect(screen.getByTestId('react-flow')).toBeDefined()
    })
    const { nodes } = useCanvasStore.getState()
    expect(nodes.find((n) => n.id === 'n1')).toBeDefined()
  })

  // ── Nested children (docker_container inside docker_host) ────────────────

  it('nests docker_container under docker_host parent (container_mode=true)', async () => {
    setSearch('?key=valid')
    const nestedPayload = {
      data: {
        nodes: [
          {
            id: 'host', type: 'docker', label: 'Docker Host', status: 'online',
            services: [], pos_x: 0, pos_y: 0, container_mode: true,
            created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
          },
          {
            id: 'ctr', type: 'docker_container', label: 'nginx', status: 'online',
            services: [], pos_x: 20, pos_y: 30, parent_id: 'host',
            created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    }
    vi.mocked(liveviewApi.load).mockResolvedValue(nestedPayload as never)
    render(<LiveView />)
    await waitFor(() => expect(screen.getByTestId('react-flow')).toBeDefined())
    const ctr = useCanvasStore.getState().nodes.find((n) => n.id === 'ctr')
    expect(ctr?.parentId).toBe('host')
    expect(ctr?.extent).toBe('parent')
  })

  // ── Zone children (#524) ─────────────────────────────────────────────────

  it('keeps a node parented to its zone, unclamped, like the editor does', async () => {
    setSearch('?key=valid')
    const zonePayload = {
      data: {
        nodes: [
          {
            id: 'zone', type: 'groupRect', label: 'Heimkino', status: 'unknown',
            services: [], pos_x: 600, pos_y: 400, width: 200, height: 300,
            created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
          },
          {
            id: 'avr', type: 'server', label: 'Denon AVR', status: 'online',
            services: [], pos_x: 10, pos_y: 30, parent_id: 'zone',
            created_at: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z',
          },
        ],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      },
    }
    vi.mocked(liveviewApi.load).mockResolvedValue(zonePayload as never)
    render(<LiveView />)
    await waitFor(() => expect(screen.getByTestId('react-flow')).toBeDefined())
    const avr = useCanvasStore.getState().nodes.find((n) => n.id === 'avr')
    // Without parentId the zone-relative position renders as absolute.
    expect(avr?.parentId).toBe('zone')
    expect(avr?.extent).toBeUndefined()
    expect(avr?.position).toEqual({ x: 10, y: 30 })
  })

  // ── Theme + custom_style applied from payload ────────────────────────────

  it('applies viewport.theme_id and custom_style from the payload', async () => {
    setSearch('?key=valid')
    const styledPayload = {
      data: {
        nodes: [],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1, theme_id: 'matrix' },
        custom_style: { fontFamily: 'Inter', nodeRadius: 12 },
      },
    }
    vi.mocked(liveviewApi.load).mockResolvedValue(styledPayload as never)
    render(<LiveView />)
    await waitFor(() => expect(screen.getByTestId('react-flow')).toBeDefined())
    expect(useThemeStore.getState().activeTheme).toBe('matrix')
    expect(useThemeStore.getState().customStyle).toEqual({ fontFamily: 'Inter', nodeRadius: 12 })
  })

  // ── No editing props passed ───────────────────────────────────────────────

  it('does not show any Access Denied when key is valid', async () => {
    setSearch('?key=valid')
    vi.mocked(liveviewApi.load).mockResolvedValue(canvasPayload as never)
    render(<LiveView />)
    await waitFor(() => expect(screen.getByTestId('react-flow')).toBeDefined())
    expect(screen.queryByText('Access Denied')).toBeNull()
  })
})

// ── Standalone mode ────────────────────────────────────────────────────────

// Captures props from the re-imported (resetModules) ReactFlow so standalone
// tests can assert which nodes were rendered without reaching into the fresh
// canvas-store module instance.
let standaloneRfProps: Record<string, unknown> = {}
const XYFLOW_MOCK = {
  ReactFlowProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ReactFlow: (props: Record<string, unknown>) => { standaloneRfProps = props; return <div data-testid="react-flow" /> },
  Background: () => null,
  Controls: () => null,
  BackgroundVariant: { Dots: 'dots' },
  ConnectionMode: { Loose: 'loose' },
  Position: { Top: 'top', Right: 'right', Bottom: 'bottom', Left: 'left' },
  useReactFlow: () => ({ fitView: vi.fn() }),
}

describe('LiveView (standalone — localStorage)', () => {
  beforeEach(() => {
    localStorage.clear()
    useCanvasStore.setState({ nodes: [], edges: [] })
  })

  afterEach(() => {
    setSearch('')
    vi.unstubAllEnvs()
  })

  it('loads the active design canvas from localStorage without calling the API', async () => {
    const design = standaloneStorage.createDesign('Main')
    standaloneStorage.saveCanvas(design.id, {
      nodes: [{
        id: 'ls-node', type: 'router',
        position: { x: 10, y: 20 },
        data: { label: 'Router', type: 'router', status: 'unknown', services: [] },
      }],
      edges: [],
    })

    vi.stubEnv('VITE_STANDALONE', 'true')
    vi.resetModules()
    const mockLoad = vi.fn()
    vi.doMock('@xyflow/react', () => XYFLOW_MOCK)
    vi.doMock('@xyflow/react/dist/style.css', () => ({}))
    vi.doMock('@/api/client', () => ({ liveviewApi: { load: mockLoad } }))
    const { default: LiveViewStandalone } = await import('../LiveView')

    setSearch(`?design=${design.id}`)
    render(<LiveViewStandalone />)

    await waitFor(() => {
      expect(screen.getByTestId('react-flow')).toBeDefined()
    })
    expect((standaloneRfProps.nodes as { id: string }[]).map((n) => n.id)).toContain('ls-node')
    expect(mockLoad).not.toHaveBeenCalled()
  })

  it('falls back to the first design when no ?design= param is given', async () => {
    const design = standaloneStorage.createDesign('Only')
    standaloneStorage.saveCanvas(design.id, {
      nodes: [{
        id: 'fb-node', type: 'server',
        position: { x: 0, y: 0 },
        data: { label: 'Srv', type: 'server', status: 'unknown', services: [] },
      }],
      edges: [],
    })

    vi.stubEnv('VITE_STANDALONE', 'true')
    vi.resetModules()
    const mockLoad = vi.fn()
    vi.doMock('@xyflow/react', () => XYFLOW_MOCK)
    vi.doMock('@xyflow/react/dist/style.css', () => ({}))
    vi.doMock('@/api/client', () => ({ liveviewApi: { load: mockLoad } }))
    const { default: LiveViewStandalone } = await import('../LiveView')

    setSearch('')
    render(<LiveViewStandalone />)

    await waitFor(() => {
      expect(screen.getByTestId('react-flow')).toBeDefined()
    })
    expect((standaloneRfProps.nodes as { id: string }[]).map((n) => n.id)).toContain('fb-node')
    expect(mockLoad).not.toHaveBeenCalled()
  })

  it('shows canvas (empty) when localStorage has no saved data', async () => {
    vi.stubEnv('VITE_STANDALONE', 'true')
    vi.resetModules()
    const mockLoad = vi.fn()
    vi.doMock('@xyflow/react', () => XYFLOW_MOCK)
    vi.doMock('@xyflow/react/dist/style.css', () => ({}))
    vi.doMock('@/api/client', () => ({ liveviewApi: { load: mockLoad } }))
    const { default: LiveViewStandalone } = await import('../LiveView')

    setSearch('')
    render(<LiveViewStandalone />)

    await waitFor(() => {
      expect(screen.getByTestId('react-flow')).toBeDefined()
    })
    expect(mockLoad).not.toHaveBeenCalled()
  })
})
