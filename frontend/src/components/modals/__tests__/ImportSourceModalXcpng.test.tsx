import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { ImportSourceModal } from '../ImportSourceModal'

afterEach(() => cleanup())

describe('ImportSourceModal — XCP-ng', () => {
  it('offers the XCP-ng tile with what it imports, and reports the pick', () => {
    const onPick = vi.fn()
    render(<ImportSourceModal open onClose={vi.fn()} onPick={onPick} />)
    // Proxmox lists Hosts too: the tile is told apart by its own VMs tag.
    expect(screen.getAllByText('Hosts').length).toBeGreaterThanOrEqual(2)
    fireEvent.click(screen.getByLabelText('Import from XCP-ng'))
    expect(onPick).toHaveBeenCalledExactlyOnceWith('xcpng')
  })
})
