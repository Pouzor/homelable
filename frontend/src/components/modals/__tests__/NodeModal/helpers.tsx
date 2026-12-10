import { render, screen } from '@testing-library/react'
import { vi } from 'vitest'
import { NodeModal } from '../../NodeModal'
import type { NodeData } from '@/types'

export function renderModal(props: Partial<Parameters<typeof NodeModal>[0]> = {}) {
  const onClose = vi.fn()
  const onSubmit = vi.fn()
  render(<NodeModal open onClose={onClose} onSubmit={onSubmit} {...props} />)
  return { onClose, onSubmit }
}

/** <select> elements in document order: [0]=Type, [1]=CheckMethod, [2]=BottomHandles */
export function selects() { return screen.getAllByRole('combobox') as HTMLSelectElement[] }

export const BASE: Partial<NodeData> = {
  type: 'server', label: 'My Server', hostname: 'server.lan',
  ip: '192.168.1.10', check_method: 'ping', services: [],
}
