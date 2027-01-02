import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { ImportSourceModal, type ImportSourceKey } from '../ImportSourceModal'
import { IMPORTERS } from '@/utils/importers'

afterEach(() => cleanup())

function setup(overrides: Partial<{ open: boolean; onClose: () => void; onPick: (s: ImportSourceKey) => void }> = {}) {
  const props = {
    open: true,
    onClose: vi.fn(),
    onPick: vi.fn(),
    ...overrides,
  }
  render(<ImportSourceModal {...props} />)
  return props
}

describe('ImportSourceModal', () => {
  it('renders nothing when closed', () => {
    setup({ open: false })
    expect(screen.queryByText('Import from…')).not.toBeInTheDocument()
  })

  it('lists every import source', () => {
    setup()
    for (const label of ['Zigbee2MQTT', 'Z-Wave JS', 'Proxmox VE', 'Unraid', 'UniFi', 'Omada', 'OPNsense', 'Portainer Business Edition', 'Tailscale', 'SNMP / LLDP']) {
      expect(screen.getByText(label)).toBeInTheDocument()
    }
  })

  it('lays the sources out four across without leaving a single tile on the last row', () => {
    setup()
    // Ten sources fit in three compact rows at four columns; avoid a lone tile
    // on a final row, which used to push the picker past the fold.
    expect(screen.getByTestId('import-source-grid')).toHaveClass('lg:grid-cols-4')
    expect(screen.getAllByRole('button', { name: /^Import from / })).toHaveLength(IMPORTERS.length)
    expect(IMPORTERS.length % 4).not.toBe(1)
  })

  it('shows the expected duration and the data each source brings in', () => {
    setup()
    // The tile promises a rough wall-clock and the record kinds — that is what
    // makes the picker a choice rather than four unlabelled doors.
    // Proxmox and Omada both take about ten seconds.
    expect(screen.getAllByText('~10 s')).toHaveLength(2)
    // A mesh walk is not a fixed cost, so the tile says what the range tracks.
    expect(screen.getAllByText('30 s – a few min')).toHaveLength(2)
    expect(screen.getAllByText('· with the mesh size')).toHaveLength(2)
    expect(screen.getByText('Mesh links')).toBeInTheDocument()
    expect(screen.getByText('LXC')).toBeInTheDocument()
    // Both controller imports bring in the same kinds of gear.
    expect(screen.getAllByText('APs')).toHaveLength(2)
  })

  it.each([
    ['Zigbee2MQTT', 'zigbee'],
    ['Z-Wave JS', 'zwave'],
    ['Proxmox VE', 'proxmox'],
    ['Unraid', 'unraid'],
    ['UniFi', 'unifi'],
    ['Omada', 'omada'],
    ['OPNsense', 'opnsense'],
    ['Portainer Business Edition', 'portainer'],
    ['Tailscale', 'tailscale'],
    ['SNMP / LLDP', 'snmp'],
  ])('reports %s as the picked source', (label, key) => {
    const { onPick } = setup()
    fireEvent.click(screen.getByLabelText(`Import from ${label}`))
    expect(onPick).toHaveBeenCalledExactlyOnceWith(key)
  })

  it('carries the walkthrough anchor on the Zigbee tile', () => {
    setup()
    // The tour steps into the picker and then spotlights Zigbee inside it.
    expect(document.querySelector('[data-tour="import-zigbee"]')).toBeInTheDocument()
  })

  it('falls back to a lucide glyph when the brand logo fails to load', () => {
    setup()
    const tile = screen.getByLabelText('Import from UniFi')
    const img = tile.querySelector('img')!
    expect(img.nextElementSibling).toHaveAttribute('hidden')
    fireEvent.error(img)
    expect(img.style.display).toBe('none')
    expect(img.nextElementSibling).not.toHaveAttribute('hidden')
  })
})

describe('ImportSourceModal — SNMP', () => {
  it('draws the SNMP glyph without fetching a logo, and reports the pick', () => {
    const { onPick } = setup()
    const tile = screen.getByLabelText('Import from SNMP / LLDP')
    expect(tile.querySelector('img')).toBeNull()
    expect(tile.querySelector('svg')).not.toBeNull()
    fireEvent.click(tile)
    expect(onPick).toHaveBeenCalledExactlyOnceWith('snmp')
  })
})
