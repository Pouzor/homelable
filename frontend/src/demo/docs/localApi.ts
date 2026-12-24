/**
 * The documentation API of the live demo, answered from localStorage. Mirrors
 * the routes of `backend/app/api/routes/documents.py` the section relies on, so
 * its store and components run unchanged.
 *
 * Not here: the zip export and uploads, which the demo explains instead, and
 * drift, which never shows, so neither does "Update from device".
 */
import { parseFrontmatter, tagsOf } from '@/documentation/frontmatter'
import type { Doc, DocBacklink, DocCoverage, DocKind, DocRevision, DocSearchResult, DocumentSummary } from '@/documentation/types'
import { collectWikiLinks, resolveWikiLink } from '@/documentation/wikilinks'
import type { InventoryEntry } from '@/types'
import { listDesigns, loadCanvas } from '@/utils/standaloneStorage'
import { generateUUID } from '@/utils/uuid'
import { demoDeviceId, demoInventoryEntries } from '../inventory'
import { demoDeviceContext } from '../seed'
import { SEED_DOCS } from './content'
import { nameOf, renderBlock, renderDeviceDocument, renderHomepage, renderLibraryDocument } from './templates'

const KEY = 'homelable_demo_docs'
const REVISION_LIMIT = 20
const DAY = 86_400_000

type Revision = DocRevision & { body: string }
interface State { docs: Doc[]; revisions: Revision[] }

/** Rejected by the adapter with the shape axios gives an HTTP error. */
export class DemoApiError extends Error {
  readonly response: { status: number; data: { detail: string } }
  constructor(status: number, detail: string) {
    super(detail)
    this.response = { status, data: { detail } }
  }
}

const now = () => new Date().toISOString()
const today = () => now().slice(0, 10)
const slugify = (title: string) => title.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'untitled'

/** Store a body, with the metadata cached from its frontmatter. */
function applyBody(doc: Doc, body: string): void {
  const { data } = parseFrontmatter(body)
  doc.body = body
  // Through JSON, as the server stores it: YAML dates become strings.
  doc.frontmatter = JSON.parse(JSON.stringify(data)) as Record<string, unknown>
  doc.tags = tagsOf(data)
  if (typeof data.title === 'string' && data.title.trim()) doc.title = data.title.trim()
}

function newDoc(fields: Partial<Doc> & { title: string; kind: DocKind }): Doc {
  return {
    id: generateUUID(), slug: slugify(fields.title), sort_order: 0, tags: [], frontmatter: {},
    starred: false, is_homepage: false, drifted: false, body: '', created_at: now(), updated_at: now(), ...fields,
  }
}

function seed(): State {
  const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()
  const revisions: Revision[] = []
  const docs = SEED_DOCS.map((spec, index) => {
    const created = ago(spec.age)
    const withHeader = (body: string) =>
      ['---', 'homelable: 1', `title: ${spec.title}`, ...(spec.meta ?? []), `created: ${created.slice(0, 10)}`, '---', '', body].join('\n')
    const edited = spec.kind === 'folder' ? null : ago(spec.reviewed ?? spec.age)
    const doc = newDoc({
      id: spec.id, title: spec.title, kind: spec.kind ?? 'page', sort_order: index, icon: spec.icon ?? null,
      parent_id: spec.parent ?? null, device_id: spec.device ? demoDeviceId(spec.device) : null,
      starred: spec.starred ?? false, is_homepage: spec.homepage ?? false,
      created_at: created, updated_at: edited ?? created, edited_at: edited,
      reviewed_at: spec.reviewed === undefined ? null : ago(spec.reviewed),
    })
    if (spec.body) applyBody(doc, withHeader(spec.body))
    for (const old of spec.history ?? []) {
      const body = withHeader(old.body)
      revisions.push({ id: `${spec.id}-${old.age}`, document_id: spec.id, title: spec.title, reason: 'edit', saved_at: ago(old.age), size: body.length, body })
    }
    return doc
  })
  return { docs, revisions }
}

/** Only used when the browser refuses to store: edits then last as long as the page. */
let memory: State | null = null

function read(): State {
  try {
    const raw = localStorage.getItem(KEY)
    if (raw) return JSON.parse(raw) as State
  } catch {
    // Blocked or corrupted: start from the seed below.
  }
  const state = memory ?? seed()
  write(state)
  return state
}

function write(state: State): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
    memory = null
  } catch {
    memory = state
  }
}

/** The fictional inventory, plus what the visitor saved on the canvases. */
export function demoDevices(): InventoryEntry[] {
  const byId = new Map(demoInventoryEntries().map((d) => [d.id, d]))
  for (const design of listDesigns()) {
    for (const row of loadCanvas(design.id)?.devices ?? []) {
      const known = byId.get(row.id)
      byId.set(row.id, {
        ...known, ...row,
        services: row.services ?? known?.services ?? [],
        // The canvas stamps its rows with the day it was first saved.
        discovered_at: known?.discovered_at ?? row.discovered_at,
      })
    }
  }
  return [...byId.values()]
}

const linkable = () => demoDevices().map((d) => ({ id: d.id, label: nameOf(d) }))

function summary(doc: Doc): DocumentSummary {
  const copy: Partial<Doc> = { ...doc }
  delete copy.body
  return copy as DocumentSummary
}

function find(state: State, id: string): Doc {
  const doc = state.docs.find((d) => d.id === id)
  if (!doc) throw new DemoApiError(404, 'Document not found')
  return doc
}

function device(id: string): InventoryEntry {
  const found = demoDevices().find((d) => d.id === id)
  if (!found) throw new DemoApiError(404, 'Device not found')
  return found
}

function record(state: State, doc: Doc, reason: DocRevision['reason']): void {
  state.revisions.unshift({ id: generateUUID(), document_id: doc.id, title: doc.title, reason, saved_at: now(), size: doc.body.length, body: doc.body })
  const kept = state.revisions.filter((r) => r.document_id === doc.id).slice(0, REVISION_LIMIT)
  state.revisions = state.revisions.filter((r) => r.document_id !== doc.id || kept.includes(r))
}

function scaffold(state: State, doc: Doc): void {
  if (doc.kind === 'folder') return
  if (doc.device_id) {
    applyBody(doc, renderDeviceDocument(device(doc.device_id), demoDeviceContext(doc.device_id), today()))
    doc.template_id = 'device'
  } else if (doc.template_id === 'homepage') {
    applyBody(doc, renderHomepage(doc.title, listDesigns(), state.docs.filter((d) => d !== doc), today()))
  } else {
    applyBody(doc, renderLibraryDocument(doc.template_id ?? 'blank', doc.title, today()))
  }
}

/** `id` and everything filed under it. */
function subtree(docs: Doc[], id: string): Set<string> {
  const ids = new Set([id])
  let grew = true
  while (grew) {
    grew = false
    for (const d of docs) {
      if (d.parent_id && ids.has(d.parent_id) && !ids.has(d.id)) { ids.add(d.id); grew = true }
    }
  }
  return ids
}

type Payload = Record<string, unknown>

function createDoc(state: State, data: Payload): Doc {
  const deviceId = (data.device_id as string | null) ?? null
  if (deviceId && state.docs.some((d) => d.device_id === deviceId)) throw new DemoApiError(409, 'That already has a document')
  const doc = newDoc({
    title: String(data.title), kind: (data.kind as DocKind | undefined) ?? 'page', device_id: deviceId,
    parent_id: (data.parent_id as string | null) ?? null, template_id: (data.template_id as string | null) ?? null,
    sort_order: state.docs.length,
  })
  if (typeof data.body === 'string') applyBody(doc, data.body)
  else scaffold(state, doc)
  state.docs.push(doc)
  return doc
}

function updateDoc(state: State, doc: Doc, data: Payload): Doc {
  if ('parent_id' in data) {
    const parentId = data.parent_id as string | null
    if (parentId && subtree(state.docs, doc.id).has(parentId)) throw new DemoApiError(400, 'A folder cannot be moved inside itself')
    doc.parent_id = parentId
  }
  if (typeof data.body === 'string' && data.body !== doc.body) {
    record(state, doc, 'edit')
    applyBody(doc, data.body)
    doc.edited_at = now()
  }
  if (data.title) doc.title = String(data.title)
  doc.slug = slugify(doc.title)
  if ('icon' in data) doc.icon = data.icon as string | null
  if (typeof data.starred === 'boolean') doc.starred = data.starred
  if (data.is_homepage) for (const d of state.docs) d.is_homepage = d === doc
  if (data.reviewed) doc.reviewed_at = now()
  doc.updated_at = now()
  return doc
}

function backlinks(state: State, id: string): DocBacklink[] {
  const devices = linkable()
  return state.docs.flatMap((doc) => {
    if (doc.id === id) return []
    const links = collectWikiLinks(doc.body).filter((l) => resolveWikiLink(l, state.docs, devices) === id)
    if (!links.length) return []
    const line = doc.body.split('\n').find((l) => l.includes(links[0].raw)) ?? ''
    return [{ doc_id: doc.id, title: doc.title, kind: doc.kind, device_id: doc.device_id, label: links[0].label, context: line.trim().slice(0, 160), count: links.length }]
  })
}

function search(state: State, query: string, limit: number): DocSearchResult {
  const needle = query.trim().toLowerCase()
  const hits = !needle ? [] : state.docs.flatMap((doc) => {
    const { content } = parseFrontmatter(doc.body)
    const at = content.toLowerCase().indexOf(needle)
    if (at < 0 && !doc.title.toLowerCase().includes(needle)) return []
    const start = Math.max(0, at - 60)
    const snippet = `${start ? '…' : ''}${content.slice(start, start + 120 + needle.length).split(/\s+/).join(' ').trim()}…`
    return [{ doc_id: doc.id, title: doc.title, kind: doc.kind, snippet, device_id: doc.device_id }]
  })
  return { engine: 'like', hits: hits.slice(0, limit) }
}

function coverage(state: State): DocCoverage {
  const devices = demoDevices()
  const docs = devices.flatMap((d) => state.docs.find((doc) => doc.device_id === d.id) ?? [])
  return {
    devices: devices.length, documented: docs.length, missing: devices.length - docs.length,
    header_only: docs.filter((d) => !d.edited_at && !d.reviewed_at).length,
    drifted: 0, overdue: 0, notes_unmigrated: 0,
    library_pages: state.docs.filter((d) => d.kind === 'page' || d.kind === 'folder').length,
  }
}

/**
 * Answer one request, or return undefined when the demo has no such route.
 * `path` is relative to the API base: `/documents/<id>`.
 */
export function handleDocs(method: string, path: string, params: Payload = {}, data: Payload = {}): unknown {
  const [root, a, b, c, d] = path.split('/').filter(Boolean)
  if (root !== 'documents') return undefined
  const state = read()
  /** Save, then answer with a copy: the caller's object must not alias the state. */
  const saved = <T>(result: T): T => { write(state); return structuredClone(result) }

  switch (`${method} ${[a && (['search', 'coverage', 'blocks', 'revisions'].includes(a) ? a : ':id'), b && a !== 'revisions' ? b : b && ':rev', c && ':rev', d].filter(Boolean).join('/')}`) {
    case 'GET ': return state.docs.map(summary)
    case 'GET search': return search(state, String(params.q ?? ''), Number(params.limit ?? 25))
    case 'GET coverage': return coverage(state)
    case 'GET blocks': {
      const id = String(params.device_id)
      const markdown = renderBlock(String(params.block), device(id), demoDeviceContext(id))
      if (markdown === null) throw new DemoApiError(400, 'Unknown block')
      return { block: params.block, markdown }
    }
    case 'GET revisions/:rev': {
      const revision = state.revisions.find((r) => r.id === b)
      if (!revision) throw new DemoApiError(404, 'Revision not found')
      return revision
    }
    case 'POST ': return saved(createDoc(state, data))
    case 'GET :id': return find(state, a)
    case 'PATCH :id': return saved(updateDoc(state, find(state, a), data))
    case 'DELETE :id': {
      const gone = subtree(state.docs, find(state, a).id)
      state.docs = state.docs.filter((doc) => !gone.has(doc.id))
      state.revisions = state.revisions.filter((r) => !gone.has(r.document_id))
      return saved(null)
    }
    case 'GET :id/revisions': return state.revisions.filter((r) => r.document_id === a)
    case 'GET :id/backlinks': return backlinks(state, a)
    case 'POST :id/regenerate': {
      const doc = find(state, a)
      record(state, doc, 'regenerate')
      scaffold(state, doc)
      doc.edited_at = null
      doc.updated_at = now()
      return saved(doc)
    }
    case 'POST :id/revisions/:rev/restore': {
      const doc = find(state, a)
      const revision = state.revisions.find((r) => r.id === c && r.document_id === a)
      if (!revision) throw new DemoApiError(404, 'Revision not found')
      record(state, doc, 'restore')
      applyBody(doc, revision.body)
      doc.updated_at = now()
      return saved(doc)
    }
    default: return undefined
  }
}
