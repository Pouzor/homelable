import { useCanvasStore } from '@/stores/canvasStore'
import { useRackStore } from '@/rack/store'
import type { DesignType } from '@/types'

/**
 * Whether the design being left on a switch holds unsaved edits.
 *
 * A save replaces the design's whole node/edge (or rack) set with the tab's
 * copy, so saving a design the tab only looked at would delete anything the MCP
 * server or the API added since the tab loaded it (#638). Only a dirty design is
 * saved on switch. Rack designs live in their own store, with their own flag.
 */
export function outgoingDesignDirty(designType: DesignType): boolean {
  return designType === 'rack'
    ? useRackStore.getState().hasUnsavedChanges
    : useCanvasStore.getState().hasUnsavedChanges
}
