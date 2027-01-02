import { describe, it, expect, vi } from 'vitest'
import type { GroupRectFormData } from '@/components/modals/GroupRectModal'
import type { TextFormData } from '@/components/modals/TextModal'
import { makeNode } from '@/test/factories'
import {
  buildAddedNode, buildTextNode, buildZoneNode, textUpdate, zoneUpdate, zoneZIndex,
} from '../canvasNodeFactories'

const ZONE: GroupRectFormData = {
  label: 'DMZ', description: 'public side', font: 'inter', text_color: '#fff', text_position: 'top',
  text_size: 14, label_position: 'inside', border_color: '#f00', border_style: 'dashed',
  border_width: 2, background_color: '#000', z_order: 3,
} as GroupRectFormData

const TEXT: TextFormData = {
  text: 'Rack A', font: 'inter', text_color: '#fff', text_size: 12,
  border_color: '#f00', border_style: 'solid', border_width: 1, background_color: '#000',
} as TextFormData

const center = vi.fn((w = 0, h = 0) => ({ x: 500 - w / 2, y: 400 - h / 2 }))

describe('canvasNodeFactories', () => {
  it('builds a zone with its size, colours and a z-index under its nodes', () => {
    const zone = buildZoneNode('z1', ZONE, { x: 1, y: 2 })
    expect(zone).toMatchObject({ id: 'z1', type: 'groupRect', width: 360, height: 240, zIndex: -7 })
    expect(zone.data).toMatchObject({ label: 'DMZ', description: 'public side', type: 'groupRect' })
    expect(zone.data.custom_colors).toMatchObject({ border: '#f00', background: '#000', z_order: 3 })
    expect(zoneZIndex(10)).toBe(0)
  })

  it('updates a zone without dropping colours the form does not own', () => {
    const update = zoneUpdate(ZONE, { border: '#111', collapsed: true })
    expect(update.custom_colors).toMatchObject({ border: '#f00', collapsed: true })
    expect(update).toMatchObject({ label: 'DMZ', description: 'public side' })
  })

  it('does not store a text colour that matches the canvas style (#717)', () => {
    const styled = { ...ZONE, text_color: '#e6edf3' }
    expect(buildZoneNode('z1', styled, { x: 0, y: 0 }).data.custom_colors?.text_color).toBeUndefined()
    expect(zoneUpdate(styled, { text_color: '#aabbcc' }).custom_colors?.text_color).toBeUndefined()
    expect(buildZoneNode('z2', ZONE, { x: 0, y: 0 }).data.custom_colors?.text_color).toBe('#fff')

    const styledText = { ...TEXT, text_color: '#e6edf3' }
    expect(buildTextNode('t1', styledText, { x: 0, y: 0 }).data.custom_colors?.text_color).toBeUndefined()
    expect(textUpdate(styledText, {}).custom_colors?.text_color).toBeUndefined()
    expect(textUpdate(TEXT, {}).custom_colors?.text_color).toBe('#fff')
  })

  it('stores a text in label and clears a legacy text_content on update', () => {
    const text = buildTextNode('t1', TEXT, { x: 0, y: 0 })
    expect(text).toMatchObject({ type: 'text', width: 200, height: 60, data: { label: 'Rack A', type: 'text' } })
    const update = textUpdate(TEXT, { collapsed: true })
    expect(update).toMatchObject({ label: 'Rack A', text_content: undefined })
    expect('text_content' in update).toBe(true)
    expect(update.custom_colors).toMatchObject({ border: '#f00', collapsed: true })
  })

  it('places a free node at the viewport centre with defaults', () => {
    const node = buildAddedNode('n1', { label: 'NAS', type: 'nas' }, null, center)
    expect(node).toMatchObject({ id: 'n1', type: 'nas', position: { x: 500, y: 400 } })
    expect(node.data).toMatchObject({ status: 'unknown', services: [], label: 'NAS' })
    expect(node.width).toBeUndefined()
  })

  it('gives a container node its box size, centred', () => {
    const node = buildAddedNode('n1', { label: 'pve', container_mode: true }, null, center)
    expect(node).toMatchObject({ width: 300, height: 200, position: { x: 350, y: 300 }, type: 'generic' })
  })

  it('seeds a node near a container or group parent, never inside a plain parent', () => {
    const container = makeNode({ id: 'p', position: { x: 100, y: 100 }, data: { label: 'pve', type: 'proxmox', status: 'online', services: [], container_mode: true } })
    const group = makeNode({ id: 'g', position: { x: 10, y: 10 }, data: { label: 'G', type: 'group', status: 'unknown', services: [] } })
    const plain = makeNode({ id: 'h', position: { x: 900, y: 900 }, data: { label: 'host', type: 'server', status: 'online', services: [] } })
    expect(buildAddedNode('a', {}, container, center).position).toEqual({ x: 120, y: 150 })
    expect(buildAddedNode('b', {}, group, center).position).toEqual({ x: 30, y: 60 })
    expect(buildAddedNode('c', {}, plain, center).position).toEqual({ x: 500, y: 400 })
  })

  it('seeds a node picked into a zone near the zone corner (#629)', () => {
    const zone = makeNode({ id: 'z', position: { x: 200, y: 300 }, data: { label: 'DMZ', type: 'groupRect', status: 'unknown', services: [] } })
    expect(buildAddedNode('d', { parent_id: 'z' }, zone, center).position).toEqual({ x: 220, y: 350 })
  })
})
