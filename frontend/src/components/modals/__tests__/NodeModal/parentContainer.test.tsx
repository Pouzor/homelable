import { describe, it, expect, vi } from 'vitest'
import { screen, fireEvent } from '@testing-library/react'
import type { NodeData } from '@/types'
import { renderModal, selects, BASE } from './helpers'

vi.mock('@/components/ui/select', async () => (await import('./selectMock')).mockSelect())

describe('NodeModal — parentContainer', () => {
  // ── Parent Container selector ─────────────────────────────────────────

  it('does not render Parent Container for non-child types', () => {
    renderModal({
      initial: BASE,
      parentCandidates: [{ id: 'p1', label: 'Proxmox', type: 'proxmox' }],
    })
    expect(screen.queryByText('Parent Container')).toBeNull()
  })

  it('does not render Parent Container when no valid candidates exist', () => {
    renderModal({
      initial: { ...BASE, type: 'docker_container' },
      parentCandidates: [],
    })
    expect(screen.queryByText('Parent Container')).toBeNull()
  })

  it('renders Parent Container for docker_container when docker_host candidate exists', () => {
    renderModal({
      initial: { ...BASE, type: 'docker_container' },
      parentCandidates: [{ id: 'dh1', label: 'Docker Host', type: 'docker_host' }],
    })
    expect(screen.getByText('Parent Container')).toBeDefined()
  })

  it('renders Parent Container for docker_container when only an LXC candidate exists', () => {
    renderModal({
      initial: { ...BASE, type: 'docker_container' },
      parentCandidates: [{ id: 'lxc1', label: 'My LXC', type: 'lxc' }],
    })
    expect(screen.getByText('Parent Container')).toBeDefined()
  })

  it('renders Parent Container for lxc when proxmox candidate exists', () => {
    renderModal({
      initial: { ...BASE, type: 'lxc' },
      parentCandidates: [{ id: 'px1', label: 'PVE', type: 'proxmox' }],
    })
    expect(screen.getByText('Parent Container')).toBeDefined()
  })

  it('renders Parent Container for a plain node when a container-mode candidate exists', () => {
    renderModal({
      initial: { ...BASE, type: 'server' },
      parentCandidates: [{ id: 'px1', label: 'PVE', type: 'proxmox', container_mode: true }],
    })
    expect(screen.getByText('Parent Container')).toBeDefined()
  })

  it('still hides Parent Container for a plain node when the candidate is not in container mode', () => {
    renderModal({
      initial: { ...BASE, type: 'server' },
      parentCandidates: [{ id: 'px1', label: 'PVE', type: 'proxmox', container_mode: false }],
    })
    expect(screen.queryByText('Parent Container')).toBeNull()
  })

  it('renders Parent Container for an already-nested plain node so it can be detached', () => {
    renderModal({
      initial: { ...BASE, type: 'server', parent_id: 'px1' },
      parentCandidates: [{ id: 'px1', label: 'PVE', type: 'proxmox', container_mode: true }],
    })
    expect(screen.getByText('Parent Container')).toBeDefined()
  })

  it('keeps a container-mode parent_id on submit for a plain node', () => {
    const { onSubmit } = renderModal({
      initial: { ...BASE, type: 'server', parent_id: 'px1' },
      parentCandidates: [{ id: 'px1', label: 'PVE', type: 'proxmox', container_mode: true }],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).parent_id).toBe('px1')
  })

  it('drops a parent_id that is not a valid container on submit', () => {
    const { onSubmit } = renderModal({
      initial: { ...BASE, type: 'server', parent_id: 'px1' },
      parentCandidates: [{ id: 'px1', label: 'PVE', type: 'proxmox', container_mode: false }],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).parent_id).toBeUndefined()
  })

  it('keeps a group parent_id on submit for a plain node', () => {
    const { onSubmit } = renderModal({
      initial: { ...BASE, type: 'server', parent_id: 'g1' },
      parentCandidates: [{ id: 'g1', label: 'My Group', type: 'group' }],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).parent_id).toBe('g1')
  })

  it('keeps a group parent_id when the type changes', () => {
    const { onSubmit } = renderModal({
      initial: { ...BASE, type: 'server', parent_id: 'g1' },
      parentCandidates: [{ id: 'g1', label: 'My Group', type: 'group' }],
    })
    fireEvent.change(selects()[0], { target: { value: 'nas' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).parent_id).toBe('g1')
  })

  it('offers a group as a parent option for a plain node', () => {
    renderModal({
      initial: { ...BASE, type: 'server' },
      parentCandidates: [{ id: 'g1', label: 'My Group', type: 'group' }],
    })
    const option = screen.getByRole('option', { name: 'My Group' }) as HTMLOptionElement
    expect(option.value).toBe('g1')
  })

  it('does not offer a group as a parent for another group', () => {
    renderModal({
      initial: { ...BASE, type: 'group' },
      parentCandidates: [{ id: 'g1', label: 'My Group', type: 'group' }],
    })
    expect(screen.queryByText('Parent Container')).toBeNull()
  })

  // A zone parents the nodes dropped into it (#629): an edit must not drop it.
  it('keeps a zone parent_id on submit for a plain node', () => {
    const { onSubmit } = renderModal({
      initial: { ...BASE, type: 'server', parent_id: 'z1' },
      parentCandidates: [{ id: 'z1', label: 'Rack room', type: 'groupRect' }],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).parent_id).toBe('z1')
  })

  it('keeps a zone parent_id when the type changes', () => {
    const { onSubmit } = renderModal({
      initial: { ...BASE, type: 'server', parent_id: 'z1' },
      parentCandidates: [{ id: 'z1', label: 'Rack room', type: 'groupRect' }],
    })
    fireEvent.change(selects()[0], { target: { value: 'lxc' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect((onSubmit.mock.calls[0][0] as Partial<NodeData>).parent_id).toBe('z1')
  })

  it('offers a zone as a parent option for a plain node', () => {
    renderModal({
      initial: { ...BASE, type: 'server' },
      parentCandidates: [{ id: 'z1', label: 'Rack room', type: 'groupRect' }],
    })
    const option = screen.getByRole('option', { name: 'Rack room' }) as HTMLOptionElement
    expect(option.value).toBe('z1')
  })

  it('does not offer a zone as a parent for a group', () => {
    renderModal({
      initial: { ...BASE, type: 'group' },
      parentCandidates: [{ id: 'z1', label: 'Rack room', type: 'groupRect' }],
    })
    expect(screen.queryByText('Parent Container')).toBeNull()
  })
})
