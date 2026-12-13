import type { InventoryEntry } from '@/types'

/** "3 guests", or "3 guests and 2 bridges" once the network import wired them through bridges. */
export function childrenSummary(children: InventoryEntry[], noun: string): string {
  const bridges = children.filter((c) => (c.type ?? c.suggested_type) === 'switch').length
  const guests = children.length - bridges
  const guestText = `${guests} ${noun}${guests !== 1 ? 's' : ''}`
  if (bridges === 0) return guestText
  const bridgeText = `${bridges} bridge${bridges !== 1 ? 's' : ''}`
  return guests === 0 ? bridgeText : `${guestText} and ${bridgeText}`
}
