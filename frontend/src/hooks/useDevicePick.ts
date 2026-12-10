import { useCallback, useState } from 'react'

export interface DevicePick<N extends { id: string }, E extends { source: string; target: string }> {
  devices: N[]
  checked: ReadonlySet<string>
  /** Show a fetch result, every device ticked. */
  load: (nodes: N[], edges: E[]) => void
  toggle: (id: string) => void
  /** Tick every device, or none when all already are. */
  toggleAll: () => void
  /** The ticked devices, and only the edges joining two of them. */
  selection: () => { nodes: N[]; edges: E[] }
  clear: () => void
}

/** The fetched-devices pick of the "Inventory + canvas" imports. */
export function useDevicePick<N extends { id: string }, E extends { source: string; target: string }>(): DevicePick<N, E> {
  const [devices, setDevices] = useState<N[]>([])
  const [edges, setEdges] = useState<E[]>([])
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set())

  const load = useCallback((nodes: N[], nextEdges: E[]) => {
    setDevices(nodes)
    setEdges(nextEdges)
    setChecked(new Set(nodes.map((n) => n.id)))
  }, [])

  const toggle = useCallback((id: string) =>
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    }), [])

  const toggleAll = () =>
    setChecked(checked.size === devices.length ? new Set() : new Set(devices.map((d) => d.id)))

  const selection = () => {
    const nodes = devices.filter((d) => checked.has(d.id))
    return { nodes, edges: edges.filter((e) => checked.has(e.source) && checked.has(e.target)) }
  }

  const clear = useCallback(() => load([], []), [load])

  return { devices, checked, load, toggle, toggleAll, selection, clear }
}
