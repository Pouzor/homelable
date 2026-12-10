import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { NodeModal } from '../../NodeModal'
import type { NodeData } from '@/types'
import { renderModal, selects, BASE } from './helpers'

vi.mock('@/components/ui/select', async () => (await import('./selectMock')).mockSelect())

describe('NodeModal — basics', () => {
  // ── Visibility ────────────────────────────────────────────────────────

  it('renders nothing when closed', () => {
    const { container } = render(<NodeModal open={false} onClose={vi.fn()} onSubmit={vi.fn()} />)
    expect(container.querySelector('[role="dialog"]')).toBeNull()
  })

  it('renders the form, with Add by default and Save when editing', () => {
    renderModal()
    expect(screen.getByPlaceholderText('My Server')).toBeInTheDocument()
    expect(screen.getByText('Add Node')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
    cleanup()
    renderModal({ title: 'Edit Node' })
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument()
  })

  it('pre-fills form from initial prop', () => {
    renderModal({ initial: BASE })
    expect((screen.getByPlaceholderText('My Server') as HTMLInputElement).value).toBe('My Server')
    expect((screen.getByPlaceholderText('server.lan') as HTMLInputElement).value).toBe('server.lan')
    expect((screen.getByPlaceholderText('192.168.1.x, 2001:db8::1') as HTMLInputElement).value).toBe('192.168.1.10')
  })

  // ── Cancel ────────────────────────────────────────────────────────────

  it('calls onClose when Cancel is clicked', () => {
    const { onClose } = renderModal()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  // ── Delete confirm ────────────────────────────────────────────────────

  it('deletes and closes when Delete confirm is accepted', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { onClose, onSubmit } = renderModal({ title: 'Edit Node', initial: BASE })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ _delete: true }))
    expect(onClose).toHaveBeenCalledOnce()
    confirmSpy.mockRestore()
  })

  // Regression: bare-if without braces used to call onClose() unconditionally,
  // closing the modal even when the user cancelled the confirm dialog.
  it('does not delete or close when Delete confirm is cancelled', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { onClose, onSubmit } = renderModal({ title: 'Edit Node', initial: BASE })
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    confirmSpy.mockRestore()
  })

  // ── Custom-style shortcut ─────────────────────────────────────────────

  it('shows the type-style shortcut and calls onEditTypeStyle with the node type', () => {
    const onEditTypeStyle = vi.fn()
    renderModal({ initial: BASE, onEditTypeStyle })
    const link = screen.getByRole('button', { name: /style for all nodes on the canvas/i })
    fireEvent.click(link)
    expect(onEditTypeStyle).toHaveBeenCalledWith('server')
  })

  it('omits the shortcut when onEditTypeStyle is not provided', () => {
    renderModal({ initial: BASE })
    expect(screen.queryByText(/style for all nodes on the canvas/i)).toBeNull()
  })

  // ── Label validation ──────────────────────────────────────────────────

  it('blocks submit and shows error when label is empty', () => {
    const { onSubmit } = renderModal()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(screen.getByText('Label is required')).toBeDefined()
  })

  it('blocks submit when label is whitespace only', () => {
    const { onSubmit } = renderModal()
    fireEvent.change(screen.getByPlaceholderText('My Server'), { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('clears label error when user starts typing', () => {
    renderModal()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.change(screen.getByPlaceholderText('My Server'), { target: { value: 'x' } })
    expect(screen.queryByText('Label is required')).toBeNull()
  })

  // ── Form submission ───────────────────────────────────────────────────

  it('calls onSubmit and onClose with form data on valid submit', () => {
    const { onSubmit, onClose } = renderModal({ initial: BASE })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(onSubmit).toHaveBeenCalledOnce()
    expect(onClose).toHaveBeenCalledOnce()
    const data = onSubmit.mock.calls[0][0] as Partial<NodeData>
    expect(data.label).toBe('My Server')
    expect(data.type).toBe('server')
  })

  it('submits updated hostname, IP and notes', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(screen.getByPlaceholderText('server.lan'), { target: { value: 'nas.local' } })
    fireEvent.change(screen.getByPlaceholderText('192.168.1.x, 2001:db8::1'), { target: { value: '10.0.0.1' } })
    fireEvent.change(screen.getByPlaceholderText('Optional notes'), { target: { value: 'rack A' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const data = onSubmit.mock.calls[0][0] as Partial<NodeData>
    expect(data.hostname).toBe('nas.local')
    expect(data.ip).toBe('10.0.0.1')
    expect(data.notes).toBe('rack A')
  })

  it('resets form values when reopened in Add mode', () => {
    const onClose = vi.fn()
    const onSubmit = vi.fn()

    const { rerender } = render(<NodeModal key="open-1" open onClose={onClose} onSubmit={onSubmit} />)
    fireEvent.change(screen.getByPlaceholderText('My Server'), { target: { value: 'Temp Node' } })
    fireEvent.change(screen.getByPlaceholderText('server.lan'), { target: { value: 'temp.local' } })

    rerender(<NodeModal key="closed" open={false} onClose={onClose} onSubmit={onSubmit} />)
    rerender(<NodeModal key="open-2" open onClose={onClose} onSubmit={onSubmit} />)

    expect((screen.getByPlaceholderText('My Server') as HTMLInputElement).value).toBe('')
    expect((screen.getByPlaceholderText('server.lan') as HTMLInputElement).value).toBe('')
  })

  it('submits check_target', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(screen.getByPlaceholderText('http://...'), { target: { value: 'http://192.168.1.10:8080' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).check_target).toBe('http://192.168.1.10:8080')
  })

  it('hides Check Target when the check method is none', () => {
    renderModal({ initial: { ...BASE, check_method: 'none' } })
    expect(screen.getByText('Check Method')).toBeTruthy()
    expect(screen.queryByText('Check Target')).toBeNull()
  })

  it('hides Check Target on switching to none, restores it and its value on switching back', () => {
    const { onSubmit } = renderModal({ initial: { ...BASE, check_target: 'http://192.168.1.10:8080' } })
    fireEvent.change(selects()[1], { target: { value: 'none' } })
    expect(screen.queryByText('Check Target')).toBeNull()
    fireEvent.change(selects()[1], { target: { value: 'http' } })
    expect((screen.getByPlaceholderText('http://...') as HTMLInputElement).value).toBe('http://192.168.1.10:8080')
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).check_target).toBe('http://192.168.1.10:8080')
  })

  // ── Furniture: Description, not Notes ─────────────────────────────────

  it('labels the free-text field Notes for a device node', () => {
    renderModal({ initial: BASE })
    expect(screen.getByText('Notes')).toBeDefined()
    expect(screen.queryByText('Description')).toBeNull()
  })

  it('labels it Description for a zone, and submits it as description', () => {
    const { onSubmit } = renderModal({ initial: { type: 'groupRect', label: 'Garage', services: [] } })
    expect(screen.getByText('Description')).toBeDefined()
    fireEvent.change(screen.getByPlaceholderText('What this is for'), { target: { value: 'Behind the door.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    const data = onSubmit.mock.calls[0][0] as Partial<NodeData>
    expect(data.description).toBe('Behind the door.')
    expect(data.notes).toBeUndefined()
  })

  it('seeds the field from an existing group description', () => {
    renderModal({ initial: { type: 'group', label: 'Cluster', description: 'Three boxes.', services: [] } })
    expect((screen.getByPlaceholderText('What this is for') as HTMLTextAreaElement).value).toBe('Three boxes.')
  })
})
