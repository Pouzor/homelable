import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent, cleanup } from '@testing-library/react'
import type { NodeData } from '@/types'
import { renderModal, BASE } from './helpers'

vi.mock('@/components/ui/select', async () => (await import('./selectMock')).mockSelect())

describe('NodeModal — appearance', () => {
  // ── Icon picker ───────────────────────────────────────────────────────

  it('shows "Default" label when no custom icon', () => {
    renderModal({ initial: BASE })
    expect(screen.getByText('Default')).toBeDefined()
  })

  it('opens icon picker on trigger button click', () => {
    renderModal({ initial: BASE })
    expect(screen.queryByPlaceholderText('Search icons…')).toBeNull()
    fireEvent.click(screen.getByText('Default'))
    expect(screen.getByPlaceholderText('Search icons…')).toBeDefined()
  })

  it('closes picker and shows icon label after selecting an icon', () => {
    renderModal({ initial: BASE })
    fireEvent.click(screen.getByText('Default'))
    fireEvent.click(screen.getByTitle('Database (SQL/NoSQL)'))
    expect(screen.queryByPlaceholderText('Search icons…')).toBeNull()
    expect(screen.getByText('Database (SQL/NoSQL)')).toBeDefined()
  })

  it('submits custom_icon key after picking', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.click(screen.getByText('Default'))
    fireEvent.click(screen.getByTitle('Database (SQL/NoSQL)'))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).custom_icon).toBe('database')
  })

  it('offers Reset only when a custom_icon is set', () => {
    renderModal({ initial: { ...BASE, custom_icon: 'database' } })
    expect(screen.getByRole('button', { name: /Reset/i })).toBeInTheDocument()
    cleanup()
    renderModal({ initial: BASE })
    expect(screen.queryByRole('button', { name: /Reset/i })).not.toBeInTheDocument()
  })

  it('resets custom_icon and shows Default on Reset click', () => {
    renderModal({ initial: { ...BASE, custom_icon: 'database' } })
    fireEvent.click(screen.getByRole('button', { name: /Reset/i }))
    expect(screen.getByText('Default')).toBeDefined()
  })

  it('filters icons by search query', () => {
    renderModal({ initial: BASE })
    fireEvent.click(screen.getByText('Default'))
    fireEvent.change(screen.getByPlaceholderText('Search icons…'), { target: { value: 'grafana' } })
    expect(screen.getByTitle('Grafana / Kibana')).toBeDefined()
    expect(screen.queryByTitle('Router')).toBeNull()
  })

  // ── Container mode ─────────────────────────────────────────────────────

  const containerModeTypes = ['proxmox', 'vm', 'lxc', 'docker_host'] as const
  const nonContainerModeTypes = ['isp', 'router', 'switch', 'server', 'nas', 'kvm', 'ai_server', 'ap', 'printer', 'iot', 'camera', 'cpl', 'computer', 'generic', 'docker_container', 'groupRect', 'group'] as const

  it.each(containerModeTypes)('shows Container Mode toggle for %s type', (type) => {
    renderModal({ initial: { ...BASE, type } })
    expect(screen.getByText('Container Mode')).toBeDefined()
  })

  it.each(nonContainerModeTypes)('hides Container Mode for %s type', (type) => {
    renderModal({ initial: { ...BASE, type } })
    expect(screen.queryByText('Container Mode')).toBeNull()
  })

  it('toggles container_mode on click', () => {
    const { onSubmit } = renderModal({ initial: { ...BASE, type: 'proxmox', container_mode: true } })
    fireEvent.click(screen.getByRole('switch', { name: 'Container Mode' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).container_mode).toBe(false)
  })

  // ── Show services toggle (modal-only) ───────────────────────────────

  it('offers the Show Services toggle on regular nodes, not on a groupRect', () => {
    renderModal({ initial: BASE })
    expect(screen.getByRole('switch', { name: 'Show Services' })).toBeInTheDocument()
    cleanup()
    renderModal({ initial: { ...BASE, type: 'groupRect' } })
    expect(screen.queryByText('Show Services')).not.toBeInTheDocument()
  })

  it('submits custom_colors.show_services=true when toggled on', () => {
    const { onSubmit } = renderModal({ initial: BASE })
    fireEvent.click(screen.getByRole('switch', { name: 'Show Services' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const data = onSubmit.mock.calls[0][0] as Partial<NodeData>
    expect(data.custom_colors?.show_services).toBe(true)
  })

  it('keeps default colors hint visible when Show Services is toggled on', () => {
    renderModal({ initial: BASE })
    fireEvent.click(screen.getByRole('switch', { name: 'Show Services' }))
    expect(screen.getByText(/Using default colors for/)).toBeDefined()
  })

  it('does not show Appearance reset when only Show Services is set', () => {
    renderModal({ initial: BASE })
    fireEvent.click(screen.getByRole('switch', { name: 'Show Services' }))
    expect(screen.queryByText('Reset to defaults')).toBeNull()
  })

  // ── Appearance ────────────────────────────────────────────────────────

  it('renders 3 color swatch labels (border, background, icon)', () => {
    renderModal({ initial: BASE })
    expect(screen.getByText('border')).toBeDefined()
    expect(screen.getByText('background')).toBeDefined()
    expect(screen.getByText('icon')).toBeDefined()
  })

  it('shows the default-colors hint, or Reset to defaults once colours are customised', () => {
    renderModal({ initial: BASE })
    expect(screen.getByText(/Using default colors for/)).toBeInTheDocument()
    cleanup()
    renderModal({ initial: { ...BASE, custom_colors: { border: '#ff0000' } } })
    expect(screen.getByText('Reset to defaults')).toBeInTheDocument()
  })

  it('resets custom_colors on Reset to defaults click', () => {
    renderModal({ initial: { ...BASE, custom_colors: { border: '#ff0000' } } })
    fireEvent.click(screen.getByText('Reset to defaults'))
    expect(screen.queryByText('Reset to defaults')).toBeNull()
    expect(screen.getByText(/Using default colors for/)).toBeDefined()
  })
})
