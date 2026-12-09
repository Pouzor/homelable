import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { Server, Box, Container } from 'lucide-react'
import { AddToCanvasButton, DevicePickList, type DeviceGroup } from '../DevicePickList'

type Kind = 'host' | 'vm' | 'lxc'
type Device = { id: string; name: string; kind: Kind; lqi?: number }

const GROUPS: DeviceGroup<Kind>[] = [
  { type: 'host', label: 'Hosts', icon: Server, color: '#e57000' },
  { type: 'vm', label: 'Virtual Machines', icon: Box, color: '#00d4ff', note: 'VMs come without an IP' },
  { type: 'lxc', label: 'LXC Containers', icon: Container, color: '#39d353' },
]

const devices: Device[] = [
  { id: 'd1', name: 'pve1', kind: 'host', lqi: 120 },
  { id: 'd2', name: 'web', kind: 'lxc' },
  { id: 'd3', name: 'db', kind: 'lxc' },
]

const renderList = (props: Partial<Parameters<typeof DevicePickList<Device, Kind>>[0]> = {}) => {
  const handlers = { onToggle: vi.fn(), onToggleAll: vi.fn() }
  render(
    <DevicePickList<Device, Kind>
      devices={devices}
      checked={new Set(['d1', 'd2'])}
      groups={GROUPS}
      groupOf={(d) => d.kind}
      renderRow={(d) => <span>{d.name}</span>}
      accent="#e57000"
      {...handlers}
      {...props}
    />,
  )
  return handlers
}

describe('DevicePickList', () => {
  it('renders nothing before a fetch', () => {
    const { container } = render(
      <DevicePickList<Device, Kind>
        devices={[]}
        checked={new Set()}
        onToggle={vi.fn()}
        onToggleAll={vi.fn()}
        groups={GROUPS}
        groupOf={(d) => d.kind}
        renderRow={(d) => d.name}
        accent="#e57000"
      />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('counts the ticked devices', () => {
    renderList()
    expect(screen.getByText('Devices (2/3 selected)')).toBeInTheDocument()
  })

  it('heads each non-empty group with its count, in the given order, and skips empty ones', () => {
    renderList()
    expect(screen.getByText('Hosts (1)')).toBeInTheDocument()
    expect(screen.getByText('LXC Containers (2)')).toBeInTheDocument()
    expect(screen.queryByText(/Virtual Machines/)).toBeNull()
    expect(screen.queryByText('VMs come without an IP')).toBeNull()
  })

  it("shows a group's note under its heading", () => {
    renderList({ devices: [...devices, { id: 'd4', name: 'win', kind: 'vm' }] })
    expect(screen.getByText('VMs come without an IP')).toBeInTheDocument()
  })

  it('marks the select-all box half-ticked on a partial pick', () => {
    renderList()
    const all = screen.getByTitle('Select all') as HTMLInputElement
    expect(all.checked).toBe(false)
    expect(all.indeterminate).toBe(true)
  })

  it('toggles a device from its row or its box, once per click', () => {
    const { onToggle } = renderList()
    fireEvent.click(screen.getByText('web'))
    expect(onToggle).toHaveBeenCalledWith('d2')
    onToggle.mockClear()
    const boxes = screen.getAllByRole('checkbox')
    fireEvent.click(boxes[boxes.length - 1])
    expect(onToggle).toHaveBeenCalledOnce()
    expect(onToggle).toHaveBeenCalledWith('d3')
  })

  it('toggles all from the header box', () => {
    const { onToggleAll } = renderList()
    fireEvent.click(screen.getByTitle('Select all'))
    expect(onToggleAll).toHaveBeenCalledOnce()
  })

  it('draws the trailing slot when given', () => {
    renderList({ renderTrailing: (d) => d.lqi != null && <span>LQI {d.lqi}</span> })
    expect(screen.getByText('LQI 120')).toBeInTheDocument()
    expect(screen.getAllByText(/^LQI/)).toHaveLength(1)
  })
})

describe('AddToCanvasButton', () => {
  it('names the count and adds on click', () => {
    const onClick = vi.fn()
    render(<AddToCanvasButton count={2} onClick={onClick} accent="#e57000" onAccent="#0d1117" />)
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 to Canvas' }))
    expect(onClick).toHaveBeenCalledOnce()
  })

  it('refuses an empty pick', () => {
    render(<AddToCanvasButton count={0} onClick={vi.fn()} accent="#e57000" onAccent="#0d1117" />)
    expect(screen.getByRole('button', { name: 'Add 0 to Canvas' })).toBeDisabled()
  })
})
