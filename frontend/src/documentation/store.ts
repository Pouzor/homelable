import { create } from 'zustand'

import { documentsApi } from '@/api/client'
import { DEMO } from '@/demo/mode'
import { isOverdue, withTags } from './frontmatter'
import { isDescendant } from './tree'
import type {
  Doc,
  DocBacklink,
  DocCoverage,
  DocRevision,
  DocSearchResult,
  DocumentSummary,
  GroupBy,
  ResolutionItem,
  UpdatePreview,
} from './types'

/**
 * Documentation state.
 *
 * Two rules shape this store. Saving is explicit — a body is never written to
 * the server on a timer, matching the canvas — and an unsaved body is mirrored
 * to localStorage so closing a tab or switching documents cannot lose an edit.
 * The draft is cleared the moment the save lands.
 */

// The tree owns the parentage walk; the store re-exports it because callers of
// `remove` and `move` reach for it from here.
export { isDescendant }

// The live demo is standalone too, but serves documents from the browser.
const STANDALONE = import.meta.env.VITE_STANDALONE === 'true' && !DEMO

const UI_KEY = 'homelable_docs_ui'
const DRAFT_PREFIX = 'homelable_docdraft:'

// The update preview is re-fetched for every decision, and those requests can
// overlap. `previewRequest` names the request currently in charge: only the
// latest, still aimed at the still-open document, may land its answer. Anything
// older is a merged body computed over decisions the user has already moved
// past — landing it would silently undo the preview on screen (responses can
// arrive out of order) or resurrect one after the review was cancelled. Every
// invalidation — closing the document, opening another, dropping the
// resolutions, starting an apply — bumps the counter as well, so an answer for
// a review nobody is looking at is discarded rather than installed.
let previewRequest = 0

// The resolutions an installed preview was merged under, kept in lockstep with
// it. `applyUpdate` refuses when the two drift apart — sending a newer set of
// resolutions against an older preview would land a merge nobody has seen.
let previewBinding: ResolutionItem[] = []

interface DraftRecord {
  body: string
  savedAt: number
  /** The document's `updated_at` when the draft was taken, to detect staleness. */
  base: string
}

export function draftKey(docId: string): string {
  return `${DRAFT_PREFIX}${docId}`
}

export function readDraft(docId: string): DraftRecord | null {
  try {
    const raw = localStorage.getItem(draftKey(docId))
    return raw ? (JSON.parse(raw) as DraftRecord) : null
  } catch {
    return null
  }
}

export function writeDraft(docId: string, record: DraftRecord): void {
  try {
    localStorage.setItem(draftKey(docId), JSON.stringify(record))
  } catch {
    // A full or blocked storage must never break editing.
  }
}

export function clearDraft(docId: string): void {
  try {
    localStorage.removeItem(draftKey(docId))
  } catch {
    // Ignored for the same reason.
  }
}

interface UiPrefs {
  groupBy: GroupBy
  expanded: string[]
  lastDocId: string | null
  treeWidth: number
}

const DEFAULT_UI: UiPrefs = { groupBy: DEMO ? 'type' : 'zone', expanded: [], lastDocId: null, treeWidth: 260 }

function readUi(): UiPrefs {
  try {
    const raw = localStorage.getItem(UI_KEY)
    return raw ? { ...DEFAULT_UI, ...(JSON.parse(raw) as Partial<UiPrefs>) } : DEFAULT_UI
  } catch {
    return DEFAULT_UI
  }
}

function writeUi(prefs: UiPrefs): void {
  try {
    localStorage.setItem(UI_KEY, JSON.stringify(prefs))
  } catch {
    // Preferences are a convenience; losing them is not an error.
  }
}

export interface DocsState {
  docs: DocumentSummary[]
  loaded: boolean
  loading: boolean
  loadError: string | null

  openDoc: Doc | null
  openLoading: boolean

  /** The update-from-device preview of the open document. Null when not comparing. */
  preview: UpdatePreview | null
  previewLoading: boolean
  /** The conflicts the user has decided on so far, keyed by change id. */
  resolutions: Record<string, ResolutionItem>
  /** Re-run the merge against the device, folding any pending resolutions in. */
  openUpdatePreview: () => Promise<UpdatePreview | null>
  /** Record one decision and refresh the merged body to show its effect. */
  setResolution: (id: string, item: ResolutionItem) => void
  /** Drop every decision made so far (closing the review). */
  clearResolutions: () => void
  /** Apply the reviewed merge. 'stale' means the document moved since the
   *  preview — the flow must re-open it rather than trusting the old one. */
  applyUpdate: () => Promise<'applied' | 'stale' | 'failed'>

  /** The body being edited. Null when not in edit mode. */
  draft: string | null
  dirty: boolean
  saving: boolean
  /** A recovered draft awaiting the user's yes or no. */
  pendingDraft: string | null

  revisions: DocRevision[]
  revisionsLoading: boolean
  /** A revision being read, alongside the current body. Null when not reading one. */
  revisionPreview: { revision: DocRevision; body: string } | null

  /** The documents linking to the open one. Inverted server-side. */
  backlinks: DocBacklink[]
  backlinksLoading: boolean

  coverage: DocCoverage | null
  search: DocSearchResult | null
  searching: boolean

  groupBy: GroupBy
  expanded: string[]
  treeWidth: number
  filter: string

  loadDocs: () => Promise<void>
  open: (id: string) => Promise<void>
  /** Open the document describing a device, writing one first if it has none. */
  openForDevice: (deviceId: string, fallbackTitle?: string) => Promise<boolean>
  /**
   * Open the homepage, whatever was open before — unless that document has
   * unsaved edits, or another one is already opening. False when it opened
   * nothing.
   */
  openHome: () => Promise<boolean>
  close: () => void

  startEdit: () => void
  setDraft: (body: string) => void
  cancelEdit: () => void
  save: () => Promise<boolean>
  acceptPendingDraft: () => void
  discardPendingDraft: () => void

  create: (input: {
    title: string
    kind?: string
    parentId?: string | null
    deviceId?: string | null
    nodeId?: string | null
    templateId?: string | null
  }) => Promise<Doc | null>
  rename: (id: string, title: string) => Promise<void>
  move: (id: string, parentId: string | null) => Promise<void>
  /** Rewrite the `tags:` list in the open document's frontmatter. */
  setTags: (tags: string[]) => Promise<boolean>
  toggleStar: (id: string) => Promise<void>
  /** The emoji the tree shows for a document; `null` restores the kind icon. */
  setIcon: (id: string, icon: string | null) => Promise<boolean>
  /** Make this page the homepage; the server takes the flag off the old one. */
  setHomepage: (id: string) => Promise<boolean>
  markReviewed: (id: string) => Promise<void>
  resyncFacts: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>

  loadRevisions: (id: string) => Promise<void>
  previewRevision: (revisionId: string) => Promise<void>
  closeRevisionPreview: () => void
  restore: (id: string, revisionId: string) => Promise<void>
  regenerate: (id: string) => Promise<boolean>

  loadBacklinks: (id: string) => Promise<void>
  loadCoverage: () => Promise<void>
  scaffold: (input: { deviceIds?: string[]; onlyWithNotes?: boolean }) => Promise<number>
  runSearch: (query: string) => Promise<void>
  clearSearch: () => void

  setGroupBy: (groupBy: GroupBy) => void
  toggleExpanded: (key: string) => void
  setExpanded: (keys: string[]) => void
  setTreeWidth: (width: number) => void
  setFilter: (filter: string) => void
}

function message(error: unknown, fallback: string): string {
  const detail = (error as { response?: { data?: { detail?: unknown } } })?.response?.data?.detail
  return typeof detail === 'string' ? detail : fallback
}

// The resolutions an installed preview was computed with. The preview id does
// not bind them — only the document and the live device — so apply must check
// that the decisions it would send are exactly the ones the merged body on
// screen was shown with. A decision made after the preview does not count;
// its own re-preview is what makes it part of the merge.
function sameResolutions(a: ResolutionItem[], b: ResolutionItem[]): boolean {
  if (a.length !== b.length) return false
  const byId = new Map(b.map((r) => [r.id, r]))
  return a.every((r) => {
    const other = byId.get(r.id)
    return other?.choice === r.choice && other?.custom === r.custom
  })
}

const initialUi = readUi()

export const useDocsStore = create<DocsState>()((set, get) => ({
  docs: [],
  loaded: false,
  loading: false,
  loadError: null,

  openDoc: null,
  openLoading: false,

  preview: null,
  previewLoading: false,
  resolutions: {},

  draft: null,
  dirty: false,
  saving: false,
  pendingDraft: null,

  revisions: [],
  revisionsLoading: false,
  revisionPreview: null,

  backlinks: [],
  backlinksLoading: false,

  coverage: null,
  search: null,
  searching: false,

  groupBy: initialUi.groupBy,
  expanded: initialUi.expanded,
  treeWidth: initialUi.treeWidth,
  filter: '',

  loadDocs: async () => {
    if (STANDALONE) {
      // Documents need the backend. Standalone shows the section empty with an
      // explanation rather than pretending to have loaded nothing.
      set({ loaded: true, docs: [], loadError: null })
      return
    }
    set({ loading: true, loadError: null })
    try {
      const { data } = await documentsApi.list()
      set({ docs: data, loaded: true, loading: false })
    } catch (error) {
      set({ loading: false, loaded: true, loadError: message(error, 'Could not load documents') })
    }
  },

  open: async (id) => {
    previewRequest++
    previewBinding = []
    set({
      openLoading: true,
      preview: null,
      previewLoading: false,
      resolutions: {},
      draft: null,
      dirty: false,
      pendingDraft: null,
      revisions: [],
      revisionsLoading: false,
      revisionPreview: null,
      backlinks: [],
    })
    try {
      const { data } = await documentsApi.get(id)
      // A draft newer than the stored document is unsaved work from a previous
      // session; offer it rather than silently applying or dropping it.
      const draft = readDraft(id)
      const stale = draft !== null && draft.base !== data.updated_at
      set({
        openDoc: data,
        openLoading: false,
        pendingDraft: draft && !stale && draft.body !== data.body ? draft.body : null,
      })
      if (draft && stale) clearDraft(id)
      writeUi({ ...readUi(), lastDocId: id })
      // Not awaited: the document renders now, the "Linked from" block fills in.
      void get().loadBacklinks(id)
    } catch (error) {
      set({ openLoading: false, loadError: message(error, 'Could not open that document') })
    }
  },

  // The entry point from outside the section: the canvas knows a device id and
  // nothing about documents. The list may never have been fetched — this is
  // reachable without ever opening Documentation — so load it first, and treat
  // a device with no document the way the tree does, by writing one from its
  // facts rather than showing an empty section.
  openForDevice: async (deviceId, fallbackTitle) => {
    if (STANDALONE) return false
    if (!get().loaded) await get().loadDocs()
    const existing = get().docs.find((doc) => doc.device_id === deviceId)
    if (existing) {
      await get().open(existing.id)
      return true
    }
    const created = await get().create({
      title: fallbackTitle?.trim() || 'Untitled device',
      kind: 'device',
      deviceId,
    })
    if (!created) return false
    await get().open(created.id)
    return true
  },

  openHome: async () => {
    if (STANDALONE) return false
    // Unsaved edits are never swapped out from under the user.
    const busy = () => get().openLoading || get().dirty
    if (busy()) return false
    if (!get().loaded) await get().loadDocs()
    // Something else may have opened a document while the list loaded.
    if (busy()) return false
    const home = get().docs.find((doc) => doc.is_homepage)
    if (!home) return false
    if (get().openDoc?.id === home.id) return true
    await get().open(home.id)
    return true
  },

  close: () => {
    previewRequest++
    previewBinding = []
    set({
      openDoc: null,
      preview: null,
      previewLoading: false,
      resolutions: {},
      draft: null,
      dirty: false,
      pendingDraft: null,
      revisions: [],
      revisionsLoading: false,
      revisionPreview: null,
      backlinks: [],
    })
  },

  // Update-from-device keeps its merge on the server: the preview endpoint
  // answers the same three bodies every time, with whatever the user has
  // decided so far folded in, so the merged body they see is never a local
  // guess — and the apply recomputes from scratch with the same resolutions,
  // so what the modal showed last is exactly what lands.
  openUpdatePreview: async () => {
    const openDoc = get().openDoc
    if (!openDoc) return null
    const request = ++previewRequest
    const docId = openDoc.id
    const bindings = Object.values(get().resolutions)
    set({ previewLoading: true })
    try {
      const { data } = await documentsApi.updatePreview(docId, bindings)
      // A response only wins if nothing newer was issued and its document is
      // still the one on screen. Out-of-order answers for older resolutions
      // would silently roll the review back; answers for a document the user
      // has left belong to a review nobody is looking at.
      if (request !== previewRequest || get().openDoc?.id !== docId) return null
      // The installed preview is bound to exactly the resolutions it was
      // issued with — a decision made after this request means a newer one.
      previewBinding = bindings
      set({ preview: data, previewLoading: false })
      return data
    } catch (error) {
      // The latest failure owns the screen: the merge it was trying to show is
      // gone, so the previous preview has no business being applied either.
      // A failure of a superseded request, by contrast, must not knock out the
      // newer preview (or the error of one it replaced).
      if (request !== previewRequest || get().openDoc?.id !== docId) return null
      previewBinding = []
      set({ preview: null, previewLoading: false, loadError: message(error, 'Could not compare this document with the device') })
      return null
    }
  },

  setResolution: (id, item) => {
    set((state) => ({ resolutions: { ...state.resolutions, [id]: item } }))
    void get().openUpdatePreview()
  },

  clearResolutions: () => {
    previewRequest++
    previewBinding = []
    // Any request still in flight for the old review is now ignored, so it
    // will never clear the loading flag itself — this has to.
    set({ resolutions: {}, preview: null, previewLoading: false })
  },

  applyUpdate: async () => {
    const { openDoc, preview, resolutions } = get()
    if (!openDoc || !preview) return 'failed'
    // Applying must never land a merge the user is not looking at: a preview
    // still loading (the decision it reflects has no perspective yet), one
    // with conflicts left open, or one computed over earlier decisions than
    // the ones stored now would all destroy exactly that guarantee.
    if (get().previewLoading) return 'failed'
    if (preview.unresolved.length > 0) return 'failed'
    if (!sameResolutions(Object.values(resolutions), previewBinding)) return 'failed'
    // The review is over: any preview still in flight is about a comparison
    // the user has stopped looking at. Bumping the counter keeps it quiet.
    const request = ++previewRequest
    set({ previewLoading: true })
    try {
      const { data } = await documentsApi.updateFromDevice(
        openDoc.id,
        preview.preview_id,
        Object.values(resolutions),
      )
      // The body a sync replaces is what the user was reading; any draft the
      // editor held belonged to that older body, so it goes with it.
      const stillCurrent = request === previewRequest && get().openDoc?.id === openDoc.id
      if (stillCurrent) previewBinding = []
      set((state) => {
        const docs = state.docs.map((d) => (d.id === data.id ? { ...d, ...data } : d))
        if (!stillCurrent) return { docs }
        return {
          openDoc: data,
          preview: null,
          previewLoading: false,
          resolutions: {},
          draft: null,
          dirty: false,
          docs,
        }
      })
      if (get().openDoc?.id === openDoc.id && get().revisions.length > 0) await get().loadRevisions(openDoc.id)
      return 'applied'
    } catch (error) {
      const stale = (error as { response?: { status?: number } })?.response?.status === 409
      // Navigation, cancellation, or a newer preview now owns the review.
      // The old apply still reports its outcome to its caller, but must not
      // overwrite that newer state when its response eventually arrives.
      if (request !== previewRequest || get().openDoc?.id !== openDoc.id) {
        return stale ? 'stale' : 'failed'
      }
      // A 409 voids the preview and the decisions that went with it: the flow
      // re-opens the document and compares fresh, and stale choices must not
      // ride along into a review built on a changed baseline.
      if (stale) {
        previewBinding = []
        set({ preview: null, resolutions: {}, previewLoading: false, loadError: message(error, 'Could not apply the update') })
      } else {
        set({ previewLoading: false, loadError: message(error, 'Could not apply the update') })
      }
      return stale ? 'stale' : 'failed'
    }
  },

  startEdit: () => {
    const doc = get().openDoc
    if (doc) set({ draft: doc.body, dirty: false })
  },

  setDraft: (body) => {
    const doc = get().openDoc
    set({ draft: body, dirty: doc ? body !== doc.body : false })
    if (doc) writeDraft(doc.id, { body, savedAt: Date.now(), base: doc.updated_at })
  },

  cancelEdit: () => {
    const doc = get().openDoc
    if (doc) clearDraft(doc.id)
    set({ draft: null, dirty: false })
  },

  save: async () => {
    const { openDoc, draft } = get()
    if (!openDoc || draft === null) return false
    set({ saving: true })
    try {
      const { data } = await documentsApi.update(openDoc.id, { body: draft })
      clearDraft(openDoc.id)
      set((state) => ({
        openDoc: data,
        draft: data.body,
        dirty: false,
        saving: false,
        docs: state.docs.map((d) => (d.id === data.id ? { ...d, ...data } : d)),
      }))
      return true
    } catch (error) {
      set({ saving: false, loadError: message(error, 'Could not save') })
      return false
    }
  },

  acceptPendingDraft: () => {
    const { pendingDraft, openDoc } = get()
    if (pendingDraft === null || !openDoc) return
    set({ draft: pendingDraft, dirty: pendingDraft !== openDoc.body, pendingDraft: null })
  },

  discardPendingDraft: () => {
    const doc = get().openDoc
    if (doc) clearDraft(doc.id)
    set({ pendingDraft: null })
  },

  create: async (input) => {
    try {
      const { data } = await documentsApi.create({
        title: input.title,
        kind: input.kind,
        parent_id: input.parentId ?? null,
        device_id: input.deviceId ?? null,
        node_id: input.nodeId ?? null,
        template_id: input.templateId ?? null,
      })
      // A folder has nothing to read or write, so it never takes the viewer:
      // swapping `openDoc` under a live `draft` would bind the editor — and its
      // next save — to the folder.
      set((state) => ({
        docs: [...state.docs, data],
        openDoc: data.kind === 'folder' ? state.openDoc : data,
      }))
      return data
    } catch (error) {
      set({ loadError: message(error, 'Could not create that document') })
      return null
    }
  },

  rename: async (id, title) => {
    const { data } = await documentsApi.update(id, { title })
    set((state) => ({
      docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
      openDoc: state.openDoc?.id === id ? data : state.openDoc,
    }))
  },

  move: async (id, parentId) => {
    const { data } = await documentsApi.update(id, { parent_id: parentId })
    set((state) => ({
      docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
      openDoc: state.openDoc?.id === id ? { ...state.openDoc, ...data } : state.openDoc,
    }))
  },

  // Tags are frontmatter, and the body is what owns them — the `tags` column is
  // a cache the server refills from it. So this rewrites the block and saves the
  // body, rather than patching a field the next body save would overwrite. It
  // writes straight through, like starring: a chip the user clicked off is not
  // a draft of the document.
  setTags: async (tags) => {
    const { openDoc } = get()
    if (!openDoc) return false
    const body = withTags(openDoc.body, tags)
    try {
      const { data } = await documentsApi.update(openDoc.id, { body })
      // The write moves `updated_at`, which would leave an unsaved draft looking
      // stale: `open` would drop it, and the user's words with it, for having
      // clicked a chip. Carry the draft forward instead, with the same rewrite
      // applied, so restoring it later keeps the tags rather than reverting them.
      const draft = readDraft(openDoc.id)
      if (draft) {
        writeDraft(openDoc.id, {
          body: withTags(draft.body, tags),
          savedAt: draft.savedAt,
          base: data.updated_at,
        })
      }
      set((state) => {
        // The list is keyed by id, so it takes the answer whichever document is
        // on screen by now. What is on screen is another matter: the user may
        // have moved on while this was in flight, and painting a stale document
        // and its draft over the current one is how the other handlers here
        // avoid ending up showing two documents at once.
        const docs = state.docs.map((d) => (d.id === data.id ? { ...d, ...data } : d))
        if (state.openDoc?.id !== data.id) return { docs }
        const editing = state.draft === null ? null : withTags(state.draft, tags)
        return {
          docs,
          openDoc: data,
          draft: editing,
          dirty: editing !== null && editing !== data.body,
          pendingDraft: state.pendingDraft === null ? null : withTags(state.pendingDraft, tags),
        }
      })
      return true
    } catch (error) {
      set({ loadError: message(error, 'Could not save the tags') })
      return false
    }
  },

  toggleStar: async (id) => {
    const current = get().docs.find((d) => d.id === id)
    const { data } = await documentsApi.update(id, { starred: !current?.starred })
    set((state) => ({
      docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
      openDoc: state.openDoc?.id === id ? data : state.openDoc,
    }))
  },

  // A column, not frontmatter: unlike tags it is presentation for the tree and
  // never part of the exported markdown, so it patches straight through.
  setIcon: async (id, icon) => {
    try {
      const { data } = await documentsApi.update(id, { icon })
      set((state) => ({
        docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
        openDoc: state.openDoc?.id === id ? data : state.openDoc,
      }))
      return true
    } catch (error) {
      set({ loadError: message(error, 'Could not set the icon') })
      return false
    }
  },

  setHomepage: async (id) => {
    try {
      const { data } = await documentsApi.update(id, { is_homepage: true })
      set((state) => ({
        docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : { ...d, is_homepage: false })),
        openDoc: state.openDoc?.id === id ? data : state.openDoc && { ...state.openDoc, is_homepage: false },
      }))
      return true
    } catch (error) {
      set({ loadError: message(error, 'Could not set the homepage') })
      return false
    }
  },

  markReviewed: async (id) => {
    const { data } = await documentsApi.update(id, { reviewed: true })
    set((state) => ({
      docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
      openDoc: state.openDoc?.id === id ? data : state.openDoc,
    }))
  },

  resyncFacts: async (id) => {
    const { data } = await documentsApi.update(id, { resync_facts: true })
    set((state) => ({
      docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
      openDoc: state.openDoc?.id === id ? data : state.openDoc,
    }))
  },

  remove: async (id) => {
    await documentsApi.delete(id)
    clearDraft(id)
    set((state) => ({
      // The server takes a folder's subtree with it; drop the descendants here
      // too rather than reloading the whole list.
      docs: state.docs.filter((d) => d.id !== id && !isDescendant(state.docs, d, id)),
      openDoc: state.openDoc?.id === id ? null : state.openDoc,
      draft: state.openDoc?.id === id ? null : state.draft,
    }))
  },

  loadRevisions: async (id) => {
    set({ revisionsLoading: true })
    try {
      const { data } = await documentsApi.revisions(id)
      if (get().openDoc?.id !== id) return
      set({ revisions: data, revisionsLoading: false })
    } catch (error) {
      if (get().openDoc?.id !== id) return
      set({ revisionsLoading: false, loadError: message(error, 'Could not load the history') })
    }
  },

  // A revision's body is fetched on demand rather than with the list: the list
  // is what the history panel shows, and fifty bodies to render one of them is
  // the whole reason `RevisionSummary` carries a size instead of the text.
  previewRevision: async (revisionId) => {
    const revision = get().revisions.find((r) => r.id === revisionId)
    if (!revision) return
    try {
      const { data } = await documentsApi.revision(revisionId)
      set({ revisionPreview: { revision, body: data.body } })
    } catch (error) {
      set({ loadError: message(error, 'Could not read that version') })
    }
  },

  closeRevisionPreview: () => set({ revisionPreview: null }),

  restore: async (id, revisionId) => {
    const { data } = await documentsApi.restore(id, revisionId)
    clearDraft(id)
    set((state) => ({
      openDoc: data,
      draft: state.draft === null ? null : data.body,
      dirty: false,
      // The restored body is now the current one; there is nothing left to
      // compare it against, so the preview closes rather than showing itself.
      revisionPreview: null,
      docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
    }))
    await get().loadRevisions(id)
  },

  regenerate: async (id) => {
    try {
      const { data } = await documentsApi.regenerate(id)
      // The body the user was editing no longer exists; drop the draft with it
      // rather than letting a stale edit be saved back over the new one.
      clearDraft(id)
      set((state) => ({
        openDoc: state.openDoc?.id === id ? data : state.openDoc,
        draft: state.openDoc?.id === id ? null : state.draft,
        dirty: state.openDoc?.id === id ? false : state.dirty,
        pendingDraft: state.openDoc?.id === id ? null : state.pendingDraft,
        docs: state.docs.map((d) => (d.id === id ? { ...d, ...data } : d)),
      }))
      if (get().openDoc?.id === id && get().revisions.length > 0) await get().loadRevisions(id)
      return true
    } catch (error) {
      set({ loadError: message(error, 'Could not regenerate that document') })
      return false
    }
  },

  // Backlinks are the server's answer because the browser holds no bodies but
  // its own: `list()` is metadata-only so the tree can badge without a download.
  loadBacklinks: async (id) => {
    if (STANDALONE) return
    set({ backlinksLoading: true })
    try {
      const { data } = await documentsApi.backlinks(id)
      // A slow answer for a document the user has already left is dropped
      // rather than shown under the new one.
      if (get().openDoc?.id !== id) return
      set({ backlinks: data, backlinksLoading: false })
    } catch {
      // Backlinks are a bonus panel; a failure must not break reading. A failure
      // for a document already left must not wipe the one now on screen either.
      if (get().openDoc?.id !== id) return
      set({ backlinks: [], backlinksLoading: false })
    }
  },

  loadCoverage: async () => {
    if (STANDALONE) return
    try {
      const { data } = await documentsApi.coverage()
      set({ coverage: data })
    } catch {
      // Coverage is informational — a failure must not block the section.
    }
  },

  scaffold: async ({ deviceIds, onlyWithNotes }) => {
    const { data } = await documentsApi.scaffold({
      device_ids: deviceIds,
      only_with_notes: onlyWithNotes,
    })
    set((state) => ({ docs: [...state.docs, ...data.created] }))
    await get().loadCoverage()
    return data.created.length
  },

  runSearch: async (query) => {
    if (!query.trim()) {
      set({ search: null, searching: false })
      return
    }
    set({ searching: true })
    try {
      const { data } = await documentsApi.search(query)
      set({ search: data, searching: false })
    } catch (error) {
      set({ searching: false, loadError: message(error, 'Search failed') })
    }
  },

  clearSearch: () => set({ search: null }),

  setGroupBy: (groupBy) => {
    set({ groupBy })
    writeUi({ ...readUi(), groupBy })
  },

  toggleExpanded: (key) => {
    const expanded = get().expanded.includes(key)
      ? get().expanded.filter((k) => k !== key)
      : [...get().expanded, key]
    set({ expanded })
    writeUi({ ...readUi(), expanded })
  },

  setExpanded: (keys) => {
    set({ expanded: keys })
    writeUi({ ...readUi(), expanded: keys })
  },

  setTreeWidth: (treeWidth) => {
    set({ treeWidth })
    writeUi({ ...readUi(), treeWidth })
  },

  setFilter: (filter) => set({ filter }),
}))

/** Document ids the server flagged as drifted. Used for the tree badge. */
export function driftedIds(docs: DocumentSummary[]): Set<string> {
  return new Set(docs.filter((doc) => doc.drifted).map((doc) => doc.id))
}

/** Document ids whose `review_every` has elapsed. Used for the tree badge. */
export function overdueIds(docs: DocumentSummary[], now = Date.now()): Set<string> {
  return new Set(
    docs
      .filter((doc) => isOverdue(doc.frontmatter ?? {}, doc.reviewed_at, doc.created_at, now))
      .map((doc) => doc.id),
  )
}
