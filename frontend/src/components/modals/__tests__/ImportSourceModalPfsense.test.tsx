import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { ImportSourceModal } from '../ImportSourceModal'

afterEach(() => cleanup())

describe('ImportSourceModal — pfSense', () => {
  it('offers the pfSense tile with what it imports, and reports the pick', () => {
    const onPick = vi.fn()
    render(<ImportSourceModal open onClose={vi.fn()} onPick={onPick} />)
    // pfSense brings in the same kinds of record.
    expect(screen.getAllByText('DHCP clients')).toHaveLength(2)
    expect(screen.getAllByText('ARP hosts')).toHaveLength(2)
    fireEvent.click(screen.getByLabelText('Import from pfSense'))
    expect(onPick).toHaveBeenCalledExactlyOnceWith('pfsense')
  })
})
