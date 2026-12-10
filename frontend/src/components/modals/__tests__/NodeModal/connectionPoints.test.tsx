import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'
import type { NodeData } from '@/types'
import { renderModal, BASE } from './helpers'

vi.mock('@/components/ui/select', async () => (await import('./selectMock')).mockSelect())

describe('NodeModal — connectionPoints', () => {
  // ── Connection points per side (issue #243) ────────────────────────────

  it('shows the Connection Points section for server type', () => {
    renderModal({ initial: BASE })
    expect(screen.getByText('Connection Points')).toBeDefined()
    expect(screen.getByLabelText('Top connection points')).toBeDefined()
    expect(screen.getByLabelText('Right connection points')).toBeDefined()
    expect(screen.getByLabelText('Bottom connection points')).toBeDefined()
    expect(screen.getByLabelText('Left connection points')).toBeDefined()
  })

  it.each(['groupRect', 'group'] as const)('hides Connection Points for a %s', (type) => {
    renderModal({ initial: { ...BASE, type } })
    expect(screen.queryByText('Connection Points')).not.toBeInTheDocument()
  })

  it('defaults top/bottom to 1 and left/right to 0', () => {
    renderModal({ initial: BASE })
    expect((screen.getByLabelText('Top connection points') as HTMLInputElement).value).toBe('1')
    expect((screen.getByLabelText('Bottom connection points') as HTMLInputElement).value).toBe('1')
    expect((screen.getByLabelText('Left connection points') as HTMLInputElement).value).toBe('0')
    expect((screen.getByLabelText('Right connection points') as HTMLInputElement).value).toBe('0')
  })

  it('pre-fills each side from initial', () => {
    renderModal({ initial: { ...BASE, top_handles: 2, bottom_handles: 3, left_handles: 4, right_handles: 1 } })
    expect((screen.getByLabelText('Top connection points') as HTMLInputElement).value).toBe('2')
    expect((screen.getByLabelText('Bottom connection points') as HTMLInputElement).value).toBe('3')
    expect((screen.getByLabelText('Left connection points') as HTMLInputElement).value).toBe('4')
    expect((screen.getByLabelText('Right connection points') as HTMLInputElement).value).toBe('1')
  })

  it('submits per-side counts edited via the number inputs', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(screen.getByLabelText('Bottom connection points'), { target: { value: '12' } })
    fireEvent.change(screen.getByLabelText('Left connection points'), { target: { value: '3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const payload = onSubmit.mock.calls[0][0] as Partial<NodeData>
    expect(payload.bottom_handles).toBe(12)
    expect(payload.left_handles).toBe(3)
    expect(payload.top_handles).toBe(1)
    expect(payload.right_handles).toBe(0)
  })

  it('increments a side with the + stepper button', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.click(screen.getByRole('button', { name: 'Increase Right connection points' }))
    fireEvent.click(screen.getByRole('button', { name: 'Increase Right connection points' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).right_handles).toBe(2)
  })

  it('disables the − button at 0, the minimum for every side', () => {
    renderModal({ initial: BASE })
    expect((screen.getByRole('button', { name: 'Decrease Left connection points' }) as HTMLButtonElement).disabled).toBe(true)
    // Top starts at its default of 1, so it can still go down to 0.
    expect((screen.getByRole('button', { name: 'Decrease Top connection points' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Decrease Top connection points' }))
    expect((screen.getByRole('button', { name: 'Decrease Top connection points' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('takes top/bottom down to 0 connection points', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(screen.getByLabelText('Top connection points'), { target: { value: '0' } })
    fireEvent.change(screen.getByLabelText('Bottom connection points'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const submitted = onSubmit.mock.calls[0][0] as Partial<NodeData>
    expect(submitted.top_handles).toBe(0)
    expect(submitted.bottom_handles).toBe(0)
  })

  it('min is 0 on every side; max is 64 everywhere', () => {
    renderModal({ initial: BASE })
    expect((screen.getByLabelText('Bottom connection points') as HTMLInputElement).min).toBe('0')
    expect((screen.getByLabelText('Top connection points') as HTMLInputElement).min).toBe('0')
    expect((screen.getByLabelText('Left connection points') as HTMLInputElement).min).toBe('0')
    for (const label of ['Top', 'Right', 'Bottom', 'Left']) {
      expect((screen.getByLabelText(`${label} connection points`) as HTMLInputElement).max).toBe('64')
    }
  })

  it('supports the full range up to 64 (issue #20)', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(screen.getByLabelText('Bottom connection points'), { target: { value: '52' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).bottom_handles).toBe(52)
  })

  it('clamps pre-filled out-of-range values into range', () => {
    renderModal({ initial: { ...BASE, bottom_handles: 9999 } })
    expect((screen.getByLabelText('Bottom connection points') as HTMLInputElement).value).toBe('64')
  })

  it('toggles show_port_numbers and submits it (issue #20)', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    const toggle = screen.getByLabelText('Toggle port numbers')
    expect(toggle.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).show_port_numbers).toBe(true)
  })

  describe('port labels (#495)', () => {
    it('shows one field per connection point only while port numbers are on', () => {
      renderModal({ initial: { ...BASE, top_handles: 1, bottom_handles: 7 } })
      expect(screen.queryByLabelText('Top port 1 label')).toBeNull()
      fireEvent.click(screen.getByLabelText('Toggle port numbers'))
      expect(screen.getByLabelText('Top port 1 label')).toBeDefined()
      expect(screen.getByLabelText('Bottom port 7 label')).toBeDefined()
      expect(screen.queryByLabelText('Bottom port 8 label')).toBeNull()
      expect(screen.queryByLabelText('Left port 1 label')).toBeNull()
    })

    it('uses the port number as the placeholder and caps the length', () => {
      renderModal({ initial: { ...BASE, bottom_handles: 3, show_port_numbers: true } })
      const field = screen.getByLabelText('Bottom port 3 label') as HTMLInputElement
      expect(field.placeholder).toBe('3')
      expect(field.maxLength).toBe(8)
    })

    it('submits the typed labels, without the blank ones', () => {
      const { onSubmit } = renderModal({ initial: { ...BASE, bottom_handles: 7, show_port_numbers: true } })
      fireEvent.change(screen.getByLabelText('Top port 1 label'), { target: { value: '8' } })
      fireEvent.change(screen.getByLabelText('Bottom port 1 label'), { target: { value: '  ' } })
      fireEvent.click(screen.getByRole('button', { name: 'Add' }))
      expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).port_labels).toEqual({ top: '8' })
    })

    it('pre-fills existing labels and submits undefined once they are all cleared', () => {
      const { onSubmit } = renderModal({ initial: { ...BASE, show_port_numbers: true, port_labels: { top: '8' } } })
      const field = screen.getByLabelText('Top port 1 label') as HTMLInputElement
      expect(field.value).toBe('8')
      fireEvent.change(field, { target: { value: '' } })
      fireEvent.click(screen.getByRole('button', { name: 'Add' }))
      expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).port_labels).toBeUndefined()
    })
  })
})
