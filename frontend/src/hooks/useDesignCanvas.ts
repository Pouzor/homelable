import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_RADIAL_VIEW, parseRadialView, serializeRadialView } from '@/utils/radialView'
import { toast } from 'sonner'
import { canvasApi, designsApi } from '@/api/client'
import { useAutosave } from '@/hooks/useAutosave'
import { useRackStore } from '@/rack/store'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { useThemeStore } from '@/stores/themeStore'
import type { Edge, Node } from '@xyflow/react'
import type { CustomStyleDef, DesignType, EdgeData, FloorMapConfig, NodeData } from '@/types'
import type { ThemeId } from '@/utils/themes'
import { readAutosaveSettings, subscribeAutosaveSettings, type AutosaveSettings } from '@/utils/autosaveSettings'
import { decideCanvasLoad, isNewUserCanvas, type CanvasLoadMode } from '@/utils/canvasLoadDecision'
import { deserializeApiCanvas, migrateClusterHandles, serializeEdge, serializeNode, type ApiEdge, type ApiNode } from '@/utils/canvasSerializer'
import { demoEdges, demoNodes } from '@/utils/demoData'
import { getDesignIdFromUrl, setDesignIdInUrl } from '@/utils/designUrl'
import { outgoingDesignDirty } from '@/utils/designSwitch'
import * as standaloneStorage from '@/utils/standaloneStorage'
import { DEMO } from '@/demo/mode'
import { absorbCanvas } from '@/demo/inventoryApi'

interface Options {
  /** No backend: designs and canvases live in localStorage, and nothing waits on auth. */
  standalone: boolean
  isAuthenticated: boolean
}

export interface SaveOptions {
  /** No success toast (autosave). */
  silent?: boolean
}

/** Kind of a design, read from the store at call time. */
function designTypeOf(id: string | null | undefined): DesignType {
  return useDesignStore.getState().designs.find((d) => d.id === id)?.design_type ?? 'network'
}

/** Seed the canvas store for a load decision: real data, a deliberately empty canvas, or the demo. */
function applyCanvas(
  mode: CanvasLoadMode,
  canvas: { nodes: Node<NodeData>[]; edges: Edge<EdgeData>[] },
  look: { theme?: ThemeId; customStyle?: CustomStyleDef; floorMap?: FloorMapConfig | null; radial?: unknown },
) {
  const canvasStore = useCanvasStore.getState()
  const theme = useThemeStore.getState()
  if (mode !== 'demo') {
    if (look.theme) theme.setTheme(look.theme)
    if (look.customStyle) theme.setCustomStyle(look.customStyle)
  }
  // Cleared otherwise, so one design's floor plan never bleeds into the next.
  canvasStore.setFloorMap(mode === 'real' ? (look.floorMap ?? null) : null)
  // Same for the radial view: each design opens the way it was last saved.
  canvasStore.loadRadialView(mode === 'real' ? parseRadialView(look.radial) : DEFAULT_RADIAL_VIEW)
  if (mode === 'real') canvasStore.loadCanvas(canvas.nodes, canvas.edges)
  else if (mode === 'empty') canvasStore.loadCanvas([], [])
  else canvasStore.loadCanvas(demoNodes, demoEdges)
}

/**
 * Loading, saving and switching designs, for both canvas kinds and both modes.
 *
 * `loadedDesignId` is the design the in-memory canvas was loaded as. It trails
 * the selection during a switch, and autosave writes under it only, so one
 * design's canvas is never saved under another's id.
 */
export function useDesignCanvas({ standalone, isAuthenticated }: Options) {
  const activeDesignId = useDesignStore((s) => s.activeDesignId)
  const isRackDesign = useDesignStore((s) => s.activeDesignType) === 'rack'
  const canvasDirty = useCanvasStore((s) => s.hasUnsavedChanges)
  const editSeq = useCanvasStore((s) => s.editSeq)
  const rackDirty = useRackStore((s) => s.hasUnsavedChanges)
  const rackEditSeq = useRackStore((s) => s.editSeq)

  const [loadedDesignId, setLoadedDesignId] = useState<string | null>(null)
  const loadedDesignIdRef = useRef(loadedDesignId)
  useEffect(() => { loadedDesignIdRef.current = loadedDesignId }, [loadedDesignId])
  // The last load failed (backend down): shown as a banner, never masked by the demo.
  const [loadError, setLoadError] = useState(false)
  // The loaded canvas is the demo of a brand-new user.
  const [isNewUser, setIsNewUser] = useState(false)

  const loaded = useCallback((designId: string | null, newUser: boolean) => {
    setLoadError(false)
    setIsNewUser(newUser)
    setLoadedDesignId(designId)
  }, [])

  /** Save `designId` (the active one by default). False on failure: a switch must not load over it. */
  const save = useCallback(async (designId?: string, options?: SaveOptions): Promise<boolean> => {
    const saveDesignId = designId ?? useDesignStore.getState().activeDesignId
    const done = (message: string) => { if (!options?.silent) toast.success(message) }
    try {
      if (designTypeOf(saveDesignId) === 'rack') {
        // Named explicitly: the store refuses rather than write under another design.
        const ok = await useRackStore.getState().save(saveDesignId)
        if (ok) done('Rack canvas saved')
        else toast.error('Save failed')
        return ok
      }
      const { nodes, edges, floorMap, radialView, factsBaseline, markSaved } = useCanvasStore.getState()
      const { activeTheme, customStyle } = useThemeStore.getState()
      const radial = serializeRadialView(radialView)
      if (standalone) {
        if (!saveDesignId) return false
        // Floor plans need the backend's uploads: standalone never stores one.
        standaloneStorage.saveCanvas(saveDesignId, {
          nodes, edges, theme_id: activeTheme, custom_style: customStyle, ...(radial ? { radial } : {}),
        })
        if (DEMO) absorbCanvas(saveDesignId)
      } else {
        const viewport: Record<string, unknown> = { theme_id: activeTheme }
        if (floorMap) viewport.floor_map = floorMap
        if (radial) viewport.radial = radial
        await canvasApi.save({
          nodes: nodes.map((n) => serializeNode(n, factsBaseline[n.id])),
          edges: edges.map(serializeEdge),
          viewport,
          custom_style: customStyle,
          design_id: saveDesignId,
        })
      }
      markSaved()
      done('Canvas saved')
      return true
    } catch {
      toast.error('Save failed')
      return false
    }
  }, [standalone])

  const loadFromApi = useCallback(async (designId: string) => {
    let res
    try {
      res = await canvasApi.load(designId)
    } catch {
      // Leave the canvas and its provenance alone, so autosave cannot write an
      // empty canvas over real data.
      setLoadError(true)
      toast.error('Could not load canvas — backend not responding')
      return
    }
    const { nodes, edges, viewport, custom_style, initialized } = res.data
    const mode = decideCanvasLoad(nodes.length > 0, initialized === true)
    applyCanvas(mode, mode === 'real' ? deserializeApiCanvas(nodes as ApiNode[], edges as ApiEdge[]) : { nodes: [], edges: [] }, {
      theme: viewport?.theme_id as ThemeId | undefined,
      customStyle: custom_style as CustomStyleDef | undefined,
      floorMap: viewport?.floor_map as FloorMapConfig | undefined,
      radial: viewport?.radial,
    })
    loaded(designId, isNewUserCanvas(mode))
  }, [loaded])

  const loadFromStorage = useCallback((designId: string) => {
    const saved = standaloneStorage.loadCanvas(designId)
    // A stored entry, even empty, means the user saved it: no demo over a cleared canvas.
    const mode = decideCanvasLoad((saved?.nodes.length ?? 0) > 0, saved !== null)
    applyCanvas(mode, saved ? migrateClusterHandles(saved.nodes, saved.edges) : { nodes: [], edges: [] }, {
      theme: saved?.theme_id,
      customStyle: saved?.custom_style ?? undefined,
      radial: saved?.radial,
    })
    loaded(designId, isNewUserCanvas(mode))
  }, [loaded])

  /** Load whichever canvas the design holds; a rack design has its own store and endpoints. */
  const loadDesign = useCallback(async (designId: string) => {
    if (designTypeOf(designId) === 'rack') {
      await useRackStore.getState().loadDesign(designId)
      loaded(designId, false)
    } else if (standalone) {
      loadFromStorage(designId)
    } else {
      await loadFromApi(designId)
    }
  }, [standalone, loadFromApi, loadFromStorage, loaded])

  /** List the designs, then open the one in the URL, else the current, else the first. */
  const loadDesignsAndCanvas = useCallback(async () => {
    const { setDesigns, setActiveDesign } = useDesignStore.getState()
    const pick = (designs: { id: string }[]) => {
      const fromUrl = getDesignIdFromUrl()
      const known = fromUrl && designs.some((d) => d.id === fromUrl) ? fromUrl : null
      return known ?? useDesignStore.getState().activeDesignId ?? designs[0]?.id
    }
    try {
      const designs = standalone ? standaloneStorage.ensureSeed() : (await designsApi.list()).data
      setDesigns(designs)
      const targetId = pick(designs)
      if (!targetId) return
      setActiveDesign(targetId)
      await loadDesign(targetId)
    } catch {
      // No demo here either: it would pass an outage off as a new account.
      setLoadError(true)
      toast.error('Could not reach backend — check the server and retry')
    }
  }, [standalone, loadDesign])

  // Effects below read the latest callbacks through refs, so they fire on their
  // own trigger only (auth, design change), never on a callback's identity.
  const latest = useRef({ save, loadDesign, loadDesignsAndCanvas, isAuthenticated })
  useEffect(() => { latest.current = { save, loadDesign, loadDesignsAndCanvas, isAuthenticated } })

  const retryLoad = useCallback(() => {
    setLoadError(false)
    void latest.current.loadDesignsAndCanvas()
  }, [])

  // First load: at once in standalone, after sign-in otherwise.
  useEffect(() => {
    if (standalone || isAuthenticated) void latest.current.loadDesignsAndCanvas()
  }, [standalone, isAuthenticated])

  // A later change of design: save the one being left if it has edits, then load.
  const initialLoadDone = useRef(false)
  const previousDesignId = useRef<string | null>(null)
  // Set while reverting the selection after a failed save: that run only re-syncs.
  const reverting = useRef(false)
  useEffect(() => {
    if (reverting.current) {
      reverting.current = false
      previousDesignId.current = activeDesignId
      return
    }
    const ready = standalone || latest.current.isAuthenticated
    if (ready && activeDesignId && initialLoadDone.current) {
      const oldId = previousDesignId.current
      // A deleted design has nothing to save into.
      const oldStillExists = !!oldId && useDesignStore.getState().designs.some((d) => d.id === oldId)
      // Only a dirty design: a save replaces the server's copy, so saving one the
      // tab only looked at would wipe edits made elsewhere since it loaded.
      if (oldId && oldId !== activeDesignId && oldStillExists && outgoingDesignDirty(designTypeOf(oldId))) {
        const targetId = activeDesignId
        void latest.current.save(oldId).then((ok) => {
          if (ok) {
            void latest.current.loadDesign(targetId)
          } else {
            // Loading would overwrite the unsaved canvas: go back to the design on screen.
            toast.error('Switch cancelled — unsaved changes kept')
            reverting.current = true
            useDesignStore.getState().setActiveDesign(oldId)
          }
        })
      } else {
        void latest.current.loadDesign(activeDesignId)
      }
    }
    if (activeDesignId) {
      previousDesignId.current = activeDesignId
      initialLoadDone.current = true
    }
  }, [activeDesignId, standalone])

  // The URL names the open design, so a refresh or a shared link reopens it.
  useEffect(() => {
    if (activeDesignId) setDesignIdInUrl(activeDesignId)
  }, [activeDesignId])

  const [autosave, setAutosave] = useState<AutosaveSettings>(readAutosaveSettings)
  useEffect(() => subscribeAutosaveSettings(setAutosave), [])
  useAutosave({
    enabled: autosave.enabled,
    delaySeconds: autosave.delay,
    hasUnsavedChanges: isRackDesign ? rackDirty : canvasDirty,
    designId: loadedDesignId,
    // Re-armed by real edits only: status polling churns the node arrays.
    changeSignals: [isRackDesign ? rackEditSeq : editSeq],
    getLiveDesignId: () => loadedDesignIdRef.current,
    onSave: (designId) => { void latest.current.save(designId, { silent: true }) },
  })

  return { save, loadError, isNewUser, retryLoad }
}
