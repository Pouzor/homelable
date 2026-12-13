import { describe, it, expect } from 'vitest'
import { makeEdge, makeNode } from '@/test/factories'
import type { LegendConfig } from '@/types'
import {
  addLegendRow,
  canvasTypesKey,
  changeLegendRowType,
  clampLegendColumns,
  collectCanvasTypes,
  legendRows,
  moveLegendRow,
  parseCanvasTypesKey,
  removeLegendRow,
  resetLegend,
  resolveLegend,
  setLegendColumns,
  setLegendLabel,
  type CanvasTypes,
} from '../legend'

const TYPES: CanvasTypes = { nodeTypes: ['router', 'server'], edgeTypes: ['ethernet', 'wifi'] }

const keys = (config: LegendConfig, types: CanvasTypes = TYPES) =>
  resolveLegend(types, config).columns.map((c) => c.map((r) => r.key))

describe('collectCanvasTypes', () => {
  it('lists each node and link type once, furniture excluded', () => {
    const nodes = [
      makeNode('a', { type: 'server' }),
      makeNode('b', { type: 'server' }),
      makeNode('c', { type: 'router' }),
      makeNode('z', { type: 'groupRect' }),
      makeNode('t', { type: 'text' }),
      makeNode('g', { type: 'group' }),
      makeNode('l', { type: 'legend' }),
    ]
    const edges = [
      makeEdge('e1', 'a', 'c'),
      makeEdge('e2', 'b', 'c', { data: { type: 'wifi' } }),
      { id: 'e3', source: 'a', target: 'b' },
    ]
    expect(collectCanvasTypes(nodes, edges)).toEqual({
      nodeTypes: ['router', 'server'],
      edgeTypes: ['ethernet', 'wifi'],
    })
  })

  it('round-trips through the selector key', () => {
    const nodes = [makeNode('a', { type: 'nas' })]
    const key = canvasTypesKey(nodes, [])
    expect(parseCanvasTypesKey(key)).toEqual({ nodeTypes: ['nas'], edgeTypes: [] })
    expect(parseCanvasTypesKey(canvasTypesKey([], []))).toEqual({ nodeTypes: [], edgeTypes: [] })
  })
})

describe('legendRows', () => {
  it('lists the canvas types: devices first, then links, by label', () => {
    expect(legendRows(TYPES, {}).map((r) => r.key)).toEqual([
      'node:router', 'node:server', 'edge:ethernet', 'edge:wifi',
    ])
  })

  it('uses the type name as the label and flags rows present on the canvas', () => {
    const [router] = legendRows(TYPES, {})
    expect(router).toMatchObject({ label: 'Router', defaultLabel: 'Router', customLabel: '', present: true, pinned: false })
  })

  it('shows nothing automatic when auto is off', () => {
    expect(legendRows(TYPES, { auto: false })).toEqual([])
  })

  it('keeps a pinned row with auto off and when the canvas lacks the type', () => {
    const rows = legendRows(TYPES, { auto: false, entries: [{ kind: 'node', type: 'nas', pinned: true }] })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ key: 'node:nas', label: 'NAS', present: false, pinned: true })
  })

  it('falls back to the raw type for an unknown one', () => {
    const rows = legendRows({ nodeTypes: ['mystery'], edgeTypes: [] }, {})
    expect(rows[0].label).toBe('mystery')
  })
})

describe('resolveLegend', () => {
  it('defaults the title and fills one column', () => {
    const legend = resolveLegend(TYPES, {})
    expect(legend.title).toBe('Legend')
    expect(keys({})).toEqual([['node:router', 'node:server', 'edge:ethernet', 'edge:wifi']])
  })

  it('fills several columns top to bottom, left to right', () => {
    expect(keys({ columns: 2 })).toEqual([
      ['node:router', 'node:server'],
      ['edge:ethernet', 'edge:wifi'],
    ])
    expect(keys({ columns: 3 })).toEqual([
      ['node:router', 'node:server'],
      ['edge:ethernet', 'edge:wifi'],
      [],
    ])
  })

  it('follows a saved layout and skips keys no longer shown', () => {
    const config: LegendConfig = {
      columns: 2,
      layout: [['edge:wifi', 'node:gone'], ['node:server', 'node:router', 'edge:ethernet']],
    }
    expect(keys(config)).toEqual([['edge:wifi'], ['node:server', 'node:router', 'edge:ethernet']])
  })

  it('puts a row the layout does not know into the shortest column', () => {
    const config: LegendConfig = { columns: 2, layout: [['node:router', 'node:server', 'edge:ethernet'], []] }
    expect(keys(config)).toEqual([['node:router', 'node:server', 'edge:ethernet'], ['edge:wifi']])
  })

  it('folds layout columns past the count into the last one', () => {
    const config: LegendConfig = { columns: 1, layout: [['node:router'], ['node:server']] }
    expect(keys(config)[0].slice(0, 2)).toEqual(['node:router', 'node:server'])
  })

  it('trims the title', () => {
    expect(resolveLegend(TYPES, { title: '  Key ' }).title).toBe('Key')
    expect(resolveLegend(TYPES, { title: '   ' }).title).toBe('Legend')
  })
})

describe('clampLegendColumns', () => {
  it('keeps the count within 1..4', () => {
    expect(clampLegendColumns(undefined)).toBe(1)
    expect(clampLegendColumns(0)).toBe(1)
    expect(clampLegendColumns(2.4)).toBe(2)
    expect(clampLegendColumns(9)).toBe(4)
    expect(clampLegendColumns(Number.NaN)).toBe(1)
  })
})

describe('setLegendLabel', () => {
  it('relabels a row', () => {
    const config = setLegendLabel({}, 'node:server', 'Hypervisors')
    expect(legendRows(TYPES, config).find((r) => r.key === 'node:server')).toMatchObject({
      label: 'Hypervisors', customLabel: 'Hypervisors',
    })
  })

  it('keeps the row in place while it is renamed', () => {
    // Regression: rows sorted by the printed label, so each keystroke re-sorted
    // the list, moved the row being edited and dropped the input's focus.
    const config = setLegendLabel({}, 'node:router', 'Zzz edge router')
    expect(legendRows(TYPES, config).map((r) => r.key)).toEqual([
      'node:router', 'node:server', 'edge:ethernet', 'edge:wifi',
    ])
  })

  it('drops the entry when the label is cleared', () => {
    const config = setLegendLabel(setLegendLabel({}, 'node:server', 'X'), 'node:server', '  ')
    expect(config.entries).toEqual([])
  })
})

describe('removeLegendRow', () => {
  it('hides a row whose type is still on the canvas', () => {
    const config = removeLegendRow({}, 'edge:wifi')
    expect(legendRows(TYPES, config).map((r) => r.key)).not.toContain('edge:wifi')
  })

  it('removes a pinned row and its place in the layout', () => {
    let config = addLegendRow({ columns: 1 }, 'node', 'nas')
    config = moveLegendRow(config, TYPES, 'node:nas', 0, 0)
    config = removeLegendRow(config, 'node:nas')
    expect(legendRows(TYPES, config).map((r) => r.key)).not.toContain('node:nas')
    expect(config.layout?.flat()).not.toContain('node:nas')
  })
})

describe('addLegendRow', () => {
  it('adds a type the canvas does not use', () => {
    const config = addLegendRow({}, 'edge', 'fibre')
    expect(legendRows(TYPES, config).map((r) => r.key)).toContain('edge:fibre')
  })

  it('brings back a removed row', () => {
    const config = addLegendRow(removeLegendRow({}, 'node:server'), 'node', 'server')
    expect(legendRows(TYPES, config).map((r) => r.key)).toContain('node:server')
  })

  it('keeps a hand-added row after its type leaves the canvas', () => {
    const config = addLegendRow({}, 'node', 'server')
    const without = { nodeTypes: ['router'], edgeTypes: [] }
    expect(legendRows(without, config).map((r) => r.key)).toEqual(['node:router', 'node:server'])
  })
})

describe('changeLegendRowType', () => {
  it('swaps the type in place, keeping the label and the position', () => {
    let config: LegendConfig = { columns: 2 }
    config = setLegendLabel(config, 'node:server', 'Boxes')
    config = moveLegendRow(config, TYPES, 'node:server', 1, 0)
    config = changeLegendRowType(config, 'node:server', 'nas')

    const rows = legendRows(TYPES, config)
    expect(rows.map((r) => r.key)).not.toContain('node:server')
    expect(rows.find((r) => r.key === 'node:nas')).toMatchObject({ label: 'Boxes', pinned: true })
    expect(keys(config)[1][0]).toBe('node:nas')
  })

  it('is a no-op for the same type', () => {
    const config: LegendConfig = { title: 'X' }
    expect(changeLegendRowType(config, 'node:server', 'server')).toBe(config)
  })
})

describe('moveLegendRow', () => {
  it('moves a row up within its column', () => {
    const config = moveLegendRow({}, TYPES, 'edge:wifi', 0, 0)
    expect(keys(config)).toEqual([['edge:wifi', 'node:router', 'node:server', 'edge:ethernet']])
  })

  it('moves a row down within its column, counting indexes before the move', () => {
    const config = moveLegendRow({}, TYPES, 'node:router', 0, 2)
    expect(keys(config)).toEqual([['node:server', 'node:router', 'edge:ethernet', 'edge:wifi']])
  })

  it('moves a row to the end of another column', () => {
    const config = moveLegendRow({ columns: 2 }, TYPES, 'node:router', 1, 99)
    expect(keys(config)).toEqual([['node:server'], ['edge:ethernet', 'edge:wifi', 'node:router']])
  })

  it('moves a row into an empty column', () => {
    const config = moveLegendRow({ columns: 3 }, TYPES, 'edge:wifi', 2, 0)
    expect(keys(config)[2]).toEqual(['edge:wifi'])
  })

  it('leaves the config alone for an unknown row', () => {
    const config: LegendConfig = { columns: 2 }
    expect(moveLegendRow(config, TYPES, 'node:nas', 0, 0)).toBe(config)
  })
})

describe('setLegendColumns', () => {
  it('refills an unarranged legend', () => {
    const config = setLegendColumns({}, TYPES, 2)
    expect(config.layout).toBeUndefined()
    expect(keys(config)).toHaveLength(2)
  })

  it('keeps an arrangement and folds removed columns into the last', () => {
    let config = moveLegendRow({ columns: 3 }, TYPES, 'edge:wifi', 2, 0)
    config = setLegendColumns(config, TYPES, 2)
    expect(config.columns).toBe(2)
    expect(keys(config)[1]).toContain('edge:wifi')
  })

  it('adds empty columns to an arrangement', () => {
    const arranged = moveLegendRow({ columns: 1 }, TYPES, 'edge:wifi', 0, 0)
    const config = setLegendColumns(arranged, TYPES, 3)
    expect(keys(config)).toEqual([keys(arranged)[0], [], []])
  })
})

describe('resetLegend', () => {
  it('drops every edit but keeps the title and column count', () => {
    let config: LegendConfig = { title: 'Key', columns: 2, auto: false }
    config = addLegendRow(config, 'node', 'nas')
    config = moveLegendRow(config, TYPES, 'node:nas', 1, 0)
    expect(resetLegend(config)).toEqual({ title: 'Key', columns: 2 })
  })
})
