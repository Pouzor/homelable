import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'
import type { NodeData } from '@/types'
import { renderModal, selects, BASE } from './helpers'

vi.mock('@/components/ui/select', async () => (await import('./selectMock')).mockSelect())

describe('NodeModal — typeAndCheck', () => {
  // ── Type selector ─────────────────────────────────────────────────────

  it('pre-fills type from initial', () => {
    renderModal({ initial: { ...BASE, type: 'router' } })
    expect(selects()[0].value).toBe('router')
  })

  it('changes type and submits it', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(selects()[0], { target: { value: 'nas' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).type).toBe('nas')
  })

  it('offers Z-Wave node types and submits one', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(selects()[0], { target: { value: 'zwave_enddevice' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).type).toBe('zwave_enddevice')
  })

  it('forces check_method to none when a Z-Wave type is selected', () => {
    const { onSubmit } = renderModal({ initial: { ...BASE, check_method: 'ping' } })
    fireEvent.change(selects()[0], { target: { value: 'zwave_coordinator' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).check_method).toBe('none')
  })

  // ── Check method ──────────────────────────────────────────────────────

  it('pre-fills check_method from initial', () => {
    renderModal({ initial: { ...BASE, check_method: 'http' } })
    expect(selects()[1].value).toBe('http')
  })

  it('changes check_method and submits it', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.change(selects()[1], { target: { value: 'ssh' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).check_method).toBe('ssh')
  })

  // ── Zigbee nodes ──────────────────────────────────────────────────────

  const zigbeeTypes = ['zigbee_coordinator', 'zigbee_router', 'zigbee_enddevice'] as const

  it.each(zigbeeTypes)('hides Check Method for %s type', (type) => {
    renderModal({ initial: { ...BASE, type } })
    expect(screen.queryByText('Check Method')).toBeNull()
  })

  it.each(zigbeeTypes)('hides Check Target for %s type', (type) => {
    renderModal({ initial: { ...BASE, type } })
    expect(screen.queryByText('Check Target')).toBeNull()
  })

  it.each(zigbeeTypes)('submits check_method=none for %s type', (type) => {
    const { onSubmit } = renderModal({ initial: { ...BASE, type, label: 'Zigbee Node' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).check_method).toBe('none')
  })
})
