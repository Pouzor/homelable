import type { NodeStatus } from '@/types'

/** Which theme status token a scan/import run's state is drawn with. */
export function runStatusToken(status: string): NodeStatus {
  switch (status) {
    case 'done': return 'online'
    case 'running': return 'pending'
    case 'error': return 'offline'
    default: return 'unknown'
  }
}

/** The run's dot colour, read from the active theme's status palette. */
export function runStatusColor(status: string, statusColors: Record<NodeStatus, string>): string {
  return statusColors[runStatusToken(status)]
}
