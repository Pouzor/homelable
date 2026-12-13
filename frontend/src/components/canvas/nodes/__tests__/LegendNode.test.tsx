import { describe, it, expect, beforeEach } from 'vitest'
import { act, render, fireEvent, screen, within } from '@testing-library/react'
import { ReactFlowProvider, type NodeProps, type Node } from '@xyflow/react'
import { LegendNode } from '../LegendNode'
import { useCanvasStore } from '@/stores/canvasStore'
import { useThemeStore } from '@/stores/themeStore'
import { makeEdge, makeNode } from '@/test/factories'
import type { LegendConfig, NodeData } from '@/types'

function legendData(legend: LegendConfig | null = {}): NodeData {
  return { label: 'Legend', type: 'legend', status: 'unknown', services: [], legend }
}

function renderLegend(legend: LegendConfig | null = {}, selected = false) {
  const props = {
    id: 'lg',
    data: legendData(legend),
    selected,
    type: 'legend',
    zIndex: 0,
    isConnectable: false,
    dragging: false,
    deletable: true,
    draggable: true,
    selectable: true,
    positionAbsoluteX: 0,
    positionAbsoluteY: 0,
    width: 240,
    height: 220,
  } as unknown as NodeProps<Node<NodeData>>
  return render(
    <ReactFlowProvider>
      <LegendNode {...props} />
    </ReactFlowProvider>,
  )
}

const dataTransfer = () => ({ setData: () => {}, getData: () => '', effectAllowed: '', dropEffect: '' })

const rowKeys = (column: number) =>
  Array.from(screen.getByTestId(`legend-column-${column}`).querySelectorAll('[data-testid^="legend-row-"]'))
    .map((el) => el.getAttribute('data-testid')!.replace('legend-row-', ''))

describe('LegendNode', () => {
  beforeEach(() => {
    useThemeStore.setState({ activeTheme: 'default' })
    useCanvasStore.setState({
      editingLegendId: null,
      past: [],
      nodes: [
        makeNode({ id: 'lg', type: 'legend', data: legendData() }),
        makeNode('r', { type: 'router' }),
        makeNode('s', { type: 'server' }),
        makeNode('z', { type: 'groupRect' }),
      ],
      edges: [makeEdge('e1', 'r', 's'), makeEdge('e2', 'r', 's', { data: { type: 'wifi' } })],
    })
  })

  it('lists the node and link types on the canvas under its title', () => {
    renderLegend({ title: 'Key' })
    expect(screen.getByText('Key')).toBeDefined()
    expect(rowKeys(0)).toEqual(['node:router', 'node:server', 'edge:ethernet', 'edge:wifi'])
    expect(screen.queryByText('Group Rectangle')).toBeNull()
  })

  it('prints relabelled rows and hand-added types, and skips removed ones', () => {
    renderLegend({
      entries: [
        { kind: 'node', type: 'server', label: 'Hypervisors' },
        { kind: 'edge', type: 'wifi', hidden: true },
        { kind: 'edge', type: 'fibre', pinned: true },
      ],
    })
    expect(screen.getByText('Hypervisors')).toBeDefined()
    expect(screen.getByText('Fibre')).toBeDefined()
    expect(screen.queryByText('Wi-Fi')).toBeNull()
  })

  it('lays rows out in the configured number of columns', () => {
    renderLegend({ columns: 2 })
    expect(rowKeys(0)).toEqual(['node:router', 'node:server'])
    expect(rowKeys(1)).toEqual(['edge:ethernet', 'edge:wifi'])
  })

  it('updates when a new type lands on the canvas', () => {
    renderLegend()
    expect(screen.queryByText('NAS')).toBeNull()
    act(() => useCanvasStore.setState((s) => ({ nodes: [...s.nodes, makeNode('n', { type: 'nas' })] })))
    expect(screen.getByText('NAS')).toBeDefined()
  })

  it('invites the user to add rows when there is nothing to list', () => {
    useCanvasStore.setState({ nodes: [], edges: [] })
    renderLegend()
    expect(screen.getByText(/double-click to add rows/i)).toBeDefined()
  })

  it('opens the editor on double-click', () => {
    renderLegend()
    fireEvent.doubleClick(screen.getByTestId('legend-node'))
    expect(useCanvasStore.getState().editingLegendId).toBe('lg')
  })

  it('draws a node swatch in the theme colour of its type', () => {
    renderLegend()
    const swatch = screen.getByTestId('legend-row-node:router').querySelector('span') as HTMLElement
    expect(swatch.style.border).toContain('rgb(')
  })

  it('draws a link swatch with the custom style when that theme is active', () => {
    useThemeStore.setState({
      activeTheme: 'custom',
      customStyle: {
        nodes: {},
        edges: { wifi: { color: '#ff0000', opacity: 1, pathStyle: 'bezier', lineStyle: 'solid', widthMult: 2, animated: 'none', arrowStart: 'none', arrowEnd: 'none' } },
      },
    })
    renderLegend()
    const line = screen.getByTestId('legend-row-edge:wifi').querySelector('line')!
    expect(line.getAttribute('stroke')).toBe('#ff0000')
    expect(line.getAttribute('stroke-width')).toBe('3')
    expect(line.getAttribute('stroke-dasharray')).toBeNull()
  })

  it('does not let rows be dragged until the legend is selected', () => {
    renderLegend()
    expect(screen.getByTestId('legend-row-node:router').getAttribute('draggable')).toBe('false')
  })

  it('reorders a row by drag and drop once selected', () => {
    renderLegend({}, true)
    const wifi = screen.getByTestId('legend-row-edge:wifi')
    const router = screen.getByTestId('legend-row-node:router')
    expect(wifi.getAttribute('draggable')).toBe('true')

    fireEvent.dragStart(wifi, { dataTransfer: dataTransfer() })
    fireEvent.dragOver(router, { dataTransfer: dataTransfer(), clientY: 0 })
    fireEvent.drop(router, { dataTransfer: dataTransfer() })

    const saved = useCanvasStore.getState().nodes.find((n) => n.id === 'lg')!.data.legend!
    expect(saved.layout).toEqual([['edge:wifi', 'node:router', 'node:server', 'edge:ethernet']])
    expect(useCanvasStore.getState().past.length).toBe(1)
  })

  it('drops a row at the end of another column', () => {
    renderLegend({ columns: 2 }, true)
    fireEvent.dragStart(screen.getByTestId('legend-row-node:router'), { dataTransfer: dataTransfer() })
    const column = screen.getByTestId('legend-column-1')
    fireEvent.dragOver(column, { dataTransfer: dataTransfer() })
    fireEvent.drop(column, { dataTransfer: dataTransfer() })

    const saved = useCanvasStore.getState().nodes.find((n) => n.id === 'lg')!.data.legend!
    expect(saved.layout).toEqual([['node:server'], ['edge:ethernet', 'edge:wifi', 'node:router']])
  })

  it('shows a drop indicator while dragging', () => {
    renderLegend({}, true)
    fireEvent.dragStart(screen.getByTestId('legend-row-edge:wifi'), { dataTransfer: dataTransfer() })
    fireEvent.dragOver(screen.getByTestId('legend-row-node:router'), { dataTransfer: dataTransfer(), clientY: 0 })
    const column = screen.getByTestId('legend-column-0')
    expect(within(column).getAllByText('', { selector: '[aria-hidden="true"]' }).length).toBeGreaterThan(0)
  })
})
