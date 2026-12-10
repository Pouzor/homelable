import { describe, it, expect } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useDevicePick } from '../useDevicePick'

type N = { id: string }
type E = { source: string; target: string }

const nodes: N[] = [{ id: 'host' }, { id: 'vm' }, { id: 'lxc' }]
const edges: E[] = [
  { source: 'host', target: 'vm' },
  { source: 'host', target: 'lxc' },
]

const loaded = () => {
  const hook = renderHook(() => useDevicePick<N, E>())
  act(() => hook.result.current.load(nodes, edges))
  return hook
}

describe('useDevicePick', () => {
  it('starts empty', () => {
    const { result } = renderHook(() => useDevicePick<N, E>())
    expect(result.current.devices).toEqual([])
    expect(result.current.checked.size).toBe(0)
  })

  it('ticks every device of a fetch', () => {
    const { result } = loaded()
    expect(result.current.devices).toEqual(nodes)
    expect([...result.current.checked]).toEqual(['host', 'vm', 'lxc'])
  })

  it('toggles one device', () => {
    const { result } = loaded()
    act(() => result.current.toggle('vm'))
    expect(result.current.checked.has('vm')).toBe(false)
    act(() => result.current.toggle('vm'))
    expect(result.current.checked.has('vm')).toBe(true)
  })

  it('clears every tick when all are ticked, and ticks all otherwise', () => {
    const { result } = loaded()
    act(() => result.current.toggleAll())
    expect(result.current.checked.size).toBe(0)
    act(() => result.current.toggle('vm'))
    act(() => result.current.toggleAll())
    expect(result.current.checked.size).toBe(3)
  })

  it('selects the ticked devices and only the edges joining two of them', () => {
    const { result } = loaded()
    act(() => result.current.toggle('lxc'))
    expect(result.current.selection()).toEqual({
      nodes: [{ id: 'host' }, { id: 'vm' }],
      edges: [{ source: 'host', target: 'vm' }],
    })
  })

  it('clear empties the list and the ticks', () => {
    const { result } = loaded()
    act(() => result.current.clear())
    expect(result.current.devices).toEqual([])
    expect(result.current.checked.size).toBe(0)
    expect(result.current.selection()).toEqual({ nodes: [], edges: [] })
  })
})
