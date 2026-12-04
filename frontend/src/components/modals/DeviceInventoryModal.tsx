import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import {
  Server, Layers,
  Search, RefreshCw, X, CheckCircle2, EyeOff, Trash2, Loader2, ServerCog, LayoutGrid, Table2,
} from 'lucide-react'
import { Dialog, DialogClose, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { scanApi, type BulkRescanSkipReason, type DuplicateNodeConflict, type ScanRunSummary } from '@/api/client'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { useThemeStore } from '@/stores/themeStore'
import { resolveNodeColors } from '@/utils/nodeColors'
import { NODE_TYPE_DEFAULT_ICONS } from '@/utils/nodeIcons'
import { toast } from 'sonner'
import { InventoryDeviceModal, type InventoryEntry } from '@/components/modals/InventoryDeviceModal'
import type { ServiceInfo } from '@/types'
import { deviceLabel, deviceType, nextSort, sortDevices, type InventorySort, type InventorySortKey } from '@/utils/inventorySort'
import { badgeStyle } from '@/utils/badgeColor'
import { InventoryTable } from './InventoryTable'
import { applyAutoEdges, type AutoEdge } from '@/utils/autoEdges'
import { buildZigbeeProperties, isZigbeeType } from '@/utils/zigbeeProperties'
import { buildZwaveProperties, isZwaveType } from '@/utils/zwaveProperties'
import { buildMacProperty } from '@/utils/macProperty'
import { formatRelative, formatTimestamp } from '@/utils/timeFormat'
import { getCenteredPosition } from '@/utils/viewportCenter'
import { sourceBuckets, orderedSources, isRackDevice, SOURCE_META, type SourceBucket } from '@/utils/deviceSources'
import { isRackable } from '@/utils/rackable'
import { isTypingTarget } from '@/utils/keyboard'
import { ProxmoxApproveModal, type ProxmoxApproveChoice, type GuestHostSource } from '@/components/modals/ProxmoxApproveModal'
import { MergeDevicesModal } from '@/components/modals/MergeDevicesModal'
import { DeepScanModal } from '@/components/modals/DeepScanModal'
import { countPorts } from '@/utils/portSpec'
import { deviceFactsToNodeData } from '@/utils/deviceFacts'
import { layoutProxmoxContainers, measureProxmoxContainers } from '@/utils/proxmoxContainerLayout'

interface DeviceInventoryModalProps {
  open: boolean
  onClose: () => void
  highlightId?: string
  initialStatus?: 'pending' | 'hidden'
  /** Getting Started tour: render these canned devices and skip the backend fetch. */
  demoDevices?: InventoryEntry[]
  /**
   * Picker mode. Clicking a card hands the device back instead of opening its
   * detail modal, so another feature (the rack canvas) can reuse this list —
   * search, filters, badges and all — rather than reimplementing a `<select>`.
   */
  onPick?: (device: InventoryEntry) => void
  /** Start with the Rackable filter on (what the rack picker wants). */
  initialRackableOnly?: boolean
  /**
   * Opens the Documentation section on a device, from its detail modal. The
   * list closes on the way out — Documentation is a whole view behind these
   * dialogs, not something to read under them.
   */
  onOpenDocumentation?: (deviceId: string, label: string) => void
}

const PORT_COLORS: Record<number, string> = {
  22: '#a855f7',   // SSH purple
  80: '#00d4ff',   // HTTP cyan
  443: '#39d353',  // HTTPS green
  53: '#e3b341',   // DNS amber
  3306: '#a855f7', // MySQL
  5432: '#a855f7', // Postgres
  6379: '#f85149', // Redis
  9090: '#e3b341', // Prometheus
  3000: '#00d4ff', // Grafana/dev
  8080: '#00d4ff',
  8443: '#39d353',
}

const CATEGORY_COLORS: Record<string, string> = {
  hypervisor: '#ff6e00',
  nas: '#39d353',
  automation: '#a855f7',
  containers: '#00d4ff',
  network: '#39d353',
  security: '#f85149',
  monitoring: '#e3b341',
  database: '#a855f7',
  web: '#00d4ff',
  media: '#ff6e00',
  iot: '#e3b341',
}

function serviceColor(port: number | null | undefined, category?: string | null): string {
  if (port != null && PORT_COLORS[port]) return PORT_COLORS[port]
  if (category && CATEGORY_COLORS[category.toLowerCase()]) return CATEGORY_COLORS[category.toLowerCase()]
  return '#8b949e'
}

type SourceFilter = 'all' | SourceBucket
type StatusFilter = 'pending' | 'hidden'

/** Card grid or sortable table — remembered per browser. */
type InventoryView = 'grid' | 'table'
export const INVENTORY_VIEW_STORAGE_KEY = 'homelable.inventoryView'

function readView(): InventoryView {
  try {
    return localStorage.getItem(INVENTORY_VIEW_STORAGE_KEY) === 'table' ? 'table' : 'grid'
  } catch {
    return 'grid'
  }
}

const SKIP_WORDING: Record<BulkRescanSkipReason, string> = {
  not_found: 'not in the inventory',
  hidden: 'hidden',
  no_ip: 'without an IP address',
  already_scanning: 'already being scanned',
}

/** What a bulk deep scan left out, counted by reason: "2 without an IP address". */
function describeSkipped(reasons: BulkRescanSkipReason[]): string {
  const counts = new Map<BulkRescanSkipReason, number>()
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
  return [...counts].map(([reason, n]) => `${n} ${SKIP_WORDING[reason]}`).join(', ')
}

/** The import whose host -> guest links this device heads, if any. */
function guestHostSource(d: InventoryEntry): GuestHostSource | null {
  const type = deviceType(d)
  if (type === 'proxmox') return 'proxmox'
  if (type === 'docker_host' && sourceBuckets(d).has('unraid')) return 'unraid'
  return null
}

// Pull the duplicate-conflict payload out of a 409 approve response, if that's
// what the error is. Anything else (network, 500, non-duplicate 409) → null.
function extractDuplicateConflict(err: unknown): DuplicateNodeConflict | null {
  const detail = (err as { response?: { status?: number; data?: { detail?: unknown } } })?.response
  if (detail?.status !== 409) return null
  const body = detail.data?.detail
  if (body && typeof body === 'object' && (body as DuplicateNodeConflict).duplicate) {
    return body as DuplicateNodeConflict
  }
  return null
}

/**
 * The canvas node an inventory row becomes. Shared by every path that places a
 * device (single approve, bulk approve, the Proxmox host + guests flow) so they
 * cannot drift on labels, properties or the wireless status shortcut.
 */
function inventoryNodeData(d: InventoryEntry) {
  const type = deviceType(d) ?? 'generic'
  const zwave = isZwaveType(type)
  const wireless = isZigbeeType(type) || zwave
  return {
    type,
    data: {
      label: deviceLabel(d),
      type,
      // The row this card draws. Without it the next canvas save would re-match
      // the node by ip/mac, which a Zigbee or Z-Wave device does not have, and
      // mint a stray row instead.
      device_id: d.id,
      ip: d.ip ?? undefined,
      mac: d.mac ?? undefined,
      hostname: d.hostname ?? undefined,
      status: wireless ? ('online' as const) : ('unknown' as const),
      services: (d.services ?? []) as ServiceInfo[],
      properties: zwave
        ? buildZwaveProperties(d)
        : isZigbeeType(type)
          ? buildZigbeeProperties(d)
          : [...(d.properties ?? []), ...buildMacProperty(d.mac)],
    },
  }
}

function injectAutoEdges(edges: AutoEdge[] | undefined) {
  if (!edges || edges.length === 0) return
  useCanvasStore.setState((state) => ({
    ...applyAutoEdges(state.nodes, state.edges, edges),
    hasUnsavedChanges: true,
  }))
}

export function DeviceInventoryModal({ open, onClose, highlightId, initialStatus = 'pending', demoDevices, onPick, initialRackableOnly = false, onOpenDocumentation }: DeviceInventoryModalProps) {
  const [devices, setDevices] = useState<InventoryEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [selected, setSelected] = useState<InventoryEntry | null>(null)
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [search, setSearch] = useState('')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [typeFilter, setTypeFilter] = useState<string>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(initialStatus)
  // Inventory shows on-canvas devices by default; toggle off to hide them.
  const [showOnCanvas, setShowOnCanvas] = useState(true)
  // Optionally restrict to devices that have at least one detected service.
  const [withServicesOnly, setWithServicesOnly] = useState(false)
  // Hardware only — what a rack can hold. On by default when the rack canvas
  // opens the inventory to pick a mount.
  const [rackableOnly, setRackableOnly] = useState(initialRackableOnly)
  const { addNode, scanEventTs } = useCanvasStore()
  const setSelectedNode = useCanvasStore((s) => s.setSelectedNode)
  const activeDesignId = useDesignStore((s) => s.activeDesignId)
  const highlightRef = useRef<HTMLButtonElement>(null)
  const highlightRowRef = useRef<HTMLTableRowElement>(null)
  const [view, setViewState] = useState<InventoryView>(readView)
  const [sort, setSort] = useState<InventorySort>({ key: 'name', dir: 'asc' })
  const setView = (v: InventoryView) => {
    setViewState(v)
    try { localStorage.setItem(INVENTORY_VIEW_STORAGE_KEY, v) } catch { /* storage blocked: session-only */ }
  }
  const handleSort = (key: InventorySortKey) => setSort((cur) => nextSort(cur, key))
  // Set when a single approve is refused because the same host is already on
  // this design — the user decides: link to the existing node or duplicate.
  const [dupPrompt, setDupPrompt] = useState<{ device: InventoryEntry; conflict: DuplicateNodeConflict } | null>(null)
  // Set when a Proxmox host with guests is about to be placed — the user picks
  // whether the guests come along, and nested or linked.
  const [proxmoxPrompt, setProxmoxPrompt] = useState<{ host: InventoryEntry; children: InventoryEntry[]; source: GuestHostSource } | null>(null)
  // Set when the user asks to merge the selected rows — they pick the survivor.
  const [mergePrompt, setMergePrompt] = useState<InventoryEntry[] | null>(null)
  const [merging, setMerging] = useState(false)
  // The port-range dialog of a bulk deep scan, then the run it started and the
  // devices that run sweeps, until it ends.
  const [deepScanOpen, setDeepScanOpen] = useState(false)
  const [bulkScan, setBulkScan] = useState<{ runId: string; deviceIds: string[] } | null>(null)
  const [bulkScanStarting, setBulkScanStarting] = useState(false)

  const load = useCallback(async () => {
    // Tour/demo mode: show injected devices, never touch the backend.
    if (demoDevices) { setDevices(statusFilter === 'pending' ? demoDevices : []); return }
    setLoading(true)
    try {
      const res = statusFilter === 'pending' ? await scanApi.pending() : await scanApi.hidden()
      setDevices(res.data)
    } catch {
      toast.error(`Failed to load ${statusFilter} devices`)
    } finally {
      setLoading(false)
    }
  }, [statusFilter, demoDevices])

  useEffect(() => { if (open) load() }, [open, load])
  useEffect(() => { if (open && scanEventTs > 0) load() }, [scanEventTs, open, load])

  // Reset transient state when reopening
  useEffect(() => {
    if (!open) {
      setSelectMode(false)
      setSelectedIds(new Set())
      setSearch('')
    } else {
      setStatusFilter(initialStatus)
      // Reopening from the rack picker must re-arm the filter even if the user
      // turned it off during the previous visit.
      setRackableOnly(initialRackableOnly)
    }
  }, [open, initialStatus, initialRackableOnly])

  const distinctTypes = useMemo(() => {
    const set = new Set<string>()
    devices.forEach((d) => { const t = deviceType(d); if (t) set.add(t) })
    return [...set].sort()
  }, [devices])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return devices.filter((d) => {
      if (sourceFilter !== 'all' && !sourceBuckets(d).has(sourceFilter)) return false
      if (typeFilter !== 'all' && deviceType(d) !== typeFilter) return false
      // Inventory-only: optionally hide devices already placed on a canvas.
      if (statusFilter === 'pending' && !showOnCanvas && (d.canvas_count ?? 0) > 0) return false
      if (withServicesOnly && (d.services?.length ?? 0) === 0) return false
      if (rackableOnly && !isRackable(d)) return false
      if (q) {
        const hay = [
          d.label, d.friendly_name, d.hostname, deviceType(d), d.ip, d.mac, d.ieee_address, d.vendor, d.model,
          ...d.services.map((s) => s.service_name),
        ].filter(Boolean).join(' ').toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [devices, search, sourceFilter, typeFilter, statusFilter, showOnCanvas, withServicesOnly, rackableOnly])

  // The device a caller asked for, opened once. Scrolling the card into view
  // was never the whole request — "open in inventory" means show me that
  // device, so its detail modal comes up with it. Remembering which id was
  // already honoured keeps a later filter change from reopening a modal the
  // user closed, and picker mode is left alone: it wants a device back, not a
  // second dialog on top.
  const openedHighlight = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!open) {
      openedHighlight.current = undefined
      return
    }
    if (!highlightId || loading) return
    if (!onPick && openedHighlight.current !== highlightId) {
      const device = devices.find((d) => d.id === highlightId)
      if (device) {
        openedHighlight.current = highlightId
        setSelected(device)
      }
    }
    // Last, so a browser without it cannot cost the caller the detail modal.
    ;(highlightRef.current ?? highlightRowRef.current)?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
  }, [devices, highlightId, loading, onPick, open, filtered, view])

  // The table orders by its column; the grid keeps the server order.
  const sorted = useMemo(() => (view === 'table' ? sortDevices(filtered, sort) : filtered), [view, filtered, sort])

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  const handleCardClick = (d: InventoryEntry) => {
    // Picker mode wins over everything else: the caller opened this list to get
    // one device back, not to approve or hide anything.
    if (onPick) { onPick(d); return }
    if (selectMode) { toggleSelect(d.id); return }
    if (statusFilter === 'hidden') { handleRestore(d); return }
    setSelected(d)
  }

  const handleRestore = async (device: InventoryEntry) => {
    try {
      await scanApi.restore(device.id)
      setDevices((prev) => prev.filter((d) => d.id !== device.id))
      toast.success(`Restored ${deviceLabel(device)}`)
    } catch {
      toast.error('Failed to restore device')
    }
  }

  const handleBulkRestore = async () => {
    const ids = [...selectedIds]
    if (ids.length === 0) return
    try {
      const res = await scanApi.bulkRestore(ids)
      setDevices((prev) => prev.filter((d) => !ids.includes(d.id)))
      setSelectedIds(new Set())
      toast.success(`Restored ${res.data.restored} device${res.data.restored !== 1 ? 's' : ''}`)
    } catch {
      toast.error('Failed to bulk restore devices')
    }
  }

  const enterSelectMode = () => {
    setSelectMode(true)
  }

  const exitSelectMode = () => {
    setSelectMode(false)
    setSelectedIds(new Set())
  }

  const selectAllVisible = () => {
    setSelectedIds(new Set(filtered.map((d) => d.id)))
  }

  const handleClearAll = async () => {
    const targets = filtered
    if (targets.length === 0) return
    const filtersActive = targets.length !== devices.length
    try {
      if (filtersActive) {
        const results = await Promise.allSettled(targets.map((d) => scanApi.ignore(d.id)))
        const failed = results.filter((r) => r.status === 'rejected').length
        const removedIds = new Set(
          targets.filter((_, i) => results[i].status === 'fulfilled').map((d) => d.id)
        )
        setDevices((prev) => prev.filter((d) => !removedIds.has(d.id)))
        setSelectedIds(new Set())
        if (failed > 0) toast.error(`Removed ${removedIds.size}, ${failed} failed`)
        else toast.success(`Removed ${removedIds.size} device${removedIds.size !== 1 ? 's' : ''}`)
      } else {
        // Clears only pending rows server-side; approved/on-canvas devices stay,
        // so reload rather than blanking the whole inventory.
        await scanApi.clearPending()
        setSelectedIds(new Set())
        await load()
        toast.success('Pending devices cleared')
      }
    } catch {
      toast.error('Failed to clear pending devices')
    }
  }

  // force=true is sent only after the user confirms they want a duplicate node
  // on this design (the backend otherwise 409s to let us ask).
  const approveDevice = async (device: InventoryEntry, force = false) => {
    // Rack gear documents a mount, not a host: it stays out of logical canvases.
    // The backend refuses it too — this is the friendly half of the guard.
    if (isRackDevice(device)) {
      toast.error('Rack devices belong to a rack canvas, not a logical one')
      return
    }
    const fallbackLabel = deviceLabel(device)
    const type = deviceType(device) ?? 'generic'
    const zwave = isZwaveType(type)
    const wireless = isZigbeeType(type) || zwave
    const properties = zwave
      ? buildZwaveProperties(device)
      : isZigbeeType(type)
        ? buildZigbeeProperties(device)
        : [...(device.properties ?? []), ...buildMacProperty(device.mac)]
    const nodeData = {
      label: fallbackLabel,
      type,
      ip: device.ip ?? undefined,
      mac: device.mac ?? undefined,
      hostname: device.hostname ?? undefined,
      status: wireless ? 'online' : 'unknown',
      services: (device.services ?? []) as ServiceInfo[],
      properties,
      // Approve onto the design the user is viewing, not the first design.
      design_id: activeDesignId ?? undefined,
    }
    try {
      const res = await scanApi.approve(device.id, { ...nodeData, force })
      const nodeId = res.data.node_id
      addNode({
        id: nodeId,
        type: nodeData.type,
        position: getCenteredPosition(),
        data: {
          ...nodeData,
          device_id: device.id,
          status: wireless ? ('online' as const) : ('unknown' as const),
        },
      })
      injectAutoEdges(res.data.edges)
      const extra = res.data.edges_created > 0 ? ` (+${res.data.edges_created} link${res.data.edges_created !== 1 ? 's' : ''})` : ''
      toast.success(`Put ${nodeData.label} in the canvas${extra}`)
      // Keep the row (now on-canvas, shown with an "In N canvas" badge); reload
      // for a fresh canvas_count rather than dropping it until reopen.
      setSelected(null)
      setDupPrompt(null)
      await load()
    } catch (err) {
      const conflict = extractDuplicateConflict(err)
      // Only ask on the first (non-forced) attempt; a forced retry that still
      // fails is a real error.
      if (conflict && !force) {
        // Close the device-detail modal first: two Base UI dialogs open at once
        // trap focus on the underlying one and the prompt never shows.
        setSelected(null)
        setDupPrompt({ device, conflict })
        return
      }
      toast.error('Failed to approve device')
    }
  }

  // A Proxmox host or an Unraid server is rarely wanted on its own: ask about
  // its guests first. Anything else - and a host with no guests in the
  // inventory - goes straight through the normal single-device approve.
  const handleApprove = (device: InventoryEntry) => {
    const source = guestHostSource(device)
    if (source) { void promptProxmoxChildren(device, source); return }
    return approveDevice(device, false)
  }

  const promptProxmoxChildren = async (device: InventoryEntry, source: GuestHostSource) => {
    let guests: InventoryEntry[] = []
    try {
      guests = (await scanApi.proxmoxChildren(device.id)).data
    } catch {
      // No link data (or the call failed): fall back to placing the host alone.
      guests = []
    }
    if (guests.length === 0) { await approveDevice(device, false); return }
    // Close the device-detail modal first: two Base UI dialogs open at once trap
    // focus on the underlying one and the prompt never shows.
    setSelected(null)
    setProxmoxPrompt({ host: device, children: guests, source })
  }

  const handleProxmoxConfirm = async ({ childIds, mode }: ProxmoxApproveChoice) => {
    const prompt = proxmoxPrompt
    if (!prompt) return
    setProxmoxPrompt(null)
    if (childIds.length === 0) { await approveDevice(prompt.host, false); return }

    const wanted = new Set(childIds)
    const guests = prompt.children.filter((c) => wanted.has(c.id))
    try {
      const res = await scanApi.bulkApprove([prompt.host.id, ...guests.map((g) => g.id)], activeDesignId)
      const deviceToNode: Record<string, string> = {}
      res.data.device_ids.forEach((did, i) => { deviceToNode[did] = res.data.node_ids[i] })

      const hostNodeId = deviceToNode[prompt.host.id]
      const placedGuests = guests.filter((g) => deviceToNode[g.id])
      const guestNodeIds = placedGuests.map((g) => deviceToNode[g.id])

      // The host was skipped (already on this canvas): there is no container to
      // nest into, so drop the guests in a plain grid instead.
      const nested = mode === 'container' && !!hostNodeId
      const hostIds = hostNodeId ? [hostNodeId] : []
      const childrenByHost: Record<string, string[]> = hostNodeId
        ? { [hostNodeId]: nested ? guestNodeIds : [] }
        : {}
      const loose = nested ? [] : guestNodeIds
      const measured = measureProxmoxContainers(hostIds, childrenByHost, loose.length)
      const origin = getCenteredPosition(measured.width, measured.height)
      const { positions, hostSizes } = layoutProxmoxContainers(hostIds, childrenByHost, loose, origin)

      if (hostNodeId) {
        const { type, data } = inventoryNodeData(prompt.host)
        const size = hostSizes[hostNodeId]
        addNode({
          id: hostNodeId,
          type,
          position: positions[hostNodeId],
          ...(nested && size ? { width: size.width, height: size.height } : {}),
          data: { ...data, ...(nested ? { container_mode: true } : {}) },
        })
      }
      // Hosts are added first above — addNode resolves `parent_id` against what
      // is already in the store.
      placedGuests.forEach((g) => {
        const nodeId = deviceToNode[g.id]
        const { type, data } = inventoryNodeData(g)
        addNode({
          id: nodeId,
          type,
          position: positions[nodeId] ?? getCenteredPosition(),
          data: { ...data, ...(nested && hostNodeId ? { parent_id: hostNodeId } : {}) },
        })
      })
      // A nested guest needs no edge back to its host — being inside the box
      // already says it runs there, and the edge only loops out and back in.
      const nestedIds = new Set(nested ? guestNodeIds : [])
      injectAutoEdges(res.data.edges.filter((e) => !(
        (e.source === hostNodeId && nestedIds.has(e.target))
        || (e.target === hostNodeId && nestedIds.has(e.source))
      )))
      setSelected(null)
      await load()
      toast.success(
        `Added ${res.data.approved} device${res.data.approved !== 1 ? 's' : ''}` +
        (nested ? ' (nested in the host)' : ''),
      )
      const dupes = res.data.skipped_devices ?? []
      if (dupes.length > 0) {
        const names = dupes.slice(0, 3).map((d) => d.label).join(', ')
        const more = dupes.length > 3 ? ` +${dupes.length - 3} more` : ''
        toast.info(`${dupes.length} already on this canvas, skipped: ${names}${more}`)
      }
    } catch {
      toast.error(`Failed to add the ${prompt.source === 'unraid' ? 'Unraid server' : 'Proxmox host'} to the canvas`)
    }
  }

  const goToExistingNode = (nodeId: string) => {
    setSelectedNode(nodeId)
    setDupPrompt(null)
    setSelected(null)
    onClose()
  }

  const handleHide = async (device: InventoryEntry) => {
    try {
      await scanApi.hide(device.id)
      setDevices((prev) => prev.filter((d) => d.id !== device.id))
      setSelected(null)
      toast.success('Device hidden')
    } catch {
      toast.error('Failed to hide device')
    }
  }

  const handleIgnore = async (device: InventoryEntry) => {
    try {
      await scanApi.ignore(device.id)
      setDevices((prev) => prev.filter((d) => d.id !== device.id))
      setSelected(null)
    } catch {
      toast.error('Failed to remove device')
    }
  }

  const handleBulkApprove = async () => {
    const rackIds = new Set(devices.filter(isRackDevice).map((d) => d.id))
    const ids = [...selectedIds].filter((id) => !rackIds.has(id))
    const skippedRack = selectedIds.size - ids.length
    if (skippedRack > 0) {
      toast.error(
        `${skippedRack} rack device${skippedRack > 1 ? 's' : ''} skipped — they belong to a rack canvas`,
      )
    }
    if (ids.length === 0) return
    try {
      const res = await scanApi.bulkApprove(ids, activeDesignId)
      const deviceToNode: Record<string, string> = {}
      res.data.device_ids.forEach((did, i) => { deviceToNode[did] = res.data.node_ids[i] })
      const approvedDevices = devices.filter((d) => ids.includes(d.id))
      const cols = Math.min(4, approvedDevices.length)
      const rows = Math.ceil(approvedDevices.length / 4)
      const origin = getCenteredPosition(cols * 160, rows * 100)
      approvedDevices.forEach((d, i) => {
        const nodeId = deviceToNode[d.id]
        if (!nodeId) return
        const { type, data } = inventoryNodeData(d)
        addNode({
          id: nodeId,
          type,
          position: { x: origin.x + (i % 4) * 160, y: origin.y + Math.floor(i / 4) * 100 },
          data,
        })
      })
      injectAutoEdges(res.data.edges)
      // Don't strip approved rows locally: the inventory keeps them with an
      // "In N canvas" badge (that's what showOnCanvas toggles). Reload so they
      // reappear with a fresh canvas_count instead of vanishing until reopen.
      setSelectedIds(new Set())
      await load()
      const linkExtra = res.data.edges_created > 0 ? ` (+${res.data.edges_created} link${res.data.edges_created !== 1 ? 's' : ''})` : ''
      toast.success(`Put ${res.data.approved} device${res.data.approved !== 1 ? 's' : ''} in the canvas${linkExtra}`)
      // Bulk can't prompt per-device, so report the ones already on this canvas
      // (skipped as duplicates) instead of silently dropping them.
      const dupes = res.data.skipped_devices ?? []
      if (dupes.length > 0) {
        const names = dupes.slice(0, 3).map((d) => d.label).join(', ')
        const more = dupes.length > 3 ? ` +${dupes.length - 3} more` : ''
        toast.info(
          `${dupes.length} already on this canvas, skipped: ${names}${more}`,
          { description: 'Matched an existing node by IP/MAC/IEEE on this design.' },
        )
      }
    } catch {
      toast.error('Failed to bulk approve devices')
    }
  }

  const handleMerge = async (winnerId: string) => {
    const ids = (mergePrompt ?? []).map((d) => d.id).filter((id) => id !== winnerId)
    if (ids.length === 0) return
    setMerging(true)
    try {
      await scanApi.merge(winnerId, ids)
      setMergePrompt(null)
      setSelectedIds(new Set())
      // Reload rather than patch: a merge moves canvas links around, so
      // `canvas_count` on the survivor is only right coming from the server.
      await load()
      toast.success(`Merged ${ids.length + 1} devices into one`, {
        description: 'Facts, canvas nodes, rack mounts and documents were kept.',
      })
    } catch {
      toast.error('Failed to merge devices')
    } finally {
      setMerging(false)
    }
  }

  const handleBulkHide = async () => {
    const ids = [...selectedIds]
    if (ids.length === 0) return
    try {
      const res = await scanApi.bulkHide(ids)
      setDevices((prev) => prev.filter((d) => !ids.includes(d.id)))
      setSelectedIds(new Set())
      toast.success(`Hidden ${res.data.hidden} device${res.data.hidden !== 1 ? 's' : ''}`)
    } catch {
      toast.error('Failed to bulk hide devices')
    }
  }

  const handleBulkDeepScan = async (ports: string) => {
    const ids = [...selectedIds]
    if (ids.length === 0 || bulkScan || bulkScanStarting) return
    setBulkScanStarting(true)
    try {
      // Every selected id goes up: the backend says which ones it can scan,
      // so the reasons a device is left out are worded in one place.
      const { data } = await scanApi.bulkRescan(ids, { ports })
      setBulkScan({ runId: data.run.id, deviceIds: data.queued })
      setSelectedIds(new Set())
      const n = data.queued.length
      toast.info(
        `Deep scan started — ${n} device${n !== 1 ? 's' : ''}, ${countPorts(ports).toLocaleString('en-US')} ports each`,
        { description: 'Devices are scanned one at a time — follow the run in Scan History.' },
      )
      if (data.skipped.length > 0) {
        toast.warning(
          `${data.skipped.length} skipped — ${describeSkipped(data.skipped.map((s) => s.reason))}`,
        )
      }
    } catch (err) {
      const detail = (err as { response?: { data?: { detail?: string } } }).response?.data?.detail
      toast.error(detail ?? 'Could not start the deep scan')
    } finally {
      setBulkScanStarting(false)
    }
  }

  const handleStopBulkScan = async () => {
    if (!bulkScan) return
    try {
      await scanApi.stop(bulkScan.runId)
    } catch {
      toast.error('Could not stop the scan')
    }
  }

  // Wait on a running bulk deep scan; it takes minutes per device, so the run
  // is polled. Keyed on the run alone, not on `open`: the dialog stays mounted
  // while closed, so the result still reaches the canvas and a toast.
  useEffect(() => {
    if (!bulkScan) return
    let stopped = false
    let settled = false
    const timer = window.setInterval(async () => {
      if (settled) return
      try {
        const { data: run } = await scanApi.run(bulkScan.runId)
        if (stopped || settled || run.status === 'running') return
        settled = true
        window.clearInterval(timer)
        try {
          await reportBulkScan(run, bulkScan.deviceIds)
        } finally {
          if (!stopped) setBulkScan(null)
        }
      } catch {
        // Transient failure: keep polling, the run is still on the server.
      }
    }, 3000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [bulkScan])

  // Keyboard shortcuts: 's' select-mode, 'a' select-all-visible, Esc clears selection or closes, '/' focuses search
  const searchRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    if (!open) return
    const handler = (e: KeyboardEvent) => {
      // The deep-scan dialog owns the keyboard while it is up: Enter on its
      // Start button must not also approve the selection, nor Escape clear it.
      if (deepScanOpen) return
      const inField = isTypingTarget(e)
      if (e.key === 'Escape') {
        if (selectMode && selectedIds.size > 0) { e.preventDefault(); setSelectedIds(new Set()) }
        return
      }
      if (inField) return
      if (e.key === '/') { e.preventDefault(); searchRef.current?.focus() }
      // Bulk actions are meaningless in picker mode — the card click returns a
      // device, so select mode must stay unreachable from the keyboard too.
      else if (onPick) return
      else if (e.key.toLowerCase() === 's') { e.preventDefault(); if (selectMode) exitSelectMode(); else enterSelectMode() }
      else if (e.key.toLowerCase() === 'a' && selectMode) { e.preventDefault(); selectAllVisible() }
      else if (e.key === 'Enter' && selectMode && selectedIds.size > 0) {
        // Enter confirms the bulk action for the current view: approving
        // hidden devices would be wrong — they restore.
        e.preventDefault()
        if (statusFilter === 'hidden') handleBulkRestore()
        else handleBulkApprove()
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
    // statusFilter is included so Enter dispatches the correct bulk action
    // (approve vs restore) even if the device list doesn't change on switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectMode, selectedIds, filtered, statusFilter, onPick, deepScanOpen])

  return (
    <>
      <Dialog open={open} onOpenChange={(v) => { if (!v) onClose() }}>
        <DialogContent
          showCloseButton={false}
          className="!max-w-none w-[95vw] h-[90vh] p-0 flex flex-col gap-0 bg-background border-border"
        >
          <DialogHeader className="px-4 py-3 border-b border-border shrink-0">
            <div className="flex items-center justify-between gap-3">
              <DialogTitle className="text-base font-semibold flex items-center gap-2">
                {onPick ? 'Pick a Device' : statusFilter === 'pending' ? 'Device Inventory' : 'Hidden Devices'}
                <span className="text-muted-foreground font-normal text-xs">
                  ({filtered.length}{filtered.length !== devices.length && ` of ${devices.length}`})
                </span>
              </DialogTitle>
              <div className="flex items-center gap-1">
                <div className="flex rounded border border-border overflow-hidden text-xs" role="group" aria-label="View">
                  <button
                    onClick={() => setView('grid')}
                    aria-pressed={view === 'grid'}
                    title="Card view"
                    className={`px-2 py-1.5 transition-colors ${view === 'grid' ? 'bg-primary/20 text-primary' : 'bg-background text-muted-foreground hover:text-foreground'}`}
                  >
                    <LayoutGrid size={12} />
                  </button>
                  <button
                    onClick={() => setView('table')}
                    aria-pressed={view === 'table'}
                    title="Table view (sortable)"
                    className={`px-2 py-1.5 transition-colors border-l border-border ${view === 'table' ? 'bg-primary/20 text-primary' : 'bg-background text-muted-foreground hover:text-foreground'}`}
                  >
                    <Table2 size={12} />
                  </button>
                </div>
                {!onPick && (
                <button
                  onClick={() => selectMode ? exitSelectMode() : enterSelectMode()}
                  className={`text-xs px-2.5 py-1.5 rounded border transition-colors ${selectMode ? 'bg-primary/20 text-primary border-primary/50' : 'bg-background text-muted-foreground border-border hover:text-foreground'}`}
                  title="Toggle select mode (s)"
                >
                  {selectMode ? 'Exit select' : 'Select mode'}
                </button>
                )}
                <div className="w-px h-5 bg-border mx-1" aria-hidden="true" data-testid="inventory-header-separator" />
                <button onClick={load} className="text-muted-foreground hover:text-foreground p-1.5 rounded transition-colors" title="Refresh">
                  <RefreshCw size={14} />
                </button>
                {/* Never offer a destructive bulk clear from a picker. */}
                {!onPick && statusFilter === 'pending' && devices.length > 0 && (
                  <button
                    onClick={handleClearAll}
                    className="text-muted-foreground hover:text-destructive p-1.5 rounded transition-colors"
                    title={filtered.length !== devices.length ? `Remove ${filtered.length} filtered` : 'Clear all pending'}
                  >
                    <Trash2 size={14} />
                  </button>
                )}
                {/* Route the close X through Base UI's DialogClose (same path as
                    outside-click) instead of a raw onClick — the latter's synthetic
                    click was being dropped on Firefox/Windows. */}
                <DialogClose
                  render={
                    <button
                      className="text-muted-foreground hover:text-foreground p-1.5 rounded transition-colors"
                      aria-label="Close"
                    />
                  }
                >
                  <X size={14} />
                </DialogClose>
              </div>
            </div>
          </DialogHeader>

          {/* Toolbar */}
          <div className="px-4 py-2 border-b border-border bg-popover shrink-0 flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[200px] max-w-md">
              <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                ref={searchRef}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search name, IP, MAC, IEEE, service…"
                className="w-full text-xs bg-background border border-border rounded px-7 py-1.5 outline-none focus:border-primary/50"
              />
            </div>
            <div className="flex rounded border border-border overflow-hidden text-xs" role="group" aria-label="Source filter">
              <button
                onClick={() => setSourceFilter('all')}
                className={`px-2.5 py-1.5 transition-colors ${sourceFilter === 'all' ? 'bg-primary/20 text-primary' : 'bg-background text-muted-foreground hover:text-foreground'}`}
              >
                All
              </button>
              <button
                onClick={() => setSourceFilter('ip')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'ip' ? 'bg-[#a855f7]/20 text-[#a855f7]' : 'bg-background text-muted-foreground hover:text-foreground'}`}
              >
                IP scan
              </button>
              <button
                onClick={() => setSourceFilter('zigbee')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'zigbee' ? 'bg-primary/20 text-primary' : 'bg-background text-muted-foreground hover:text-foreground'}`}
              >
                Zigbee
              </button>
              <button
                onClick={() => setSourceFilter('zwave')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'zwave' ? 'bg-[#ff6e00]/20 text-[#ff6e00]' : 'bg-background text-muted-foreground hover:text-foreground'}`}
              >
                Z-Wave
              </button>
              <button
                onClick={() => setSourceFilter('proxmox')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'proxmox' ? 'bg-[#e57000]/20 text-[#e57000]' : 'bg-background text-muted-foreground hover:text-foreground'}`}
              >
                Proxmox
              </button>
              <button
                onClick={() => setSourceFilter('unraid')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'unraid' ? 'bg-[#e22828]/20 text-[#e22828]' : 'bg-background text-muted-foreground hover:text-foreground'}`}
                title="Imported from an Unraid server - Docker containers"
              >
                Unraid
              </button>
              <button
                onClick={() => setSourceFilter('unifi')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'unifi' ? 'bg-[#0559c9]/20 text-[#0559c9]' : 'bg-background text-muted-foreground hover:text-foreground'}`}
                title="Imported from a UniFi controller — gear and clients"
              >
                UniFi
              </button>
              <button
                onClick={() => setSourceFilter('rack')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'rack' ? 'bg-success/20 text-success' : 'bg-background text-muted-foreground hover:text-foreground'}`}
                title="Gear created from a rack canvas"
              >
                Rack devices
              </button>
              <button
                onClick={() => setSourceFilter('canvas')}
                className={`px-2.5 py-1.5 transition-colors border-l border-border ${sourceFilter === 'canvas' ? 'bg-muted-foreground/20 text-foreground' : 'bg-background text-muted-foreground hover:text-foreground'}`}
                title="Documented directly on a canvas — no scan ever saw it"
              >
                Canvas
              </button>
            </div>
            <select
              value={typeFilter}
              onChange={(e) => setTypeFilter(e.target.value)}
              className="text-xs bg-background border border-border rounded px-2 py-1.5 outline-none focus:border-primary/50"
              aria-label="Type filter"
            >
              <option value="all">All types</option>
              {distinctTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <div className="flex rounded border border-border overflow-hidden text-xs">
              <button
                onClick={() => setStatusFilter('pending')}
                className={`px-2.5 py-1.5 transition-colors ${statusFilter === 'pending' ? 'bg-primary/20 text-primary' : 'bg-background text-muted-foreground hover:text-foreground'}`}
              >
                Inventory
              </button>
              <button
                onClick={() => setStatusFilter('hidden')}
                className={`px-2.5 py-1.5 transition-colors ${statusFilter === 'hidden' ? 'bg-muted-foreground/20 text-foreground' : 'bg-background text-muted-foreground hover:text-foreground'}`}
              >
                Hidden
              </button>
            </div>
            {statusFilter === 'pending' && (
              <button
                onClick={() => setShowOnCanvas((v) => !v)}
                className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded border transition-colors ${showOnCanvas ? 'bg-background text-muted-foreground border-border hover:text-foreground' : 'bg-primary/20 text-primary border-primary/50'}`}
                title="Show or hide devices already on a canvas"
                aria-pressed={!showOnCanvas}
              >
                <Layers size={12} />
                {showOnCanvas ? 'Hide on-canvas' : 'Show on-canvas'}
              </button>
            )}
            <button
              onClick={() => setWithServicesOnly((v) => !v)}
              className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded border transition-colors ${withServicesOnly ? 'bg-primary/20 text-primary border-primary/50' : 'bg-background text-muted-foreground border-border hover:text-foreground'}`}
              title="Only show devices with at least one detected service"
              aria-pressed={withServicesOnly}
            >
              <ServerCog size={12} />
              With services
            </button>
            <button
              onClick={() => setRackableOnly((v) => !v)}
              className={`flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded border transition-colors ${rackableOnly ? 'bg-success/20 text-success border-success/50' : 'bg-background text-muted-foreground border-border hover:text-foreground'}`}
              title="Only show hardware you could mount in a rack (no VMs, containers or mesh devices)"
              aria-pressed={rackableOnly}
            >
              <Server size={12} />
              Rackable
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 min-h-0 overflow-y-auto p-4">
            {loading && (
              <div className="flex items-center justify-center py-10">
                <Loader2 size={20} className="animate-spin text-muted-foreground" />
              </div>
            )}
            {!loading && filtered.length === 0 && (
              <p className="text-xs text-muted-foreground text-center py-10">
                {devices.length === 0 ? `No ${statusFilter} devices` : 'No devices match filters'}
              </p>
            )}
            {!loading && filtered.length > 0 && view === 'table' && (
              <InventoryTable
                devices={sorted}
                sort={sort}
                onSort={handleSort}
                selectMode={selectMode}
                selectedIds={selectedIds}
                highlightId={highlightId}
                highlightRef={highlightRowRef}
                onRowClick={handleCardClick}
              />
            )}
            {!loading && filtered.length > 0 && view === 'grid' && (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
                {filtered.map((d) => (
                  <DeviceCard
                    key={d.id}
                    device={d}
                    selected={selectedIds.has(d.id)}
                    selectMode={selectMode}
                    highlighted={d.id === highlightId}
                    onClick={() => handleCardClick(d)}
                    cardRef={d.id === highlightId ? highlightRef : undefined}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Selection action bar */}
          {selectMode && (
            <div className="px-4 py-2.5 border-t border-border bg-popover shrink-0 flex items-center gap-2 flex-wrap">
              <span className="text-xs text-muted-foreground mr-1">
                {selectedIds.size} selected
              </span>
              <button
                onClick={selectAllVisible}
                className="text-xs px-2.5 py-1.5 rounded border border-border text-muted-foreground hover:text-foreground transition-colors"
              >
                Select all visible ({filtered.length})
              </button>
              <button
                onClick={() => setSelectedIds(new Set())}
                disabled={selectedIds.size === 0}
                className="text-xs px-2.5 py-1.5 rounded border border-border text-muted-foreground hover:text-foreground disabled:opacity-40 transition-colors"
              >
                Clear
              </button>
              <div className="flex-1" />
              <button
                onClick={() => setMergePrompt(devices.filter((d) => selectedIds.has(d.id)))}
                disabled={selectedIds.size < 2}
                title="Fold the selected rows into one device"
                className="text-xs px-3 py-1.5 rounded bg-primary/20 text-primary hover:bg-primary/30 disabled:opacity-40 font-medium transition-colors"
              >
                Merge ({selectedIds.size})
              </button>
              {statusFilter === 'pending' && (
                <>
                  {bulkScan ? (
                    <button
                      onClick={handleStopBulkScan}
                      data-testid="bulk-rescan-stop"
                      title="Stop the deep scan; devices already scanned keep what it found"
                      className="text-xs px-3 py-1.5 rounded bg-destructive/20 text-destructive hover:bg-destructive/30 font-medium transition-colors"
                    >
                      Stop deep scan
                    </button>
                  ) : (
                    <button
                      onClick={() => setDeepScanOpen(true)}
                      disabled={selectedIds.size === 0 || bulkScanStarting}
                      data-testid="bulk-rescan"
                      title="Sweep the selected devices' ports for services, one device at a time"
                      className="text-xs px-3 py-1.5 rounded bg-primary/20 text-primary hover:bg-primary/30 disabled:opacity-40 font-medium transition-colors"
                    >
                      Deep scan ({selectedIds.size})
                    </button>
                  )}
                  <button
                    onClick={handleBulkApprove}
                    disabled={selectedIds.size === 0}
                    className="text-xs px-3 py-1.5 rounded bg-success/20 text-success hover:bg-success/30 disabled:opacity-40 font-medium transition-colors"
                  >
                    Put in current Canvas ({selectedIds.size})
                  </button>
                  <button
                    onClick={handleBulkHide}
                    disabled={selectedIds.size === 0}
                    className="text-xs px-3 py-1.5 rounded bg-muted-foreground/20 text-muted-foreground hover:bg-muted-foreground/30 disabled:opacity-40 font-medium transition-colors"
                  >
                    Hide ({selectedIds.size})
                  </button>
                </>
              )}
              {statusFilter === 'hidden' && (
                <button
                  onClick={handleBulkRestore}
                  disabled={selectedIds.size === 0}
                  className="text-xs px-3 py-1.5 rounded bg-warning/20 text-warning hover:bg-warning/30 disabled:opacity-40 font-medium transition-colors"
                >
                  Restore ({selectedIds.size})
                </button>
              )}
            </div>
          )}

          {/* Duplicate confirmation: the host is already on this design. Ask
              before creating a second card — never silently drop or duplicate.
              Rendered INSIDE the inventory DialogContent on purpose: an open
              Base UI Dialog marks all outside content inert/aria-hidden, so a
              sibling overlay (or nested dialog) would be unclickable. Keeping it
              in the dialog's own subtree avoids that. */}
          {dupPrompt && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Device already on this canvas"
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
              onClick={() => setDupPrompt(null)}
            >
              <div
                className="w-full max-w-md rounded-lg border border-border bg-popover p-5 shadow-xl"
                onClick={(e) => e.stopPropagation()}
              >
                <h2 className="text-base font-semibold text-foreground mb-3">Device already on this canvas</h2>
                <div className="text-sm text-muted-foreground space-y-3">
                  <p>
                    <span className="text-foreground font-medium break-all">{deviceLabel(dupPrompt.device)}</span>{' '}
                    matches a node already on this design
                    {' '}(<span className="uppercase text-[11px] font-mono">{dupPrompt.conflict.match}</span>{' '}
                    <span className="font-mono text-foreground">{dupPrompt.conflict.value}</span>):{' '}
                    <span className="text-foreground font-medium break-all">{dupPrompt.conflict.existing_label}</span>.
                  </p>
                  <p>Add it again anyway, or jump to the existing node?</p>
                  <div className="flex flex-wrap justify-end gap-2 pt-1">
                    <button
                      onClick={() => setDupPrompt(null)}
                      className="text-xs px-3 py-1.5 rounded border border-border text-muted-foreground hover:text-foreground transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      onClick={() => goToExistingNode(dupPrompt.conflict.existing_node_id)}
                      className="text-xs px-3 py-1.5 rounded bg-primary/20 text-primary hover:bg-primary/30 font-medium transition-colors"
                    >
                      Go to existing node
                    </button>
                    <button
                      onClick={() => approveDevice(dupPrompt.device, true)}
                      className="text-xs px-3 py-1.5 rounded bg-warning/20 text-warning hover:bg-warning/30 font-medium transition-colors"
                    >
                      Add duplicate anyway
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <InventoryDeviceModal
        device={selected}
        onClose={() => setSelected(null)}
        onOpenDocumentation={
          onOpenDocumentation &&
          ((deviceId, label) => {
            setSelected(null)
            onOpenDocumentation(deviceId, label)
          })
        }
        onApprove={handleApprove}
        onHide={handleHide}
        onIgnore={handleIgnore}
        onSaved={(saved) => {
          // Patch in place rather than refetch: the grid keeps its scroll
          // position and the open detail modal keeps showing the same device.
          setDevices((prev) => prev.map((d) => (d.id === saved.id ? saved : d)))
          setSelected(saved)
        }}
        onDuplicated={
          demoDevices
            ? undefined
            : (copy) => {
                // The copy is pending, so it only belongs in the pending list —
                // right after its source, where the user just was.
                if (statusFilter === 'pending') {
                  setDevices((prev) => {
                    const at = prev.findIndex((d) => d.id === selected?.id)
                    return at === -1 ? [...prev, copy] : [...prev.slice(0, at + 1), copy, ...prev.slice(at + 1)]
                  })
                }
                setSelected(copy)
              }
        }
      />

      {/* Mounted only while open, so a narrow range typed for one scan never
          becomes the next one's default. */}
      {deepScanOpen && (
        <DeepScanModal
          open
          target={`${selectedIds.size} device${selectedIds.size !== 1 ? 's' : ''}`}
          deviceCount={selectedIds.size}
          onClose={() => setDeepScanOpen(false)}
          onStart={handleBulkDeepScan}
        />
      )}

      <MergeDevicesModal
        open={mergePrompt !== null}
        devices={mergePrompt ?? []}
        busy={merging}
        onCancel={() => setMergePrompt(null)}
        onConfirm={handleMerge}
      />

      <ProxmoxApproveModal
        open={proxmoxPrompt !== null}
        host={proxmoxPrompt?.host ?? null}
        guests={proxmoxPrompt?.children ?? []}
        source={proxmoxPrompt?.source}
        onCancel={() => setProxmoxPrompt(null)}
        onConfirm={handleProxmoxConfirm}
      />
    </>
  )
}

/**
 * Close out a bulk deep scan once its run has ended: bring the scanned rows'
 * facts onto every canvas node drawing them, then say how it went.
 */
async function reportBulkScan(run: ScanRunSummary, deviceIds: string[]) {
  if (run.status === 'error' || run.status === 'failed') {
    toast.error(`Deep scan failed: ${run.error ?? 'unknown error'}`)
    return
  }
  // Done or stopped: either way the devices swept so far have fresh services.
  try {
    const { data: rows } = await scanApi.pending()
    const scanned = new Set(deviceIds)
    for (const row of rows as InventoryEntry[]) {
      if (scanned.has(row.id)) useCanvasStore.getState().applyDeviceFacts(row.id, deviceFactsToNodeData(row))
    }
  } catch {
    // The canvas catches up on its next load; the run itself is over.
  }
  useCanvasStore.getState().notifyScanDeviceFound()
  const n = deviceIds.length
  const summary = `${n} device${n !== 1 ? 's' : ''}`
  if (run.status === 'cancelled') {
    toast.info('Deep scan stopped', { description: 'Devices already scanned keep what it found.' })
  } else if (run.error) {
    // A done run carrying an advisory: a device it skipped, or a sweep that
    // ran out of budget. Saying "done" flat would read as complete.
    toast.warning(`Deep scan partial — ${summary}`, { description: run.error })
  } else {
    toast.success(`Deep scan done — ${summary}`)
  }
}

interface DeviceCardProps {
  device: InventoryEntry
  selected: boolean
  selectMode: boolean
  highlighted: boolean
  onClick: () => void
  cardRef?: React.Ref<HTMLButtonElement>
}

function DeviceCard({ device, selected, selectMode, highlighted, onClick, cardRef }: DeviceCardProps) {
  const sources = orderedSources(device)
  const roleType = deviceType(device) ?? 'generic'
  const Icon = NODE_TYPE_DEFAULT_ICONS[roleType] ?? NODE_TYPE_DEFAULT_ICONS.generic
  const activeTheme = useThemeStore((s) => s.activeTheme)
  // Colour the role badge with the same accent the node uses on the canvas
  // (from the active theme / style section), instead of a flat grey.
  const roleColor = resolveNodeColors({ type: roleType, custom_colors: undefined }, activeTheme).border
  const label = deviceLabel(device)
  const services = device.services ?? []
  const visibleServices = services.slice(0, 4)
  const moreServices = services.length - visibleServices.length

  // Timestamps: a device placed on a canvas shows its linked node's lifecycle
  // (created / last scan / last modified / last seen). A device that is only in
  // the discovery inventory has no node yet, so it falls back to when the
  // scanner first saw it.
  const onCanvas = (device.canvas_count ?? 0) > 0
  const timestamps: { label: string; iso: string }[] = []
  if (onCanvas) {
    if (device.node_created_at) timestamps.push({ label: 'Created', iso: device.node_created_at })
    if (device.node_last_scan) timestamps.push({ label: 'Scan', iso: device.node_last_scan })
    if (device.node_last_modified) timestamps.push({ label: 'Modified', iso: device.node_last_modified })
    if (device.node_last_seen) timestamps.push({ label: 'Seen', iso: device.node_last_seen })
  }
  if (timestamps.length === 0) {
    timestamps.push({ label: 'Discovered', iso: device.discovered_at })
  }

  const borderClass = highlighted
    ? 'border-warning bg-secondary'
    : selected
    ? 'border-primary bg-primary/5 shadow-[0_0_0_1px_rgba(0,212,255,0.4)] scale-[1.02]'
    : 'border-border bg-popover hover:border-border hover:bg-secondary'

  return (
    <button
      ref={cardRef}
      onClick={onClick}
      data-testid={`pending-card-${device.id}`}
      className={`relative text-left rounded-lg border p-2.5 transition-all duration-150 ${borderClass}`}
    >
      {selectMode && selected && (
        <CheckCircle2
          size={18}
          className="absolute top-2 right-2 text-primary fill-background z-10"
        />
      )}
      {!selectMode && device.status === 'hidden' && (
        <EyeOff size={14} className="absolute top-2 right-2 text-muted-foreground" />
      )}
      {/* Canvas-presence corner: how many canvases this device already sits on.
          Hidden while a select-mode checkmark occupies the same corner. */}
      {device.status !== 'hidden' && (device.canvas_count ?? 0) > 0 && !(selectMode && selected) && (
        <div
          className="absolute top-0 right-0 flex items-center gap-1 rounded-bl-lg rounded-tr-lg bg-primary text-primary-foreground text-xs font-bold px-2 py-1 shadow-md"
          title={`On ${device.canvas_count} canvas${device.canvas_count !== 1 ? 'es' : ''}`}
          aria-label={`On ${device.canvas_count} canvas${device.canvas_count !== 1 ? 'es' : ''}`}
        >
          <Layers size={12} strokeWidth={2.5} />
          {device.canvas_count}
        </div>
      )}

      {/* Header */}
      <div className="flex items-start gap-2 mb-2">
        <div className="shrink-0 w-8 h-8 rounded bg-secondary flex items-center justify-center text-foreground">
          <Icon size={16} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="text-sm font-medium text-foreground break-all leading-snug">{label}</div>
          <div className="flex items-center gap-1 mt-0.5 flex-wrap">
            {sources.map((s) => (
              <span
                key={s}
                className="text-[9px] font-mono px-1.5 py-0.5 rounded uppercase tracking-wider"
                style={badgeStyle(SOURCE_META[s].color)}
              >
                {SOURCE_META[s].label}
              </span>
            ))}
            {roleType !== 'generic' && (
              <span
                className="text-[9px] font-mono px-1.5 py-0.5 rounded uppercase tracking-wider"
                style={badgeStyle(roleColor)}
              >
                {roleType}
              </span>
            )}
            {device.lqi != null && (
              <span className="text-[9px] font-mono px-1.5 py-0.5 rounded uppercase tracking-wider bg-secondary text-muted-foreground">
                LQI {device.lqi}
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Tech grid */}
      <div className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-[11px] mb-2">
        {device.ip && <InfoLine label="IP" value={device.ip} />}
        {device.mac && <InfoLine label="MAC" value={device.mac} />}
        {device.ieee_address && <InfoLine label="IEEE" value={device.ieee_address} />}
        {device.hostname && <InfoLine label="Host" value={device.hostname} />}
        {device.vendor && <InfoLine label="Vendor" value={device.vendor} />}
        {device.model && <InfoLine label="Model" value={device.model} />}
      </div>

      {/* Services */}
      {visibleServices.length > 0 && (
        <div className="flex items-center gap-1 flex-wrap">
          {visibleServices.map((s, i) => {
            const color = serviceColor(s.port, s.category)
            return (
              <span
                key={`${s.port}-${s.protocol}-${i}`}
                className="text-[9px] font-mono px-1.5 py-0.5 rounded uppercase tracking-wider"
                style={badgeStyle(color)}
                title={`${s.service_name} (${s.protocol}/${s.port})`}
              >
                {s.service_name}
              </span>
            )
          })}
          {moreServices > 0 && (
            <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-secondary text-muted-foreground">
              +{moreServices}
            </span>
          )}
        </div>
      )}

      {/* Timestamps — compact relative times, full date on hover. Kept tiny so
          the tile footprint stays the same as before. */}
      <div className="mt-2 pt-2 border-t border-border/50 grid grid-cols-2 gap-x-2 gap-y-0.5 text-[10px]">
        {timestamps.map((t) => (
          <TimeLine key={t.label} label={t.label} iso={t.iso} />
        ))}
      </div>
    </button>
  )
}

function InfoLine({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline gap-1.5 min-w-0">
      <span className="text-muted-foreground shrink-0 w-12">{label}</span>
      <span className="font-mono text-foreground truncate">{value}</span>
    </div>
  )
}

function TimeLine({ label, iso }: { label: string; iso: string }) {
  return (
    <div className="flex items-baseline gap-1 min-w-0" title={formatTimestamp(iso)}>
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="font-mono text-foreground/80 truncate">{formatRelative(iso)}</span>
    </div>
  )
}
