import { describe, it, expect } from 'vitest'
import { deserializeApiNode, serializeNode, type ApiNode } from '../canvasSerializer'
import { buildLegendNode, legendUpdate } from '../canvasNodeFactories'
import { LEGEND_SIZE } from '../legend'
import { makeNode } from '@/test/factories'
import type { LegendConfig } from '@/types'

const CONFIG: LegendConfig = {
  title: 'Key',
  columns: 2,
  entries: [{ kind: 'edge', type: 'wifi', hidden: true }],
  layout: [['node:server'], ['edge:ethernet']],
}

describe('legend nodes', () => {
  it('builds a legend at the given position with the default size', () => {
    const node = buildLegendNode('lg', CONFIG, { x: 10, y: 20 })
    expect(node).toMatchObject({
      id: 'lg',
      type: 'legend',
      position: { x: 10, y: 20 },
      width: LEGEND_SIZE.width,
      height: LEGEND_SIZE.height,
      data: { type: 'legend', label: 'Key', legend: CONFIG },
    })
  })

  it('labels an untitled legend "Legend"', () => {
    expect(buildLegendNode('lg', {}, { x: 0, y: 0 }).data.label).toBe('Legend')
    expect(legendUpdate({ title: '  ' }).label).toBe('Legend')
  })

  it('carries the title into the node label on update', () => {
    expect(legendUpdate(CONFIG)).toEqual({ label: 'Key', legend: CONFIG })
  })

  it('serializes the settings of a legend', () => {
    const node = { ...buildLegendNode('lg', CONFIG, { x: 0, y: 0 }), width: 300, height: 150 }
    const payload = serializeNode(node)
    expect(payload.legend).toEqual(CONFIG)
    expect(payload.type).toBe('legend')
    expect(payload.device_id).toBeNull()
    expect([payload.width, payload.height]).toEqual([300, 150])
  })

  it('sends an empty object for a legend without settings', () => {
    const node = buildLegendNode('lg', {}, { x: 0, y: 0 })
    delete node.data.legend
    expect(serializeNode(node).legend).toEqual({})
  })

  it('sends no legend for any other node', () => {
    expect(serializeNode(makeNode('s', { type: 'server', legend: CONFIG })).legend).toBeNull()
  })

  it('reads the settings and size back', () => {
    const api: ApiNode = {
      id: 'lg', type: 'legend', label: 'Key', pos_x: 5, pos_y: 6, status: 'unknown', services: [],
      legend: CONFIG as Record<string, unknown>, width: 300, height: 150,
    }
    const node = deserializeApiNode(api, new Map())
    expect(node.type).toBe('legend')
    expect(node.data.legend).toEqual(CONFIG)
    expect([node.width, node.height]).toEqual([300, 150])
  })
})
