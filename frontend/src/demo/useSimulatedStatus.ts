import { useEffect } from 'react'
import { useCanvasStore } from '@/stores/canvasStore'
import { FLAPPING_DEVICE_ID, isDemoDevice } from './inventory'

const TICK_MS = 5000

/**
 * Stand-in for the status WebSocket: the demo devices answer with a changing
 * response time, and one goes up and down. Devices the visitor adds are left
 * alone, since nothing checks them.
 */
export function simulateStatusTick(tick: number, now: Date = new Date()): void {
  const { nodes, setNodeStatus, setServiceStatuses } = useCanvasStore.getState()
  const demoNodes = nodes.filter((n) => n.data.device_id && isDemoDevice(n.data.device_id))
  demoNodes.forEach((node, i) => {
    const flapping = node.data.device_id === FLAPPING_DEVICE_ID
    const status = flapping ? (tick % 4 < 2 ? 'offline' : 'online') : node.data.status
    if (node.data.services.length > 0 && (status === 'online' || status === 'offline')) {
      setServiceStatuses(node.id, node.data.services.map(({ port, protocol, host }) => ({ port, protocol, host, status })))
    }
    // A few nodes per tick, as real checks are spread out.
    if (flapping ? status !== node.data.status : status === 'online' && i % 4 === tick % 4) {
      setNodeStatus(node.id, {
        status,
        response_time_ms: status === 'online' ? 1 + ((tick * 7 + i * 5) % 18) : undefined,
        last_seen: status === 'online' ? now.toISOString() : node.data.last_seen,
      })
    }
  })
}

export function useSimulatedStatus(): void {
  useEffect(() => {
    let tick = 0
    const id = setInterval(() => simulateStatusTick(tick++), TICK_MS)
    return () => clearInterval(id)
  }, [])
}
