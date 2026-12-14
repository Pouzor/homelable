import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Toolbar } from '../Toolbar'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { DEFAULT_RADIAL_VIEW } from '@/utils/radialView'
import { makeNode } from '@/test/factories'

vi.mock('@/components/ui/Logo', () => ({ Logo: () => <div data-testid="logo" /> }))

const props = {
  onSave: vi.fn(), onAutoLayout: vi.fn(), onExport: vi.fn(), onChangeStyle: vi.fn(), onUndo: vi.fn(),
  onRedo: vi.fn(), onShortcuts: vi.fn(), onExportYaml: vi.fn(), onImportYaml: vi.fn(), onViewOnly: vi.fn(),
}

const radialButton = () => screen.getByRole('button', { name: 'Radial' })

describe('Toolbar — radial view', () => {
  beforeEach(() => {
    useDesignStore.setState({ activeDesignType: 'network' })
    useCanvasStore.setState({
      radialView: { ...DEFAULT_RADIAL_VIEW },
      hasUnsavedChanges: false,
      nodes: [makeNode({ id: 'n1', position: { x: 33, y: 44 } })],
    })
  })

  it('switches this design to radial and back, leaving the nodes where they were', () => {
    render(<Toolbar {...props} />)
    expect(radialButton()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(radialButton())
    expect(useCanvasStore.getState().radialView.enabled).toBe(true)
    expect(useCanvasStore.getState().hasUnsavedChanges).toBe(true)
    expect(radialButton()).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(radialButton())
    expect(useCanvasStore.getState().radialView.enabled).toBe(false)
    expect(useCanvasStore.getState().nodes[0].position).toEqual({ x: 33, y: 44 })
  })

  it('hides Auto Layout in radial, where positions are computed', () => {
    useCanvasStore.setState({ radialView: { ...DEFAULT_RADIAL_VIEW, enabled: true } })
    render(<Toolbar {...props} />)
    expect(screen.queryByText('Auto Layout')).toBeNull()
  })

  it('offers no radial view on a rack design', () => {
    useDesignStore.setState({ activeDesignType: 'rack' })
    render(<Toolbar {...props} />)
    expect(screen.queryByRole('button', { name: 'Radial' })).toBeNull()
  })
})
