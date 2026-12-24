/**
 * Rack canvas store.
 *
 * Holds one rack design at a time: its racks, mounted gear, patches and the
 * Device Inventory entries offered to the tray. Persistence is explicit — the
 * user saves, like the logical canvas — and every mutating action marks the
 * canvas dirty.
 *
 * Unmounting a device never removes it from the inventory, mirroring how the
 * network canvas already treats inventory nodes.
 */
import { create } from 'zustand'
import { racksApi, scanApi } from '@/api/client'
import { generateUUID } from '@/utils/uuid'
import * as standaloneStorage from '@/utils/standaloneStorage'
import { DEMO } from '@/demo/mode'
import { demoRackInventory } from '@/demo/inventoryApi'
import {
  buildSavePayload,
  toCable,
  toInventoryDevice,
  toRack,
  toRackDevice,
} from '@/utils/rackSerializer'
import { deviceTypeForFaceplate, getFaceplate, suggestFaceplate } from './faceplates'
import { canPlace, clamp, findSlot, type Placement } from './layout'
import {
  RACK_COLUMNS,
  type Cable,
  type CableType,
  type CableVisibility,
  type InventoryDevice,
  type Port,
  type Rack,
  type RackDevice,
  type RackStyle,
} from '@/types'
import { demoCables, demoDevices, demoInventory, demoRacks } from './demoData'
import { readCableViewSettings, writeCableViewSettings } from './cableViewSettings'
import {
  CABLE_COLORS,
  DEFAULT_RACK_STYLE,
  MAX_LABEL_OFFSET,
  MAX_RACK_U,
  MIN_RACK_U,
  PATCH_PANEL_PORT_CABLES,
  PORT_CABLE_TYPE,
} from './rackDefaults'

export { CABLE_COLORS, DEFAULT_RACK_STYLE }

const STANDALONE = import.meta.env.VITE_STANDALONE === 'true'

const DEFAULT_VIEWPORT = { x: 0, y: 0, zoom: 1 }

/** Draft cable being drawn, port by port. */
interface CableDraft {
  deviceId: string
  portId: string
}

/**
 * Outcome of releasing a patch: it landed, it was refused (the port is full),
 * or the release was not a patch at all — a cancel, or the first click of a
 * click-then-click.
 */
export type PatchResult = 'patched' | 'refused' | 'none'

export interface Viewport {
  x: number
  y: number
  zoom: number
}

/**
 * A link already drawn on a logical canvas, offered as a starting patch.
 * Endpoints are canvas node ids, matched against `RackDevice.nodeId`.
 */
export interface NetworkLinkHint {
  from: string
  to: string
  type?: CableType
  label?: string
}

export interface NewInventoryDevice {
  label: string
  type?: string | null
  ip?: string | null
  mac?: string | null
}

interface RackState {
  /** Design currently loaded. Null before the first `loadDesign`. */
  designId: string | null
  racks: Rack[]
  devices: RackDevice[]
  cables: Cable[]
  inventory: InventoryDevice[]
  viewport: Viewport

  loading: boolean
  loadError: boolean
  hasUnsavedChanges: boolean
  /**
   * Bumped on every user edit. Autosave debounces on this rather than on the
   * arrays themselves, so a status refresh can't keep re-arming the timer.
   */
  editSeq: number

  // UI
  selectedDeviceId: string | null
  selectedRackId: string | null
  /** Cable picked in patch mode, so Delete/Backspace can unplug it. */
  selectedCableId: string | null
  hoveredDeviceId: string | null
  cableVisibility: CableVisibility
  /**
   * What the visibility was before patch mode forced cables on, so leaving
   * patch mode puts the canvas back the way the user had it. Cleared as soon
   * as the user picks a visibility by hand — their choice outlives the mode.
   */
  cableVisibilityBeforePatch: CableVisibility | null
  /**
   * Print cable annotation plates at all. A view setting, not an edit: off, a
   * dense rack shows its runs without the plates over the ports. The selected
   * cable keeps its plate — its panel is open and edits it.
   */
  cableLabelsVisible: boolean
  /** Port-picking mode: drag port to port, or click one then another. */
  cableMode: boolean
  cableDraft: CableDraft | null
  /**
   * A patch being dragged out of `cableDraft`'s port. `pointer` is in flow
   * coordinates, so the rubber band lives in the same space as the cables.
   * `moved` separates a drag from a plain click on the same port.
   */
  cableDrag: { pointer: { x: number; y: number } | null; moved: boolean } | null
  /**
   * Open editor dialogs. Device and rack settings live in modals, so any
   * component (sidebar, canvas, header) can open them without prop drilling.
   * `deviceId: null` means "add a device".
   */
  deviceEditor: { deviceId: string | null } | null
  rackEditorId: string | null

  // Persistence
  loadDesign: (designId: string) => Promise<void>
  refreshInventory: () => Promise<void>
  /**
   * Persist the rack state. `expectedDesignId` guards against saving under a
   * design the caller did not mean: it returns false, saving nothing, when the
   * store has moved on to another design.
   */
  save: (expectedDesignId?: string | null) => Promise<boolean>
  markSaved: () => void
  /** Add an inventory entry by hand, for hardware no scan can find. */
  createInventoryDevice: (input: NewInventoryDevice) => Promise<InventoryDevice | null>

  // Racks
  addRack: (partial?: Partial<Rack>) => string
  /**
   * Edit a rack. `uHeight` is clamped to `[MIN_RACK_U, MAX_RACK_U]`, and a
   * shrink relocates the mounts it would push above the top rail. Returns false
   * — leaving the rack untouched — when one of them has nowhere left to go.
   */
  updateRack: (id: string, patch: Partial<Omit<Rack, 'id'>>) => boolean
  updateRackStyle: (id: string, patch: Partial<RackStyle>) => void
  moveRack: (id: string, position: { x: number; y: number }) => void
  /** Removes the rack and every device mounted in it (inventory untouched). */
  removeRack: (id: string) => void

  // Devices
  /**
   * Mount an inventory entry. Returns the new device id, or null if no room.
   * `faceplateId` overrides the one suggested from the discovery type.
   */
  mountFromInventory: (
    inventoryId: string,
    rackId: string,
    desired: Partial<Placement> & { faceplateId?: string },
  ) => string | null
  /** Mount a rack-only accessory (blank panel, shelf…). */
  mountAccessory: (faceplateId: string, rackId: string, desired: Partial<Placement>) => string | null
  moveDevice: (deviceId: string, rackId: string, desired: Placement) => boolean
  /**
   * Patch a mounted device. A geometry change that no longer fits where it is
   * relocates to the nearest free slot rather than being dropped; `false` means
   * the rack had no room at all and nothing changed.
   */
  updateDevice: (id: string, patch: Partial<Omit<RackDevice, 'id' | 'ports'>>) => boolean
  /**
   * Point a mount at another Device Inventory entry, picked by hand.
   *
   * A mount created from the rack carries a placeholder entry of its own, and
   * discovery only *guesses* the canvas node behind an entry (IEEE, then IP) —
   * so the way to give a plate real facts is to point it at the inventory row
   * discovery already filled in. The mount adopts that row's node, status and
   * (unless the user renamed the plate) label.
   *
   * The placeholder left behind is deleted when the rack created it and no
   * other mount uses it; a row from discovery or from the user is never touched.
   * `false` means the target is not a device mount, the entry is unknown, or it
   * is already mounted elsewhere in this design.
   */
  relinkDevice: (deviceId: string, entryId: string) => Promise<boolean>
  /**
   * Drop an inventory entry the rack created and no longer mounts.
   *
   * Deletes the Device Inventory row for real, so it stops showing under the
   * **Rack devices** filter. Refuses any row the rack did not create, and any
   * row a mount still stands for. Not an edit of the canvas — nothing to save.
   */
  discardInventoryDevice: (entryId: string) => Promise<boolean>
  /** Unmounts from the rack. The inventory entry survives. */
  unmountDevice: (id: string) => void
  /** Swaps the plate, resizing to its U height — relocating if need be. */
  applyFaceplate: (deviceId: string, faceplateId: string) => boolean

  // Ports
  addPort: (deviceId: string, port: Omit<Port, 'id'>) => void
  updatePort: (deviceId: string, portId: string, patch: Partial<Omit<Port, 'id'>>) => void
  removePort: (deviceId: string, portId: string) => void
  /** Replace the whole port list, keeping ids of ports that carry one. */
  setPorts: (deviceId: string, ports: (Port | Omit<Port, 'id'>)[]) => void

  // Cables
  addCable: (
    from: CableDraft,
    to: CableDraft,
    options?: { type?: CableType; color?: string; label?: string },
  ) => string | null
  updateCable: (id: string, patch: Partial<Omit<Cable, 'id'>>) => void
  /**
   * Park a cable's annotation plate at `offset` from its run's midpoint, each
   * axis clamped to `MAX_LABEL_OFFSET`. `null` — or 0/0 — puts it back on the run.
   */
  moveCableLabel: (id: string, offset: { x: number; y: number } | null) => void
  removeCable: (id: string) => void
  /**
   * Seed patches from the logical canvas. Idempotent: a device pair already
   * cabled is skipped, so re-running after racking more gear adds only what is
   * missing instead of doubling what is there.
   */
  importCablesFromNetwork: (hints: NetworkLinkHint[]) => number

  // UI actions
  setViewport: (v: Viewport) => void
  selectDevice: (id: string | null) => void
  selectRack: (id: string | null) => void
  selectCable: (id: string | null) => void
  /** Unplug whatever is selected. No-op when nothing is. */
  removeSelectedCable: () => void
  hoverDevice: (id: string | null) => void
  setCableVisibility: (v: CableVisibility) => void
  setCableLabelsVisible: (visible: boolean) => void
  toggleCableMode: () => void
  pickPort: (deviceId: string, portId: string) => void
  /**
   * Press on a port: arms it as the cable source, or — when another port is
   * already armed — closes the patch, so click-then-click still works.
   */
  startCableDrag: (deviceId: string, portId: string) => PatchResult
  moveCableDrag: (pointer: { x: number; y: number }) => void
  /**
   * Release: patch onto `target`, or drop the draft if the pointer travelled.
   *
   * Reports what the release did so the UI can say why nothing appeared — a
   * refused patch used to vanish without a word.
   */
  endCableDrag: (target: CableDraft | null) => PatchResult
  cancelCableDraft: () => void
  openDeviceEditor: (deviceId?: string | null) => void
  closeDeviceEditor: () => void
  openRackEditor: (rackId: string) => void
  closeRackEditor: () => void
  /** Seed the demo rack. Used by tests and by the empty-canvas sample button. */
  loadDemo: () => void
  reset: () => void
}

function withIds(ports: Omit<Port, 'id'>[]): Port[] {
  return ports.map((p) => ({ ...p, id: generateUUID() }))
}

function emptyState() {
  // The viewer's last cable view, not the default: a reload or a design switch
  // must not throw away what they picked in the header.
  const view = readCableViewSettings()
  return {
    designId: null,
    racks: [] as Rack[],
    devices: [] as RackDevice[],
    cables: [] as Cable[],
    inventory: [] as InventoryDevice[],
    viewport: { ...DEFAULT_VIEWPORT },
    loading: false,
    loadError: false,
    hasUnsavedChanges: false,
    editSeq: 0,
    selectedDeviceId: null,
    selectedRackId: null,
    selectedCableId: null,
    hoveredDeviceId: null,
    cableVisibility: view.visibility,
    cableVisibilityBeforePatch: null,
    cableLabelsVisible: view.labelsVisible,
    cableMode: false,
    cableDraft: null,
    cableDrag: null,
    deviceEditor: null,
    rackEditorId: null,
  }
}

/**
 * Which devices in `inventory` are already mounted in this design.
 * Recomputed on every load and mount so the tray never goes stale.
 */
function withRackedFlags(inventory: InventoryDevice[], devices: RackDevice[]): InventoryDevice[] {
  const mounted = new Set(devices.map((d) => d.deviceId).filter(Boolean))
  return inventory.map((item) => ({ ...item, racked: mounted.has(item.id) }))
}

/**
 * The inventory of a standalone rack: its own list, or the shared one in the
 * live demo. Kept out of the `try` that calls it, where the bundler would not
 * drop the demo from other builds.
 */
function standaloneInventory(stored: standaloneStorage.StandaloneRackCanvas | null): InventoryDevice[] {
  return DEMO ? demoRackInventory(stored) : stored?.inventory ?? []
}

/**
 * Mirror a mount's front panel onto the inventory entry it stands for.
 *
 * The inventory row owns the rack modelisation (plate, size, colour, ports), so
 * a mount edit has to reach it — otherwise a second rack showing the same device
 * would keep the old panel until the next reload, and the tray would seed a new
 * mount from stale data. The backend does the same write-through on save; this
 * keeps the open session consistent in the meantime.
 *
 * Size is the exception: the backend applies the row's height and width to a
 * mount only where they still fit that rack, so a mount can legitimately show
 * less than the row holds. Mirroring an unchanged size back would shrink the
 * device everywhere else, so only a size this edit actually changed travels —
 * `before` is the mount as it stood, and equal means untouched.
 *
 * Standalone has no inventory row to own anything, so ports stay per mount there.
 */
function withDeviceModel(
  inventory: InventoryDevice[],
  device: RackDevice | undefined,
  before?: RackDevice,
): InventoryDevice[] {
  if (STANDALONE || !device?.deviceId) return inventory
  return inventory.map((item) => {
    if (item.id !== device.deviceId) return item
    const resized = !before || before.uHeight !== device.uHeight
    const rewidened = !before || before.colSpan !== device.colSpan
    return {
      ...item,
      rackModel: {
        faceplateId: device.faceplateId,
        uHeight: resized ? device.uHeight : item.rackModel?.uHeight ?? device.uHeight,
        colSpan: rewidened ? device.colSpan : item.rackModel?.colSpan ?? device.colSpan,
        color: device.color ?? null,
        textColor: device.textColor,
        bayColor: device.bayColor,
        ports: device.ports,
      },
    }
  })
}

export const useRackStore = create<RackState>((set, get) => {
  /** Apply a state patch and mark the canvas dirty. */
  const edit = (patch: Partial<RackState> | ((s: RackState) => Partial<RackState>)) =>
    set((s) => ({
      ...(typeof patch === 'function' ? patch(s) : patch),
      hasUnsavedChanges: true,
      editSeq: s.editSeq + 1,
    }))

  return {
    ...emptyState(),

    // --- Persistence --------------------------------------------------------
    loadDesign: async (designId) => {
      set({ ...emptyState(), designId, loading: true })
      try {
        if (STANDALONE) {
          const stored = standaloneStorage.loadRackCanvas(designId)
          const devices = stored?.devices ?? []
          set({
            racks: stored?.racks ?? [],
            devices,
            cables: stored?.cables ?? [],
            inventory: withRackedFlags(standaloneInventory(stored), devices),
            viewport: stored?.viewport ?? { ...DEFAULT_VIEWPORT },
            loading: false,
            hasUnsavedChanges: false,
          })
          return
        }

        const [state, inventory] = await Promise.all([
          racksApi.load(designId),
          racksApi.inventory(designId),
        ])
        // A design switch may have completed while these were in flight.
        if (get().designId !== designId) return
        const devices = state.data.devices.map(toRackDevice)
        set({
          racks: state.data.racks.map(toRack),
          devices,
          cables: state.data.cables.map(toCable),
          inventory: withRackedFlags(inventory.data.items.map(toInventoryDevice), devices),
          viewport: {
            x: state.data.viewport?.x ?? 0,
            y: state.data.viewport?.y ?? 0,
            zoom: state.data.viewport?.zoom ?? 1,
          },
          loading: false,
          hasUnsavedChanges: false,
        })
      } catch {
        if (get().designId !== designId) return
        set({ loading: false, loadError: true })
      }
    },

    refreshInventory: async () => {
      const { designId, devices } = get()
      if (!designId || STANDALONE) return
      try {
        const res = await racksApi.inventory(designId)
        if (get().designId !== designId) return
        set({ inventory: withRackedFlags(res.data.items.map(toInventoryDevice), devices) })
      } catch {
        // The tray keeps whatever it already had; racking still works.
      }
    },

    save: async (expectedDesignId) => {
      const { designId, racks, devices, cables, viewport, inventory } = get()
      if (!designId) return false
      // The design-switch flow saves the *old* design before loading the new
      // one. This store writes whatever it currently holds, so a switch landing
      // mid-flight would persist the wrong design and drop the other's edits.
      if (expectedDesignId && expectedDesignId !== designId) return false
      try {
        if (STANDALONE) {
          standaloneStorage.saveRackCanvas(designId, { racks, devices, cables, viewport, inventory })
        } else {
          await racksApi.save(buildSavePayload(designId, racks, devices, cables, viewport))
        }
        set({ hasUnsavedChanges: false })
        return true
      } catch {
        return false
      }
    },

    markSaved: () => set({ hasUnsavedChanges: false }),

    createInventoryDevice: async ({ label, type = null, ip = null, mac = null }) => {
      const item: InventoryDevice = {
        id: generateUUID(),
        label,
        type,
        // What the POST below files it under, mirrored locally so a relink can
        // tell this placeholder from a row discovery or the user owns.
        discoverySource: 'rack',
        ip,
        status: 'unknown',
        nodeId: null,
        racked: false,
        suggestedFaceplateId: suggestFaceplate(type),
      }
      if (!STANDALONE) {
        try {
          const res = await scanApi.createPending({
            hostname: label,
            ip,
            mac,
            suggested_type: type,
            // Files it under "Rack devices" in the Device Inventory, and keeps
            // it off the logical canvases.
            discovery_source: 'rack',
          })
          item.id = res.data.id
        } catch {
          return null
        }
      }
      // Standalone keeps its inventory in the rack canvas blob, so this entry is
      // only durable once the canvas is saved.
      edit((s) => ({ inventory: [...s.inventory, item] }))
      return item
    },

    // --- Racks --------------------------------------------------------------
    addRack: (partial) => {
      const id = partial?.id ?? generateUUID()
      const count = get().racks.length
      const rack: Rack = {
        id,
        name: `Rack ${count + 1}`,
        uHeight: 24,
        widthStandard: '19',
        numbering: 'bottom-up',
        style: { ...DEFAULT_RACK_STYLE },
        position: { x: 80 + count * 620, y: 60 },
        ...partial,
      }
      edit((s) => ({ racks: [...s.racks, rack], selectedRackId: id }))
      return id
    },

    updateRack: (id, patch) => {
      const { racks, devices } = get()
      const rack = racks.find((r) => r.id === id)
      if (!rack) return false

      const next: Rack = { ...rack, ...patch }
      if (patch.uHeight !== undefined) {
        // The modal's min/max are hints the browser does not enforce on typed
        // input, and the height reached the store raw: 999 made every save fail
        // the backend's 1..100 check with no cause shown, and a shrink left
        // mounts drawn above the chassis with no way to drag them back.
        next.uHeight = clamp(Math.round(patch.uHeight) || MIN_RACK_U, MIN_RACK_U, MAX_RACK_U)
      }

      let relocated = devices
      if (next.uHeight < rack.uHeight) {
        const mounted = devices.filter((d) => d.rackId === id)
        const pushedOut = mounted.filter((d) => d.uStart + d.uHeight - 1 > next.uHeight)
        if (pushedOut.length > 0) {
          const moved = new Map<string, RackDevice>()
          // Place them one at a time against the layout decided so far, so two
          // relocated mounts cannot be handed the same slot.
          let settled = mounted.filter((d) => !pushedOut.includes(d))
          for (const device of pushedOut) {
            const slot = findSlot(next, settled, { ...device, uStart: next.uHeight }, device.id)
            // Nowhere left to put it: refuse the whole edit rather than drop a
            // mount off the rack, the same way a device resize refuses.
            if (!slot) return false
            const placed = { ...device, ...slot }
            settled = [...settled, placed]
            moved.set(device.id, placed)
          }
          relocated = devices.map((d) => moved.get(d.id) ?? d)
        }
      }

      edit(() => ({
        racks: racks.map((r) => (r.id === id ? next : r)),
        devices: relocated,
      }))
      return true
    },

    updateRackStyle: (id, patch) =>
      edit((s) => ({
        racks: s.racks.map((r) => (r.id === id ? { ...r, style: { ...r.style, ...patch } } : r)),
      })),

    moveRack: (id, position) =>
      edit((s) => ({ racks: s.racks.map((r) => (r.id === id ? { ...r, position } : r)) })),

    removeRack: (id) =>
      edit((s) => {
        const doomed = new Set(s.devices.filter((d) => d.rackId === id).map((d) => d.id))
        const devices = s.devices.filter((d) => d.rackId !== id)
        return {
          racks: s.racks.filter((r) => r.id !== id),
          devices,
          cables: s.cables.filter(
            (c) => !doomed.has(c.from.deviceId) && !doomed.has(c.to.deviceId),
          ),
          inventory: withRackedFlags(s.inventory, devices),
          selectedRackId: s.selectedRackId === id ? null : s.selectedRackId,
          rackEditorId: s.rackEditorId === id ? null : s.rackEditorId,
          deviceEditor: s.deviceEditor && doomed.has(s.deviceEditor.deviceId ?? '') ? null : s.deviceEditor,
        }
      }),

    // --- Devices ------------------------------------------------------------
    mountFromInventory: (inventoryId, rackId, desired) => {
      const { racks, devices, inventory } = get()
      const rack = racks.find((r) => r.id === rackId)
      const item = inventory.find((i) => i.id === inventoryId)
      if (!rack || !item) return null

      // A device already modelled in another rack keeps that front panel — the
      // inventory row owns it. Only a never-racked device falls back to the
      // plate its type suggests.
      const model = STANDALONE ? null : item.rackModel ?? null
      const plate = getFaceplate(desired.faceplateId ?? model?.faceplateId ?? item.suggestedFaceplateId)
      const modelled = model?.faceplateId === plate.id ? model : null
      const slot = findSlot(rack, devices, {
        uStart: desired.uStart ?? 1,
        uHeight: desired.uHeight ?? modelled?.uHeight ?? plate.uHeight,
        colStart: desired.colStart ?? 0,
        colSpan: desired.colSpan ?? modelled?.colSpan ?? plate.colSpan,
      })
      if (!slot) return null

      const device: RackDevice = {
        id: generateUUID(),
        rackId,
        deviceId: item.id,
        nodeId: item.nodeId,
        label: item.label,
        status: item.status,
        faceplateId: plate.id,
        color: modelled?.color ?? undefined,
        textColor: modelled?.textColor ?? undefined,
        bayColor: modelled?.bayColor ?? undefined,
        // Port ids are reused as-is: they are the device's, not the mount's, and
        // nothing outside this design's cables refers to them.
        ports: modelled ? modelled.ports.map((port) => ({ ...port })) : withIds(plate.ports),
        ...slot,
      }
      edit((s) => {
        const next = [...s.devices, device]
        return {
          devices: next,
          inventory: withRackedFlags(s.inventory, next),
          selectedDeviceId: device.id,
        }
      })
      return device.id
    },

    mountAccessory: (faceplateId, rackId, desired) => {
      const { racks, devices } = get()
      const rack = racks.find((r) => r.id === rackId)
      if (!rack) return null

      const plate = getFaceplate(faceplateId)
      const slot = findSlot(rack, devices, {
        uStart: desired.uStart ?? 1,
        uHeight: desired.uHeight ?? plate.uHeight,
        colStart: desired.colStart ?? 0,
        colSpan: desired.colSpan ?? plate.colSpan,
      })
      if (!slot) return null

      const device: RackDevice = {
        id: generateUUID(),
        rackId,
        deviceId: null,
        nodeId: null,
        label: plate.label,
        status: 'unknown',
        faceplateId: plate.id,
        ports: withIds(plate.ports),
        ...slot,
      }
      edit((s) => ({ devices: [...s.devices, device], selectedDeviceId: device.id }))
      return device.id
    },

    moveDevice: (deviceId, rackId, desired) => {
      const { racks, devices } = get()
      const rack = racks.find((r) => r.id === rackId)
      if (!rack) return false
      if (!canPlace(rack, devices, desired, deviceId)) return false
      edit((s) => ({
        devices: s.devices.map((d) => (d.id === deviceId ? { ...d, rackId, ...desired } : d)),
      }))
      return true
    },

    updateDevice: (id, patch) => {
      const { devices, racks } = get()
      const device = devices.find((d) => d.id === id)
      const rack = device && racks.find((r) => r.id === (patch.rackId ?? device.rackId))
      if (!device || !rack) return false

      const next = { ...device, ...patch }
      const geometryChanged =
        next.uStart !== device.uStart ||
        next.uHeight !== device.uHeight ||
        next.colStart !== device.colStart ||
        next.colSpan !== device.colSpan
      if (geometryChanged && !canPlace(rack, devices, next, id)) {
        // Growing a device usually collides with whatever sits above it. Move it
        // to the nearest slot that takes the new size instead of ignoring the
        // edit — a silent no-op reads as "the field is locked".
        const slot = findSlot(rack, devices, next, id)
        if (!slot) return false
        Object.assign(next, slot)
      }
      edit((s) => {
        const devicesNext = s.devices.map((d) => (d.id === id ? next : d))
        return { devices: devicesNext, inventory: withDeviceModel(s.inventory, next, device) }
      })
      return true
    },

    relinkDevice: async (deviceId, entryId) => {
      const { devices, inventory } = get()
      const device = devices.find((d) => d.id === deviceId)
      // Accessories are rack furniture with no inventory row behind them, so
      // there is nothing to repoint.
      if (!device?.deviceId) return false
      const entry = inventory.find((i) => i.id === entryId)
      if (!entry) return false
      if (entry.id === device.deviceId) return true
      // One inventory entry, one mount: two plates claiming the same device
      // would both follow its status and both answer to its links.
      if (devices.some((d) => d.id !== deviceId && d.deviceId === entry.id)) return false

      const previous = inventory.find((i) => i.id === device.deviceId)
      edit((s) => {
        const next = s.devices.map((d) =>
          d.id === deviceId
            ? {
                ...d,
                deviceId: entry.id,
                nodeId: entry.nodeId,
                // A plate the user renamed keeps its name; one still wearing the
                // old entry's name follows the new entry, or the rename would
                // have to be undone by hand every time.
                label: !previous || d.label === previous.label ? entry.label : d.label,
                // `auto` is a choice about *how* to resolve the status, not a
                // status — it survives the swap; a pinned colour follows the
                // entry, as it did when the mount was created.
                status: d.status === 'auto' ? d.status : entry.status,
              }
            : d,
        )
        return { devices: next, inventory: withRackedFlags(s.inventory, next) }
      })

      // The placeholder the rack created for this plate now stands for nothing.
      // `discardInventoryDevice` re-reads the state this edit just wrote, so it
      // sees the mount already repointed and only the rows it owns.
      if (previous) await get().discardInventoryDevice(previous.id)
      return true
    },

    discardInventoryDevice: async (entryId) => {
      const { devices, inventory } = get()
      const entry = inventory.find((i) => i.id === entryId)
      // Never delete a row another plate still stands for, and never one the
      // rack did not create — discovery and the user own theirs.
      if (!entry || entry.discoverySource !== 'rack') return false
      if (devices.some((d) => d.deviceId === entryId)) return false

      if (!STANDALONE) {
        try {
          await scanApi.deletePending(entryId)
        } catch {
          // The row survives in the Device Inventory, where the user can remove
          // it; the relink that triggered this already stands.
          return false
        }
      }
      set((s) => ({ inventory: s.inventory.filter((i) => i.id !== entryId) }))
      return true
    },

    unmountDevice: (id) =>
      edit((s) => {
        const devices = s.devices.filter((d) => d.id !== id)
        return {
          devices,
          cables: s.cables.filter((c) => c.from.deviceId !== id && c.to.deviceId !== id),
          inventory: withRackedFlags(s.inventory, devices),
          selectedDeviceId: s.selectedDeviceId === id ? null : s.selectedDeviceId,
          deviceEditor: s.deviceEditor?.deviceId === id ? null : s.deviceEditor,
        }
      }),

    applyFaceplate: (deviceId, faceplateId) => {
      const { devices, racks } = get()
      const device = devices.find((d) => d.id === deviceId)
      const rack = device && racks.find((r) => r.id === device.rackId)
      if (!device || !rack) return false

      const plate = getFaceplate(faceplateId)
      const resized = {
        ...device,
        faceplateId,
        uHeight: plate.uHeight,
        colSpan: plate.colSpan,
        colStart: Math.min(device.colStart, RACK_COLUMNS - plate.colSpan),
        ports: withIds(plate.ports),
      }
      if (!canPlace(rack, devices, resized, deviceId)) {
        // A taller plate almost always overlaps the neighbour above. Relocate
        // rather than keep the old height — otherwise swapping a 1U plate for a
        // 2U one looks like it did nothing.
        const slot = findSlot(rack, devices, resized, deviceId)
        if (!slot) return false
        Object.assign(resized, slot)
      }
      edit((s) => ({
        devices: s.devices.map((d) => (d.id === deviceId ? resized : d)),
        // The old ports are gone, so their patches have no endpoint left.
        cables: s.cables.filter((c) => c.from.deviceId !== deviceId && c.to.deviceId !== deviceId),
      }))
      return true
    },

    // --- Ports --------------------------------------------------------------
    addPort: (deviceId, port) =>
      edit((s) => ({
        devices: s.devices.map((d) =>
          d.id === deviceId ? { ...d, ports: [...d.ports, { ...port, id: generateUUID() }] } : d,
        ),
      })),

    updatePort: (deviceId, portId, patch) =>
      edit((s) => ({
        devices: s.devices.map((d) =>
          d.id === deviceId
            ? { ...d, ports: d.ports.map((p) => (p.id === portId ? { ...p, ...patch } : p)) }
            : d,
        ),
      })),

    removePort: (deviceId, portId) =>
      edit((s) => ({
        devices: s.devices.map((d) =>
          d.id === deviceId ? { ...d, ports: d.ports.filter((p) => p.id !== portId) } : d,
        ),
        cables: s.cables.filter(
          (c) =>
            !(c.from.deviceId === deviceId && c.from.portId === portId) &&
            !(c.to.deviceId === deviceId && c.to.portId === portId),
        ),
      })),

    setPorts: (deviceId, ports) =>
      edit((s) => {
        const next: Port[] = ports.map((p) => ('id' in p ? p : { ...p, id: generateUUID() }))
        const kept = new Set(next.map((p) => p.id))
        const devicesNext = s.devices.map((d) => (d.id === deviceId ? { ...d, ports: next } : d))
        return {
          devices: devicesNext,
          inventory: withDeviceModel(
            s.inventory,
            devicesNext.find((d) => d.id === deviceId),
            s.devices.find((d) => d.id === deviceId),
          ),
          cables: s.cables.filter(
            (c) =>
              !(c.from.deviceId === deviceId && !kept.has(c.from.portId)) &&
              !(c.to.deviceId === deviceId && !kept.has(c.to.portId)),
          ),
        }
      }),

    // --- Cables -------------------------------------------------------------
    addCable: (from, to, options) => {
      const { devices, cables } = get()
      if (from.deviceId === to.deviceId && from.portId === to.portId) return null

      const hasPort = (ref: CableDraft) =>
        devices.some((d) => d.id === ref.deviceId && d.ports.some((p) => p.id === ref.portId))
      if (!hasPort(from) || !hasPort(to)) return null

      // A physical port takes one cable — except a patch panel's, which is a
      // pass-through: the run from the wall lands on the rear of the port and
      // the patch to the switch on its front. The canvas draws one face, so
      // both sides hang off the same port and the limit is two.
      const cablesOn = (ref: CableDraft) =>
        cables.filter(
          (c) =>
            (c.from.deviceId === ref.deviceId && c.from.portId === ref.portId) ||
            (c.to.deviceId === ref.deviceId && c.to.portId === ref.portId),
        ).length
      const portLimit = (ref: CableDraft) => {
        const device = devices.find((d) => d.id === ref.deviceId)!
        return deviceTypeForFaceplate(device.faceplateId) === 'patch_panel'
          ? PATCH_PANEL_PORT_CABLES
          : 1
      }
      if (cablesOn(from) >= portLimit(from) || cablesOn(to) >= portLimit(to)) return null

      // Fibre vs copper follows the port the patch starts from.
      const fromPort = devices
        .find((d) => d.id === from.deviceId)!
        .ports.find((p) => p.id === from.portId)!
      const type = options?.type ?? PORT_CABLE_TYPE[fromPort.type]
      const cable: Cable = {
        id: generateUUID(),
        type,
        color: options?.color ?? CABLE_COLORS[type],
        label: options?.label,
        from,
        to,
      }
      edit((s) => ({ cables: [...s.cables, cable] }))
      return cable.id
    },

    updateCable: (id, patch) =>
      edit((s) => ({ cables: s.cables.map((c) => (c.id === id ? { ...c, ...patch } : c)) })),

    moveCableLabel: (id, offset) => {
      const bound = (v: number) =>
        Number.isFinite(v) ? clamp(v, -MAX_LABEL_OFFSET, MAX_LABEL_OFFSET) : 0
      const next = offset && { x: bound(offset.x), y: bound(offset.y) }
      const labelOffset = next && (next.x !== 0 || next.y !== 0) ? next : undefined
      const current = get().cables.find((c) => c.id === id)
      // Nothing moved — a plate released where it was picked up is no edit.
      if (!current || (current.labelOffset?.x === labelOffset?.x && current.labelOffset?.y === labelOffset?.y)) return
      get().updateCable(id, { labelOffset })
    },

    removeCable: (id) =>
      edit((s) => ({
        cables: s.cables.filter((c) => c.id !== id),
        selectedCableId: s.selectedCableId === id ? null : s.selectedCableId,
      })),

    importCablesFromNetwork: (hints) => {
      const { devices } = get()
      // Idempotent by construction rather than by a "done" flag: a flag lives in
      // memory only, so a reload re-armed the import and every logical link got
      // a second cable on the next free pair of ports. A pair already patched is
      // skipped instead, whichever ports carry it, which also makes a re-run
      // after racking more gear do the useful half of the work.
      const pairKey = (x: string, y: string) => [x, y].sort().join('|')
      const patched = new Set(get().cables.map((c) => pairKey(c.from.deviceId, c.to.deviceId)))

      let created = 0
      for (const hint of hints) {
        const a = devices.find((d) => d.nodeId === hint.from)
        const b = devices.find((d) => d.nodeId === hint.to)
        if (!a || !b || patched.has(pairKey(a.id, b.id))) continue
        const usedPorts = new Set(
          get().cables.flatMap((c) => [
            `${c.from.deviceId}:${c.from.portId}`,
            `${c.to.deviceId}:${c.to.portId}`,
          ]),
        )
        // Prefer a port the cable could actually be plugged into: a fibre link
        // landing on two RJ45 jacks draws an amber run across copper ports. Any
        // free port still beats no patch at all when the plate has none.
        const freePort = (device: typeof a) => {
          const free = device.ports.filter((p) => !usedPorts.has(`${device.id}:${p.id}`))
          return free.find((p) => PORT_CABLE_TYPE[p.type] === hint.type) ?? free[0]
        }
        const pa = freePort(a)
        const pb = freePort(b)
        if (!pa || !pb) continue
        const id = get().addCable(
          { deviceId: a.id, portId: pa.id },
          { deviceId: b.id, portId: pb.id },
          { type: hint.type, label: hint.label },
        )
        if (id) {
          created++
          patched.add(pairKey(a.id, b.id))
        }
      }
      return created
    },

    // --- UI -----------------------------------------------------------------
    // Pan/zoom is persisted, but nudging the view is not an edit worth a Save
    // badge — the logical canvas treats the viewport the same way.
    setViewport: (v) => set({ viewport: v }),
    selectDevice: (id) => set({ selectedDeviceId: id, selectedRackId: null, selectedCableId: null }),
    selectRack: (id) => set({ selectedRackId: id, selectedDeviceId: null, selectedCableId: null }),
    // A cable and a mount both drive the right rail, so picking one drops the
    // other — two panels can't share the slot.
    selectCable: (id) =>
      set(id ? { selectedCableId: id, selectedDeviceId: null, selectedRackId: null } : { selectedCableId: null }),

    removeSelectedCable: () => {
      const id = get().selectedCableId
      if (!id) return
      get().removeCable(id)
    },
    hoverDevice: (id) => set({ hoveredDeviceId: id }),
    // Only a pick made by hand is remembered; patch mode forcing every cable on
    // (`toggleCableMode`) goes through `set` directly and is never written.
    setCableVisibility: (v) => {
      writeCableViewSettings({ visibility: v })
      set({ cableVisibility: v, cableVisibilityBeforePatch: null })
    },
    setCableLabelsVisible: (visible) => {
      writeCableViewSettings({ labelsVisible: visible })
      set({ cableLabelsVisible: visible })
    },

    toggleCableMode: () =>
      set((s) => {
        const entering = !s.cableMode
        return {
          cableMode: entering,
          cableDraft: null,
          cableDrag: null,
          selectedCableId: null,
          // Patch mode forces every cable on; leaving it hands the canvas back
          // to whatever the user was looking at before.
          cableVisibility: entering
            ? 'always'
            : (s.cableVisibilityBeforePatch ?? s.cableVisibility),
          cableVisibilityBeforePatch: entering ? s.cableVisibility : null,
        }
      }),

    pickPort: (deviceId, portId) => {
      const { cableDraft } = get()
      if (!cableDraft) {
        set({ cableDraft: { deviceId, portId } })
        return
      }
      get().addCable(cableDraft, { deviceId, portId })
      set({ cableDraft: null })
    },

    startCableDrag: (deviceId, portId) => {
      const { cableDraft } = get()
      if (cableDraft) {
        const samePort = cableDraft.deviceId === deviceId && cableDraft.portId === portId
        // Pressing the armed port again disarms it; pressing another closes the
        // patch — that is the click-then-click flow, kept alongside dragging.
        // The press is where that patch is made, so it is also where a refusal
        // has to be reported; the release that follows has nothing left to do.
        const id = samePort ? null : get().addCable(cableDraft, { deviceId, portId })
        set({ cableDraft: null, cableDrag: null })
        if (samePort) return 'none'
        return id ? 'patched' : 'refused'
      }
      set({ cableDraft: { deviceId, portId }, cableDrag: { pointer: null, moved: false } })
      return 'none'
    },

    moveCableDrag: (pointer) => {
      if (!get().cableDrag) return
      set({ cableDrag: { pointer, moved: true } })
    },

    endCableDrag: (target) => {
      const { cableDrag, cableDraft } = get()
      if (!cableDrag) return 'none'
      const onAnotherPort =
        target &&
        cableDraft &&
        (target.deviceId !== cableDraft.deviceId || target.portId !== cableDraft.portId)
      if (onAnotherPort) {
        const id = get().addCable(cableDraft, target)
        set({ cableDraft: null, cableDrag: null })
        return id ? 'patched' : 'refused'
      }
      // A drag released on nothing is a cancel; a press that never moved is the
      // first half of a click-then-click patch, so the source stays armed.
      set(cableDrag.moved ? { cableDraft: null, cableDrag: null } : { cableDrag: null })
      return 'none'
    },

    cancelCableDraft: () => set({ cableDraft: null, cableDrag: null }),

    openDeviceEditor: (deviceId = null) =>
      set({ deviceEditor: { deviceId }, selectedDeviceId: deviceId }),
    closeDeviceEditor: () => set({ deviceEditor: null }),
    openRackEditor: (rackId) => set({ rackEditorId: rackId, selectedRackId: rackId }),
    closeRackEditor: () => set({ rackEditorId: null }),

    loadDemo: () => {
      const devices = demoDevices()
      set({
        ...emptyState(),
        designId: get().designId,
        racks: demoRacks(),
        devices,
        cables: demoCables(),
        inventory: withRackedFlags(demoInventory(), devices),
        hasUnsavedChanges: true,
      })
    },

    reset: () => set(emptyState()),
  }
})
