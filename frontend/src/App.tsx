import { useEffect, useCallback, useMemo, useRef, useState, lazy, Suspense } from 'react'
import { ReactFlowProvider, type Connection, type Edge } from '@xyflow/react'
import { type Node } from '@xyflow/react'
import { applyDagreLayout } from '@/utils/layout'
import { groupIntoZones, liftEdgesToTopLevel, type AutoLayoutMode } from '@/utils/zoneGrouping'
import { generateUUID } from '@/utils/uuid'
import { getCenteredPosition } from '@/utils/viewportCenter'
import { resolveVirtualEdgeParent } from '@/utils/virtualEdgeParent'
import { useDocsUrlSync } from '@/hooks/useDocsUrlSync'
import { ExportModal } from '@/components/modals/ExportModal'
import { exportCanvasToYaml, downloadYaml } from '@/utils/exportYaml'
import { parseYamlToCanvas } from '@/utils/importYaml'
import { TooltipProvider } from '@/components/ui/tooltip'
import { Toaster } from '@/components/ui/sonner'
import { toast } from 'sonner'
import { isZoneSubnetCandidate } from '@/utils/subnet'
import { CanvasContainer } from '@/components/canvas/CanvasContainer'
import { Sidebar } from '@/components/panels/Sidebar'
import { Toolbar } from '@/components/panels/Toolbar'
import { DetailPanel } from '@/components/panels/DetailPanel'
import { LoginPage } from '@/components/LoginPage'
import { NodeModal } from '@/components/modals/NodeModal'
import { EdgeModal } from '@/components/modals/EdgeModal'
import { ScanConfigModal } from '@/components/modals/ScanConfigModal'
import { SettingsModal } from '@/components/modals/SettingsModal'
import { ZigbeeImportModal } from '@/components/zigbee/ZigbeeImportModal'
import { ZwaveImportModal } from '@/components/zwave/ZwaveImportModal'
import { ProxmoxImportModal } from '@/components/proxmox/ProxmoxImportModal'
import { UnraidImportModal } from '@/components/unraid/UnraidImportModal'
import { UnifiImportModal } from '@/components/unifi/UnifiImportModal'
import { SnmpImportModal } from '@/components/snmp/SnmpImportModal'
import { OmadaImportModal } from '@/components/omada/OmadaImportModal'
import { OpnsenseImportModal } from '@/components/opnsense/OpnsenseImportModal'
import { PortainerImportModal } from '@/components/portainer/PortainerImportModal'
import { TailscaleImportModal } from '@/components/tailscale/TailscaleImportModal'
import { ImportSourceModal, type ImportSourceKey } from '@/components/modals/ImportSourceModal'
import { IMPORTER } from '@/utils/importers'
import { GroupRectModal, type GroupRectFormData } from '@/components/modals/GroupRectModal'
import { TextModal, type TextFormData } from '@/components/modals/TextModal'
import { LegendModal } from '@/components/modals/LegendModal'
import { collectCanvasTypes, LEGEND_SIZE } from '@/utils/legend'
import type { LegendConfig } from '@/types'
import { ThemeModal } from '@/components/modals/ThemeModal'
import { CustomStyleModal } from '@/components/modals/CustomStyleModal'
import { SearchModal } from '@/components/modals/SearchModal'
import { DeviceInventoryModal } from '@/components/modals/DeviceInventoryModal'
import { ScanHistoryModal } from '@/components/modals/ScanHistoryModal'
import { ShortcutsModal } from '@/components/modals/ShortcutsModal'
import { ConfirmAddToGroupModal } from '@/components/modals/ConfirmAddToGroupModal'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { useAuthStore } from '@/stores/authStore'
import { selectInterfaceIsLight, useThemeStore } from '@/stores/themeStore'
import { scanApi } from '@/api/client'
import { WalkthroughActionsProvider, type WalkthroughActionApi } from '@/walkthrough/actions'
import { WalkthroughInvite } from '@/walkthrough/WalkthroughInvite'
import { WalkthroughOverlay } from '@/walkthrough/WalkthroughOverlay'
import { DEMO_SCAN_RUNS, DEMO_INVENTORY_DEVICES } from '@/walkthrough/demoTourData'
import { useStatusPolling } from '@/hooks/useStatusPolling'
import { bootstrapAuth } from '@/auth/bootstrap'
// Code-split: the Documentation section pulls in the markdown renderer, which a
// user who never leaves the canvas should not pay for on first load.
const DocumentationView = lazy(async () => ({
  default: (await import('@/documentation/components/DocumentationView')).DocumentationView,
}))
import { useDocsStore } from '@/documentation/store'
import { useGitSyncStore } from '@/stores/gitSyncStore'
import { useUiStore } from '@/stores/uiStore'
import { RackCanvas } from '@/rack/components/RackCanvas'
import { RadialCanvas } from '@/components/canvas/radial/RadialCanvas'
import { RackCablePanel } from '@/rack/components/RackCablePanel'
import type { NodeData, EdgeData, NodeType } from '@/types'
import type { ZigbeeNode, ZigbeeEdge } from '@/components/zigbee/types'
import type { ZwaveNode, ZwaveEdge } from '@/components/zwave/types'
import type { ProxmoxNode, ProxmoxEdge, ProxmoxCanvasMode } from '@/components/proxmox/types'
import type { UnraidNode, UnraidEdge } from '@/components/unraid/types'
import { useDesignCanvas } from '@/hooks/useDesignCanvas'
import { useKeyboardShortcuts } from '@/hooks/useKeyboardShortcuts'
import {
  buildAddedNode, buildLegendNode, legendUpdate, buildTextNode, buildZoneNode, textUpdate, zoneUpdate, zoneZIndex, TEXT_SIZE, ZONE_SIZE,
} from '@/utils/canvasNodeFactories'
import {
  applyImportPlan, planProxmoxImport, planUnraidImport, planZigbeeImport, planZwaveImport,
} from '@/utils/importPlacement'
import { nodeEditEffects } from '@/utils/nodeEditEffects'
import { openLiveView } from '@/utils/liveViewLink'
import { SecurityWarningBanner } from '@/components/common/SecurityWarningBanner'
import { DEMO } from '@/demo/mode'
import { DemoBanner } from '@/demo/DemoBanner'
import { showDemoNotice } from '@/demo/store'

const STANDALONE = import.meta.env.VITE_STANDALONE === 'true'

export default function App() {
  const { applyLayout, selectedNodeId, selectedNodeIds, addNode, updateNode, deleteNode, onConnect, updateEdge, deleteEdge, setProxmoxContainerMode, setNodeZIndex, editingGroupRectId, setEditingGroupRectId, editingTextId, setEditingTextId, editingLegendId, setEditingLegendId, nodes, edges, snapshotHistory, undo, redo, addNodesToGroup, addNodesToContainer, addNodesToZone, importZoneSubnet } = useCanvasStore()
  const canvasRef = useRef<HTMLDivElement>(null)
  const { isAuthenticated, isInitialized } = useAuthStore()
  const authBootstrapStarted = useRef(false)
  const interfaceIsLight = useThemeStore(selectInterfaceIsLight)
  const { activeDesignId, activeDesignType } = useDesignStore()
  const appView = useUiStore((s) => s.view)
  const setAppView = useUiStore((s) => s.setView)
  const isRadialView = useCanvasStore((s) => s.radialView.enabled)
  const openDocId = useDocsStore((s) => s.openDoc?.id ?? null)
  const isRackDesign = activeDesignType === 'rack'

  useStatusPolling()

  useEffect(() => {
    if (STANDALONE || authBootstrapStarted.current) return
    authBootstrapStarted.current = true
    void bootstrapAuth()
  }, [])

  const { save: handleSave, loadError, isNewUser, retryLoad: handleRetryLoad } = useDesignCanvas({
    standalone: STANDALONE,
    isAuthenticated,
  })

  // Getting Started tour: when true, the corresponding modal renders injected demo
  // data instead of hitting the backend.
  const [tourScanHistoryDemo, setTourScanHistoryDemo] = useState(false)
  const [tourInventoryDemo, setTourInventoryDemo] = useState(false)

  const [themeModalOpen, setThemeModalOpen] = useState(false)
  const [styleEditorType, setStyleEditorType] = useState<NodeType | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [scanHistoryOpen, setScanHistoryOpen] = useState(false)
  const [inventoryModalOpen, setInventoryModalOpen] = useState(false)
  const [inventoryModalStatus, setInventoryModalStatus] = useState<'pending' | 'hidden'>('pending')
  const [inventoryHighlightId, setInventoryHighlightId] = useState<string | undefined>(undefined)
  const openInventoryModal = useCallback((deviceId?: string, status: 'pending' | 'hidden' = 'pending') => {
    setInventoryHighlightId(undefined)
    setInventoryModalStatus(status)
    setInventoryModalOpen(true)
    if (deviceId) setTimeout(() => setInventoryHighlightId(deviceId), 0)
  }, [])
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [addNodeOpen, setAddNodeOpen] = useState(false)
  const [addGroupRectOpen, setAddGroupRectOpen] = useState(false)
  const [addTextOpen, setAddTextOpen] = useState(false)
  const [editNodeId, setEditNodeId] = useState<string | null>(null)
  const [pendingConnection, setPendingConnection] = useState<Connection | null>(null)
  const [pendingGroupAdd, setPendingGroupAdd] = useState<{ nodeIds: string[]; groupId: string } | null>(null)
  const [pendingContainerAdd, setPendingContainerAdd] = useState<{ nodeIds: string[]; containerId: string } | null>(null)
  const [pendingZoneAdd, setPendingZoneAdd] = useState<{ nodeIds: string[]; zoneId: string } | null>(null)
  // Labels for the add-to-group/container/zone confirmation, in the order dropped.
  const labelsOf = useCallback(
    (ids: string[]) => ids.map((id) => nodes.find((n) => n.id === id)?.data.label ?? ''),
    [nodes],
  )
  const [editEdgeId, setEditEdgeId] = useState<string | null>(null)
  const [scanConfigOpen, setScanConfigOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [exportModalOpen, setExportModalOpen] = useState(false)
  // The one import modal open, if any.
  const [openImporter, setOpenImporter] = useState<ImportSourceKey | null>(null)
  const [importPickerOpen, setImportPickerOpen] = useState(false)

  const closeImporter = useCallback(() => setOpenImporter(null), [])
  const importStarted = (key: ImportSourceKey) => () => {
    toast.success(`${IMPORTER[key].name} import started — check Scan History for results`)
  }

  /** The picker hands off to the source's own modal and gets out of the way —
   *  it is a menu, not a step the user has to come back through. */
  const openImportSource = useCallback((source: ImportSourceKey) => {
    setImportPickerOpen(false)
    if (DEMO) { showDemoNotice(`import-${source}`); return }
    setOpenImporter(source)
  }, [])

  // Bridge the Getting Started tour steps to the App's modal controls. The overlay
  // calls closeAll() before each step, then the step's action to open the target.
  const walkthroughActions = useMemo<WalkthroughActionApi>(() => ({
    closeAll: () => {
      setScanConfigOpen(false)
      setScanHistoryOpen(false)
      setTourScanHistoryDemo(false)
      setInventoryModalOpen(false)
      setTourInventoryDemo(false)
      setEditNodeId(null)
      setThemeModalOpen(false)
      setOpenImporter(null)
      setImportPickerOpen(false)
      // The Documentation steps replace the whole main pane; every other step
      // anchors on the toolbar or the canvas, so put the view back first.
      setAppView('canvas')
      // Clear any tour-driven multi-selection so the DetailPanel closes.
      useCanvasStore.setState((s) => ({
        nodes: s.nodes.map((n) => (n.selected ? { ...n, selected: false } : n)),
        selectedNodeIds: [],
        selectedNodeId: null,
      }))
    },
    openScanConfig: () => setScanConfigOpen(true),
    openScanHistoryDemo: () => {
      setTourScanHistoryDemo(true)
      setScanHistoryOpen(true)
    },
    openInventoryDemo: () => {
      setTourInventoryDemo(true)
      openInventoryModal(undefined, 'pending')
    },
    editFirstNode: () => {
      const first = useCanvasStore.getState().nodes.find((n) => n.data.type !== 'groupRect' && n.data.type !== 'text' && n.data.type !== 'legend')
      if (first) setEditNodeId(first.id)
    },
    selectTwoNodes: () => {
      const ids = useCanvasStore.getState().nodes
        .filter((n) => n.data.type !== 'groupRect' && n.data.type !== 'text' && n.data.type !== 'legend')
        .slice(0, 2)
        .map((n) => n.id)
      if (ids.length < 2) return
      const set = new Set(ids)
      useCanvasStore.setState((s) => ({
        nodes: s.nodes.map((n) => ({ ...n, selected: set.has(n.id) })),
        selectedNodeIds: ids,
        selectedNodeId: null,
      }))
    },
    openStyle: () => setThemeModalOpen(true),
    openImportPicker: () => setImportPickerOpen(true),
    openDocumentation: () => setAppView('documentation'),
  }), [openInventoryModal, setAppView])

  // Whether GIT_SYNC_* is configured decides if the header offers Sync.
  useEffect(() => {
    if (STANDALONE || !isAuthenticated) return
    void useGitSyncStore.getState().load()
  }, [isAuthenticated])

  // A document is linkable in the same way: `?view=docs&doc=<id>` — written on
  // every change, and read back on boot so a refresh reopens it.
  const restoreDocsUrl = useCallback(
    async (docId: string | null) => {
      setAppView('documentation')
      if (docId) await useDocsStore.getState().open(docId)
      else await useDocsStore.getState().openHome()
    },
    [setAppView],
  )
  useDocsUrlSync({
    view: appView,
    openDocId,
    ready: isAuthenticated || DEMO,
    enabled: !STANDALONE || DEMO,
    onRestore: restoreDocsUrl,
  })

  // The canvas' way into Documentation: it knows a device id, and the section
  // resolves that to a document — writing one from the device's facts when
  // there is none, exactly as picking the device in its tree would.
  const openDocumentationFor = useCallback(
    async (deviceId: string, label: string) => {
      setAppView('documentation')
      const ok = await useDocsStore.getState().openForDevice(deviceId, label)
      if (!ok) toast.error('Could not open the documentation for that device')
    },
    [setAppView],
  )

  useKeyboardShortcuts({
    onSave: () => { void handleSave() },
    onUndo: undo,
    onRedo: redo,
    onSearch: () => setSearchOpen(true),
    onShowShortcuts: () => setShortcutsOpen(true),
  })

  const handleAddNode = useCallback((data: Partial<NodeData>) => {
    snapshotHistory()
    const parent = data.parent_id ? nodes.find((n) => n.id === data.parent_id) : null
    addNode(buildAddedNode(generateUUID(), data, parent, getCenteredPosition))
    toast.success(`Added "${data.label}"`)
  }, [addNode, nodes, snapshotHistory])

  // Subnet import is a one-shot action on an existing zone, so on the Add modal
  // there is no zone to run it against yet: the CIDR is held here and applied
  // once, right after the zone is created. Cleared whenever that modal closes.
  const pendingZoneSubnet = useRef<string | null>(null)

  const countSubnetMatches = useCallback(
    (cidr: string, zoneId?: string) =>
      nodes.filter((n) => isZoneSubnetCandidate(n, cidr, zoneId)).length,
    [nodes],
  )

  const reportSubnetImport = useCallback((moved: number, cidr: string) => {
    if (moved === 0) toast.info(`No unparented device in ${cidr}`)
    else toast.success(`Moved ${moved} device${moved > 1 ? 's' : ''} from ${cidr} into the zone`)
  }, [])

  const handleImportSubnetIntoZone = useCallback((zoneId: string, cidr: string) => {
    reportSubnetImport(importZoneSubnet(zoneId, cidr), cidr)
  }, [importZoneSubnet, reportSubnetImport])

  const handleAddGroupRect = useCallback((data: GroupRectFormData) => {
    snapshotHistory()
    const id = generateUUID()
    addNode(buildZoneNode(id, data, getCenteredPosition(ZONE_SIZE.width, ZONE_SIZE.height)))
    // A subnet picked in the Add modal is applied once the zone exists.
    const cidr = pendingZoneSubnet.current
    pendingZoneSubnet.current = null
    if (cidr) reportSubnetImport(importZoneSubnet(id, cidr), cidr)
  }, [addNode, snapshotHistory, importZoneSubnet, reportSubnetImport])

  const handleUpdateGroupRect = useCallback((data: GroupRectFormData) => {
    if (!editingGroupRectId) return
    snapshotHistory()
    const existing = nodes.find((n) => n.id === editingGroupRectId)
    updateNode(editingGroupRectId, zoneUpdate(data, existing?.data.custom_colors))
    setNodeZIndex(editingGroupRectId, zoneZIndex(data.z_order))
    setEditingGroupRectId(null)
  }, [editingGroupRectId, nodes, updateNode, setNodeZIndex, setEditingGroupRectId, snapshotHistory])

  const handleAddText = useCallback((data: TextFormData) => {
    snapshotHistory()
    addNode(buildTextNode(generateUUID(), data, getCenteredPosition(TEXT_SIZE.width, TEXT_SIZE.height)))
  }, [addNode, snapshotHistory])

  const handleUpdateText = useCallback((data: TextFormData) => {
    if (!editingTextId) return
    snapshotHistory()
    const existing = nodes.find((n) => n.id === editingTextId)
    updateNode(editingTextId, textUpdate(data, existing?.data.custom_colors))
    setEditingTextId(null)
  }, [editingTextId, nodes, updateNode, setEditingTextId, snapshotHistory])

  const handleAddLegend = useCallback(() => {
    snapshotHistory()
    addNode(buildLegendNode(generateUUID(), {}, getCenteredPosition(LEGEND_SIZE.width, LEGEND_SIZE.height)))
  }, [addNode, snapshotHistory])

  const handleUpdateLegend = useCallback((legend: LegendConfig) => {
    if (!editingLegendId) return
    snapshotHistory()
    updateNode(editingLegendId, legendUpdate(legend))
    setEditingLegendId(null)
  }, [editingLegendId, updateNode, setEditingLegendId, snapshotHistory])

  const handleDeleteLegend = useCallback(() => {
    if (!editingLegendId) return
    snapshotHistory()
    deleteNode(editingLegendId)
    setEditingLegendId(null)
  }, [editingLegendId, deleteNode, setEditingLegendId, snapshotHistory])

  const handleDeleteText = useCallback(() => {
    if (!editingTextId) return
    snapshotHistory()
    deleteNode(editingTextId)
    setEditingTextId(null)
  }, [editingTextId, deleteNode, setEditingTextId, snapshotHistory])

  const handleDeleteGroupRect = useCallback(() => {
    if (!editingGroupRectId) return
    snapshotHistory()
    deleteNode(editingGroupRectId)
    setEditingGroupRectId(null)
  }, [editingGroupRectId, deleteNode, setEditingGroupRectId, snapshotHistory])

  const handleEditNode = useCallback((id: string) => {
    setEditNodeId(id)
  }, [])

  const handleUpdateNode = useCallback((data: Partial<NodeData>) => {
    if (!editNodeId) return
    snapshotHistory()
    const effects = nodeEditEffects(nodes.find((n) => n.id === editNodeId), data, nodes, edges)
    updateNode(editNodeId, data)
    if (effects.containerMode !== undefined) setProxmoxContainerMode(editNodeId, effects.containerMode)
    if (effects.removeEdgeId) deleteEdge(effects.removeEdgeId)
    if (effects.connectToParent) onConnect(effects.connectToParent as unknown as Connection)
    setEditNodeId(null)
  }, [editNodeId, updateNode, setProxmoxContainerMode, nodes, edges, deleteEdge, onConnect, snapshotHistory])

  const handleAutoLayout = useCallback(async (mode: AutoLayoutMode) => {
    if (mode === 'hierarchy') {
      const laid = applyDagreLayout(nodes, edges)
      // applyLayout keeps undo history so the user can revert an accidental
      // Auto Layout (#280); loadCanvas would wipe it.
      applyLayout(laid, edges)
      toast.success('Canvas auto-arranged')
      return
    }
    // Subnet zones follow the configured scan ranges, so a /23 LAN is one zone
    // rather than two /24s (#581). Unreachable config → plain /24 zones.
    let ranges: string[] = []
    if (mode === 'subnet' && !STANDALONE) {
      ranges = await scanApi.getConfig().then((res) => res.data.ranges ?? [], () => [])
    }
    const grouped = groupIntoZones(nodes, mode, undefined, ranges)
    if (grouped.moved === 0) {
      toast.info(mode === 'subnet' ? 'No free device with an IPv4 address to group' : 'No free device to group')
      return
    }
    // Dagre sees top-level boxes only: the edges are lifted onto the zones for
    // the layout pass, the canvas keeps the real ones. One applyLayout, so a
    // single undo reverts the zones, the moves and the arrangement together.
    const laid = applyDagreLayout(grouped.nodes, liftEdgesToTopLevel(grouped.nodes, edges))
    applyLayout(laid, edges)
    const zones = grouped.zonesCreated
    toast.success(
      `Grouped ${grouped.moved} device${grouped.moved > 1 ? 's' : ''}`
      + (zones > 0 ? ` into ${zones} new zone${zones > 1 ? 's' : ''}` : ' into existing zones'),
    )
  }, [nodes, edges, applyLayout])

  const handleExportYaml = useCallback(() => {
    if (nodes.length === 0) { toast.error('No nodes to export'); return }
    const content = exportCanvasToYaml(nodes, edges)
    downloadYaml(content)
    toast.success('Canvas exported as YAML')
  }, [nodes, edges])

  const handleImportYaml = useCallback((content: string) => {
    try {
      const { nodes: merged, edges: mergedEdges, imported } = parseYamlToCanvas(content, nodes, edges)
      // applyLayout keeps undo history so an import can be reverted; loadCanvas
      // would wipe it (#280).
      applyLayout(merged, mergedEdges)
      toast.success(`Imported ${imported} node${imported !== 1 ? 's' : ''}`)
    } catch (err) {
      toast.error(`Import failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }, [nodes, edges, applyLayout])

  const handleViewOnly = useCallback(() => openLiveView(activeDesignId, STANDALONE), [activeDesignId])

  const handleExport = useCallback(() => {
    const el = canvasRef.current?.querySelector<HTMLElement>('.react-flow')
    if (!el) { toast.error('Canvas not ready'); return }
    setExportModalOpen(true)
  }, [])

  const handleZigbeeAddToCanvas = useCallback((zigbeeNodes: ZigbeeNode[], zigbeeEdges: ZigbeeEdge[]) => {
    applyImportPlan(planZigbeeImport(zigbeeNodes, zigbeeEdges, getCenteredPosition))
  }, [])

  const handleZwaveAddToCanvas = useCallback((zwaveNodes: ZwaveNode[], zwaveEdges: ZwaveEdge[]) => {
    applyImportPlan(planZwaveImport(zwaveNodes, zwaveEdges, getCenteredPosition))
  }, [])

  const handleProxmoxAddToCanvas = useCallback((
    pmNodes: ProxmoxNode[],
    pmEdges: ProxmoxEdge[],
    mode: ProxmoxCanvasMode = 'linked',
  ) => {
    applyImportPlan(planProxmoxImport(pmNodes, pmEdges, mode, getCenteredPosition))
  }, [])

  const handleUnraidAddToCanvas = useCallback((urNodes: UnraidNode[], urEdges: UnraidEdge[]) => {
    applyImportPlan(planUnraidImport(urNodes, urEdges, getCenteredPosition))
  }, [])

  const handleEdgeConnect = useCallback((connection: Connection) => {
    setPendingConnection(connection)
  }, [])

  const handleEdgeConfirm = useCallback((edgeData: EdgeData) => {
    if (!pendingConnection) return
    snapshotHistory()
    onConnect({ ...pendingConnection, ...edgeData } as unknown as Connection)
    // When a virtual edge is drawn between a child node and a container node, sync parent_id
    if (edgeData.type === 'virtual') {
      const src = nodes.find((n) => n.id === pendingConnection.source)
      const tgt = nodes.find((n) => n.id === pendingConnection.target)
      if (src && tgt) {
        const assignment = resolveVirtualEdgeParent(
          { id: src.id, type: src.data.type as NodeData['type'] },
          { id: tgt.id, type: tgt.data.type as NodeData['type'] },
        )
        if (assignment) {
          updateNode(assignment.childId, { parent_id: assignment.parentId })
        }
      }
    }
    setPendingConnection(null)
  }, [pendingConnection, onConnect, nodes, updateNode, snapshotHistory])

  const handleEdgeDoubleClick = useCallback((edge: Edge<EdgeData>) => {
    setEditEdgeId(edge.id)
  }, [])

  const handleNodeDoubleClick = useCallback((node: Node<NodeData>) => {
    // 'group' uses inline rename (pencil button in header). Opening the
    // generic NodeModal would clobber the group's height (via the
    // properties-clears-height rule in updateNode) and lose its children.
    // 'groupRect' and 'legend' have their own onDoubleClick that routes to their modal.
    if (node.data.type === 'group' || node.data.type === 'groupRect' || node.data.type === 'legend') return
    handleEditNode(node.id)
  }, [handleEditNode])

  const handleEdgeUpdate = useCallback((data: EdgeData) => {
    if (!editEdgeId) return
    snapshotHistory()
    updateEdge(editEdgeId, data)
    setEditEdgeId(null)
  }, [editEdgeId, updateEdge, snapshotHistory])

  const handleEdgeDelete = useCallback(() => {
    if (!editEdgeId) return
    snapshotHistory()
    deleteEdge(editEdgeId)
    setEditEdgeId(null)
  }, [editEdgeId, deleteEdge, snapshotHistory])

  const handleClearWaypoints = useCallback(() => {
    if (!editEdgeId) return
    snapshotHistory()
    updateEdge(editEdgeId, { waypoints: [] })
    setEditEdgeId(null)
  }, [editEdgeId, updateEdge, snapshotHistory])

  const editNode = editNodeId ? nodes.find((n) => n.id === editNodeId) : null
  const editEdge = editEdgeId ? edges.find((e) => e.id === editEdgeId) : null

  if (!STANDALONE && !isInitialized) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-background text-sm text-muted-foreground">
        Loading authentication…
      </div>
    )
  }
  if (!STANDALONE && !isAuthenticated) return <LoginPage />

  return (
    <WalkthroughActionsProvider value={walkthroughActions}>
    <TooltipProvider>
      <ReactFlowProvider>
        {/* data-new-user marks a first-time (demo) canvas — the hook the upcoming
            Getting Started walkthrough keys off. */}
        <div className="flex h-screen w-screen overflow-hidden bg-background" data-new-user={isNewUser}>
          <Sidebar
            onAddNode={() => setAddNodeOpen(true)}
            onAddGroupRect={() => setAddGroupRectOpen(true)}
            onAddText={() => setAddTextOpen(true)}
            onAddLegend={handleAddLegend}
            onScan={() => (DEMO ? showDemoNotice('scan') : setScanConfigOpen(true))}
            onOpenImports={() => setImportPickerOpen(true)}
            onSave={handleSave}
            onOpenSettings={() => setSettingsOpen(true)}
            onOpenHistory={() => (DEMO ? showDemoNotice('scan-history') : setScanHistoryOpen(true))}
            onOpenInventory={openInventoryModal}
          />
          <div className="flex flex-col flex-1 min-w-0">
            {!STANDALONE && <SecurityWarningBanner />}
            {DEMO && <DemoBanner />}
            {loadError && (
              <div
                role="alert"
                className="flex items-center justify-between gap-3 bg-[#3d1418] border-b border-destructive px-4 py-2 text-sm text-[#ffa198]"
              >
                <span>Backend not responding — the canvas could not be loaded.</span>
                <button
                  type="button"
                  onClick={handleRetryLoad}
                  className="rounded border border-destructive px-2 py-0.5 text-[#ffa198] hover:bg-destructive/20"
                >
                  Retry
                </button>
              </div>
            )}
            {appView === 'documentation' ? (
              <Suspense
                fallback={<div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">Loading documentation…</div>}
              >
                <DocumentationView />
              </Suspense>
            ) : (
            <>
            <Toolbar
              onSave={handleSave}
              onAutoLayout={handleAutoLayout}
              onExport={handleExport}
              onChangeStyle={() => setThemeModalOpen(true)}
              onUndo={undo}
              onRedo={redo}
              onShortcuts={() => setShortcutsOpen(true)}
              onExportYaml={handleExportYaml}
              onImportYaml={handleImportYaml}
              onViewOnly={handleViewOnly}
            />
            <div className="flex flex-1 min-h-0">
              <div ref={canvasRef} className="flex-1 min-w-0 h-full">
                {isRackDesign ? (
                  <RackCanvas />
                ) : isRadialView ? (
                  <RadialCanvas
                    onNodeDoubleClick={handleNodeDoubleClick}
                    onEdgeDoubleClick={handleEdgeDoubleClick}
                  />
                ) : (
                  <CanvasContainer
                    onConnect={handleEdgeConnect}
                    onEdgeDoubleClick={handleEdgeDoubleClick}
                    onNodeDoubleClick={handleNodeDoubleClick}
                    onNodeDragStart={snapshotHistory}
                    onRequestAddToGroup={setPendingGroupAdd}
                    onRequestAddToContainer={setPendingContainerAdd}
                    onRequestAddToZone={setPendingZoneAdd}
                    onOpenInventory={(deviceId) => openInventoryModal(deviceId)}
                  />
                )}
              </div>
              {/* Rack designs keep the full width for mounted gear — a mount is
                  edited in its own modal — but a selected cable has no plate to
                  double-click, so it gets the rail. */}
              {isRackDesign
                ? <RackCablePanel />
                : (selectedNodeId || selectedNodeIds.length > 1) && (
                    <DetailPanel
                      onEdit={handleEditNode}
                      // Standalone has no Device Inventory to open (ADR-001 style
                      // gate: the whole scan surface is backend-only).
                      onOpenInventory={STANDALONE && !DEMO ? undefined : (deviceId) => openInventoryModal(deviceId)}
                      onOpenDocumentation={
                        STANDALONE && !DEMO
                          ? undefined
                          : (deviceId, label) => void openDocumentationFor(deviceId, label)
                      }
                    />
                  )}
            </div>
            </>
            )}
          </div>
        </div>

        <NodeModal
          key={addNodeOpen ? 'add-open' : 'add-closed'}
          open={addNodeOpen}
          onClose={() => setAddNodeOpen(false)}
          onSubmit={handleAddNode}
          title="Add Node"
          parentCandidates={nodes.map((n) => ({ id: n.id, label: n.data.label ?? n.id, type: n.data.type, container_mode: n.data.container_mode }))}
          onEditTypeStyle={setStyleEditorType}
        />

        {/* key forces re-mount when editing a different node, resetting form state */}
        <NodeModal
          key={editNodeId ?? 'edit'}
          open={!!editNodeId}
          onClose={() => setEditNodeId(null)}
          onSubmit={handleUpdateNode}
          initial={editNode?.data}
          title="Edit Node"
          parentCandidates={(() => {
            const descendants = new Set<string>()
            if (editNodeId) {
              const queue = [editNodeId]
              while (queue.length) {
                const id = queue.shift()!
                for (const n of nodes) {
                  if (n.data.parent_id === id && !descendants.has(n.id)) {
                    descendants.add(n.id)
                    queue.push(n.id)
                  }
                }
              }
            }
            return nodes
              .filter((n) => !descendants.has(n.id))
              .map((n) => ({ id: n.id, label: n.data.label ?? n.id, type: n.data.type, container_mode: n.data.container_mode }))
          })()}
          currentNodeId={editNodeId ?? undefined}
          onEditTypeStyle={setStyleEditorType}
        />

        <EdgeModal
          key={pendingConnection ? `${pendingConnection.source}-${pendingConnection.sourceHandle}-${pendingConnection.target}-${pendingConnection.targetHandle}` : 'conn-idle'}
          open={!!pendingConnection}
          onClose={() => setPendingConnection(null)}
          onSubmit={handleEdgeConfirm}
        />

        <EdgeModal
          key={editEdgeId ?? 'edge-edit'}
          open={!!editEdgeId}
          onClose={() => setEditEdgeId(null)}
          onSubmit={handleEdgeUpdate}
          onDelete={handleEdgeDelete}
          onClearWaypoints={handleClearWaypoints}
          initial={editEdge?.data}
          title="Edit Link"
        />

        {!STANDALONE && (
          <ScanConfigModal
            open={scanConfigOpen}
            onClose={() => setScanConfigOpen(false)}
            onScanNow={() => {
              toast.success('Network scan started — check Scan History for results')
            }}
          />
        )}

        {(!STANDALONE || DEMO) && (
          <ImportSourceModal
            open={importPickerOpen}
            onClose={() => setImportPickerOpen(false)}
            onPick={openImportSource}
          />
        )}

        {!STANDALONE && (
          <>
            {/* Proxmox, Unraid and the meshes import in the background and
                report in Scan History; the controllers answer at once, so they
                land the user on what they just created. */}
            <ZigbeeImportModal
              open={openImporter === 'zigbee'}
              onClose={closeImporter}
              onAddToCanvas={handleZigbeeAddToCanvas}
              onInventoryImported={importStarted('zigbee')}
            />
            <ZwaveImportModal
              open={openImporter === 'zwave'}
              onClose={closeImporter}
              onAddToCanvas={handleZwaveAddToCanvas}
              onInventoryImported={importStarted('zwave')}
            />
            <ProxmoxImportModal
              open={openImporter === 'proxmox'}
              onClose={closeImporter}
              onAddToCanvas={handleProxmoxAddToCanvas}
              onInventoryImported={importStarted('proxmox')}
            />
            <UnraidImportModal
              open={openImporter === 'unraid'}
              onClose={closeImporter}
              onAddToCanvas={handleUnraidAddToCanvas}
              onInventoryImported={importStarted('unraid')}
            />
            <UnifiImportModal
              open={openImporter === 'unifi'}
              onClose={closeImporter}
              onInventoryImported={() => openInventoryModal()}
            />
            <OmadaImportModal
              open={openImporter === 'omada'}
              onClose={closeImporter}
              onInventoryImported={() => openInventoryModal()}
            />
            <OpnsenseImportModal
              open={openImporter === 'opnsense'}
              onClose={closeImporter}
              onInventoryImported={() => openInventoryModal()}
            />
            <PortainerImportModal
              open={openImporter === 'portainer'}
              onClose={closeImporter}
              onInventoryImported={importStarted('portainer')}
            />
            <TailscaleImportModal
              open={openImporter === 'tailscale'}
              onClose={closeImporter}
              onInventoryImported={() => openInventoryModal()}
            />
            <SnmpImportModal
              open={openImporter === 'snmp'}
              onClose={closeImporter}
              onInventoryImported={() => openInventoryModal()}
            />
          </>
        )}

        {!STANDALONE && (
          <ScanHistoryModal
            open={scanHistoryOpen}
            onClose={() => setScanHistoryOpen(false)}
            demoRuns={tourScanHistoryDemo ? DEMO_SCAN_RUNS : undefined}
          />
        )}

        <GroupRectModal
          open={addGroupRectOpen}
          onClose={() => { pendingZoneSubnet.current = null; setAddGroupRectOpen(false) }}
          onSubmit={handleAddGroupRect}
          onImportSubnet={(cidr) => { pendingZoneSubnet.current = cidr }}
          countSubnetMatches={(cidr) => countSubnetMatches(cidr)}
          importOnSubmit
          title="Add Zone"
        />

        {/* key forces re-mount when editing a different rect */}
        <GroupRectModal
          key={editingGroupRectId ?? 'rect-edit'}
          open={!!editingGroupRectId}
          onClose={() => setEditingGroupRectId(null)}
          onSubmit={handleUpdateGroupRect}
          onDelete={handleDeleteGroupRect}
          onImportSubnet={(cidr) => { if (editingGroupRectId) handleImportSubnetIntoZone(editingGroupRectId, cidr) }}
          countSubnetMatches={(cidr) => countSubnetMatches(cidr, editingGroupRectId ?? undefined)}
          initial={(() => {
            const n = editingGroupRectId ? nodes.find((nd) => nd.id === editingGroupRectId) : null
            if (!n) return undefined
            const rc = n.data.custom_colors ?? {}
            return {
              label: n.data.label,
              // `notes` is where a zone description used to try to live; read it
              // as a fallback so a canvas loaded before the fix still shows it.
              description: n.data.description ?? n.data.notes ?? '',
              font: rc.font ?? 'inter',
              text_color: rc.text_color ?? '#e6edf3',
              text_position: rc.text_position ?? 'top-left',
              border_color: rc.border ?? '#00d4ff',
              border_style: rc.border_style ?? 'solid',
              border_width: rc.border_width ?? 2,
              background_color: rc.background ?? '#00d4ff0d',
              text_size: rc.text_size ?? 12,
              label_position: rc.label_position ?? 'inside',
              z_order: rc.z_order ?? 1,
            }
          })()}
          title="Edit Zone"
        />

        <TextModal
          open={addTextOpen}
          onClose={() => setAddTextOpen(false)}
          onSubmit={handleAddText}
          title="Add Text"
        />

        <TextModal
          key={editingTextId ?? 'text-edit'}
          open={!!editingTextId}
          onClose={() => setEditingTextId(null)}
          onSubmit={handleUpdateText}
          onDelete={handleDeleteText}
          initial={(() => {
            const n = editingTextId ? nodes.find((nd) => nd.id === editingTextId) : null
            if (!n) return undefined
            const rc = n.data.custom_colors ?? {}
            return {
              text: n.data.text_content ?? n.data.label ?? '',
              font: rc.font ?? 'inter',
              text_color: rc.text_color ?? '#e6edf3',
              text_size: rc.text_size ?? 14,
              border_color: rc.border ?? '#30363d',
              border_style: (rc.border_style ?? 'none') as TextFormData['border_style'],
              border_width: rc.border_width ?? 1,
              background_color: rc.background ?? '#00000000',
            }
          })()}
          title="Edit Text"
        />

        {editingLegendId && (
          <LegendModal
            key={editingLegendId}
            open
            onClose={() => setEditingLegendId(null)}
            onSubmit={handleUpdateLegend}
            onDelete={handleDeleteLegend}
            initial={nodes.find((nd) => nd.id === editingLegendId)?.data.legend}
            size={(() => {
              const n = nodes.find((nd) => nd.id === editingLegendId)
              return { width: n?.width ?? n?.measured?.width, height: n?.height ?? n?.measured?.height }
            })()}
            types={collectCanvasTypes(nodes, edges)}
            title="Edit Legend"
          />
        )}

        {/* key forces re-mount on open so useState captures current theme as original */}
        <ThemeModal
          key={themeModalOpen ? 'theme-open' : 'theme-closed'}
          open={themeModalOpen}
          onClose={() => setThemeModalOpen(false)}
        />

        {/* Standalone Custom Style editor, opened from a node's Appearance
            shortcut with that node's type preselected. */}
        <CustomStyleModal
          key={styleEditorType ? `style-${styleEditorType}` : 'style-closed'}
          open={styleEditorType !== null}
          initialNodeType={styleEditorType ?? undefined}
          onClose={() => setStyleEditorType(null)}
        />

        <SearchModal
          open={searchOpen}
          onClose={() => setSearchOpen(false)}
          onOpenInventory={(deviceId) => openInventoryModal(deviceId)}
          onOpenDocument={
            STANDALONE && !DEMO
              ? undefined
              : (docId) => {
                  setAppView('documentation')
                  void useDocsStore.getState().open(docId)
                }
          }
        />
        <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

        <ConfirmAddToGroupModal
          open={!!pendingGroupAdd}
          nodeLabels={pendingGroupAdd ? labelsOf(pendingGroupAdd.nodeIds) : []}
          targetLabel={pendingGroupAdd ? (nodes.find((n) => n.id === pendingGroupAdd.groupId)?.data.label ?? '') : ''}
          onConfirm={() => {
            if (pendingGroupAdd) addNodesToGroup(pendingGroupAdd.groupId, pendingGroupAdd.nodeIds)
            setPendingGroupAdd(null)
          }}
          onCancel={() => setPendingGroupAdd(null)}
        />

        <ConfirmAddToGroupModal
          open={!!pendingContainerAdd}
          variant="container"
          nodeLabels={pendingContainerAdd ? labelsOf(pendingContainerAdd.nodeIds) : []}
          targetLabel={pendingContainerAdd ? (nodes.find((n) => n.id === pendingContainerAdd.containerId)?.data.label ?? '') : ''}
          onConfirm={() => {
            if (pendingContainerAdd) addNodesToContainer(pendingContainerAdd.containerId, pendingContainerAdd.nodeIds)
            setPendingContainerAdd(null)
          }}
          onCancel={() => setPendingContainerAdd(null)}
        />

        <ConfirmAddToGroupModal
          open={!!pendingZoneAdd}
          variant="zone"
          nodeLabels={pendingZoneAdd ? labelsOf(pendingZoneAdd.nodeIds) : []}
          targetLabel={pendingZoneAdd ? (nodes.find((n) => n.id === pendingZoneAdd.zoneId)?.data.label ?? '') : ''}
          onConfirm={() => {
            if (pendingZoneAdd) addNodesToZone(pendingZoneAdd.zoneId, pendingZoneAdd.nodeIds)
            setPendingZoneAdd(null)
          }}
          onCancel={() => setPendingZoneAdd(null)}
        />

        {/* Mounted in standalone too: status-check settings are hidden inside,
            but canvas prefs (snap, hide-IP) still apply. */}
        <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

        <DeviceInventoryModal
          open={inventoryModalOpen}
          onClose={() => setInventoryModalOpen(false)}
          onOpenDocumentation={
            STANDALONE && !DEMO
              ? undefined
              : (deviceId, label) => {
                  setInventoryModalOpen(false)
                  void openDocumentationFor(deviceId, label)
                }
          }
          highlightId={inventoryHighlightId}
          initialStatus={inventoryModalStatus}
          demoDevices={tourInventoryDemo && !DEMO ? DEMO_INVENTORY_DEVICES : undefined}
        />

        <ExportModal
          open={exportModalOpen}
          onClose={() => setExportModalOpen(false)}
          getElement={() => canvasRef.current?.querySelector<HTMLElement>('.react-flow') ?? null}
        />

        <Toaster theme={interfaceIsLight ? 'light' : 'dark'} position="bottom-right" />
        <WalkthroughInvite />
        <WalkthroughOverlay />
      </ReactFlowProvider>
    </TooltipProvider>
    </WalkthroughActionsProvider>
  )
}
