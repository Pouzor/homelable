import type { Edge, Node } from '@xyflow/react'
import {
  EDGE_TYPE_LABELS,
  NODE_TYPE_LABELS,
  type EdgeData,
  type EdgeType,
  type LegendConfig,
  type LegendEntry,
  type LegendEntryKind,
  type NodeData,
  type NodeType,
} from '@/types'
import { isFurnitureType } from '@/utils/nodeTypeGroups'

/**
 * A legend node lists the node and link types of its canvas.
 *
 * Its rows are derived live from the canvas; `LegendConfig` stores only what
 * the user changed on top of that — relabelled, removed or hand-added rows and,
 * once they arranged them, the order of the rows in each column. So a type
 * placed on the canvas later shows up by itself, and one removed from it goes
 * away unless the user pinned it.
 */

export const LEGEND_MAX_COLUMNS = 4
export const LEGEND_DEFAULT_TITLE = 'Legend'
export const LEGEND_SIZE = { width: 240, height: 220 }

export interface LegendRow {
  /** `kind:type` — unique within a legend. */
  key: string
  kind: LegendEntryKind
  type: string
  /** What the row prints: the user's label, else the type's own name. */
  label: string
  /** The type's own name, shown as a placeholder when relabelling. */
  defaultLabel: string
  /** The user's label as typed; '' when the row uses the type's name. */
  customLabel: string
  /** The canvas has a node / link of this type. */
  present: boolean
  pinned: boolean
}

export interface ResolvedLegend {
  title: string
  /** Always `columns` long; a column may be empty. */
  columns: LegendRow[][]
}

/** The node and link types a canvas uses, furniture excluded. */
export interface CanvasTypes {
  nodeTypes: string[]
  edgeTypes: string[]
}

export function legendKey(kind: LegendEntryKind, type: string): string {
  return `${kind}:${type}`
}

export function defaultLegendLabel(kind: LegendEntryKind, type: string): string {
  const labels: Record<string, string> = kind === 'node' ? NODE_TYPE_LABELS : EDGE_TYPE_LABELS
  return labels[type] ?? type
}

export function clampLegendColumns(n: number | undefined): number {
  if (n == null || !Number.isFinite(n)) return 1
  return Math.min(LEGEND_MAX_COLUMNS, Math.max(1, Math.round(n)))
}

export function collectCanvasTypes(
  nodes: Pick<Node<NodeData>, 'data'>[],
  edges: Pick<Edge<EdgeData>, 'data'>[],
): CanvasTypes {
  const nodeTypes = new Set<string>()
  for (const n of nodes) {
    const t = n.data?.type
    if (t && !isFurnitureType(t)) nodeTypes.add(t)
  }
  const edgeTypes = new Set<string>()
  for (const e of edges) edgeTypes.add(e.data?.type ?? 'ethernet')
  return { nodeTypes: [...nodeTypes].sort(), edgeTypes: [...edgeTypes].sort() }
}

/**
 * A string that changes only when the canvas' set of types does — a cheap,
 * stable store selector, so a legend does not re-render on every node drag.
 */
export function canvasTypesKey(
  nodes: Pick<Node<NodeData>, 'data'>[],
  edges: Pick<Edge<EdgeData>, 'data'>[],
): string {
  const { nodeTypes, edgeTypes } = collectCanvasTypes(nodes, edges)
  return `${nodeTypes.join(',')}|${edgeTypes.join(',')}`
}

export function parseCanvasTypesKey(key: string): CanvasTypes {
  const [n = '', e = ''] = key.split('|')
  return { nodeTypes: n ? n.split(',') : [], edgeTypes: e ? e.split(',') : [] }
}

function entryMap(config: LegendConfig): Map<string, LegendEntry> {
  return new Map((config.entries ?? []).map((e) => [legendKey(e.kind, e.type), e]))
}

/**
 * Every visible row, in default order: devices first, then links, each by the
 * type's own name — never the user's label, or a row would jump around while
 * it is being renamed.
 */
export function legendRows(types: CanvasTypes, config: LegendConfig): LegendRow[] {
  const entries = entryMap(config)
  const auto = config.auto !== false
  const present = new Set([
    ...types.nodeTypes.map((t) => legendKey('node', t)),
    ...types.edgeTypes.map((t) => legendKey('edge', t)),
  ])
  const candidates = new Map<string, { kind: LegendEntryKind; type: string }>()
  if (auto) {
    for (const t of types.nodeTypes) candidates.set(legendKey('node', t), { kind: 'node', type: t })
    for (const t of types.edgeTypes) candidates.set(legendKey('edge', t), { kind: 'edge', type: t })
  }
  for (const e of entries.values()) {
    if (e.pinned) candidates.set(legendKey(e.kind, e.type), { kind: e.kind, type: e.type })
  }

  const rows: LegendRow[] = []
  for (const [key, { kind, type }] of candidates) {
    const entry = entries.get(key)
    if (entry?.hidden && !entry.pinned) continue
    const defaultLabel = defaultLegendLabel(kind, type)
    rows.push({
      key,
      kind,
      type,
      label: entry?.label?.trim() || defaultLabel,
      defaultLabel,
      customLabel: entry?.label ?? '',
      present: present.has(key),
      pinned: entry?.pinned ?? false,
    })
  }
  return rows.sort((a, b) =>
    a.kind === b.kind ? a.defaultLabel.localeCompare(b.defaultLabel) : a.kind === 'node' ? -1 : 1,
  )
}

/**
 * The rows, split into columns. Without a saved layout they fill the columns
 * top to bottom, left to right. With one, each row keeps its place; a row the
 * layout does not know yet (a type just added to the canvas) joins the
 * shortest column, and a column past the current count folds into the last.
 */
export function resolveLegend(types: CanvasTypes, config: LegendConfig): ResolvedLegend {
  const rows = legendRows(types, config)
  const count = clampLegendColumns(config.columns)
  const columns: LegendRow[][] = Array.from({ length: count }, () => [])

  if (!config.layout) {
    const perColumn = Math.max(1, Math.ceil(rows.length / count))
    rows.forEach((row, i) => columns[Math.min(count - 1, Math.floor(i / perColumn))].push(row))
  } else {
    const byKey = new Map(rows.map((r) => [r.key, r]))
    const placed = new Set<string>()
    config.layout.forEach((keys, i) => {
      const column = columns[Math.min(i, count - 1)]
      for (const key of keys) {
        const row = byKey.get(key)
        if (row && !placed.has(key)) {
          column.push(row)
          placed.add(key)
        }
      }
    })
    for (const row of rows) {
      if (placed.has(row.key)) continue
      shortest(columns).push(row)
    }
  }

  return { title: config.title?.trim() || LEGEND_DEFAULT_TITLE, columns }
}

function shortest(columns: LegendRow[][]): LegendRow[] {
  return columns.reduce((best, c) => (c.length < best.length ? c : best), columns[0])
}

function layoutOf(resolved: ResolvedLegend): string[][] {
  return resolved.columns.map((c) => c.map((r) => r.key))
}

/** Drop entries that no longer change anything, so the stored blob stays small. */
function withEntries(config: LegendConfig, entries: LegendEntry[]): LegendConfig {
  return {
    ...config,
    entries: entries.filter((e) => e.hidden || e.pinned || (e.label?.trim() ?? '') !== ''),
  }
}

function upsertEntry(
  config: LegendConfig,
  kind: LegendEntryKind,
  type: string,
  patch: Partial<LegendEntry>,
): LegendConfig {
  const key = legendKey(kind, type)
  const entries = config.entries ?? []
  const existing = entries.find((e) => legendKey(e.kind, e.type) === key)
  const next: LegendEntry = { ...(existing ?? { kind, type }), ...patch }
  if (next.label !== undefined && next.label.trim() === '') delete next.label
  if (!next.hidden) delete next.hidden
  if (!next.pinned) delete next.pinned
  const rest = entries.filter((e) => legendKey(e.kind, e.type) !== key)
  return withEntries(config, [...rest, next])
}

function splitKey(key: string): { kind: LegendEntryKind; type: string } {
  const i = key.indexOf(':')
  return { kind: key.slice(0, i) as LegendEntryKind, type: key.slice(i + 1) }
}

/** Relabel a row; an empty label restores the type's own name. */
export function setLegendLabel(config: LegendConfig, key: string, label: string): LegendConfig {
  const { kind, type } = splitKey(key)
  return upsertEntry(config, kind, type, { label })
}

/** Remove a row: hidden even while the canvas still uses its type. */
export function removeLegendRow(config: LegendConfig, key: string): LegendConfig {
  const { kind, type } = splitKey(key)
  const next = upsertEntry(config, kind, type, { hidden: true, pinned: false })
  return config.layout
    ? { ...next, layout: config.layout.map((c) => c.filter((k) => k !== key)) }
    : next
}

/**
 * Add a row by hand — shown whether or not the canvas uses the type. Also how
 * a removed row comes back. With a saved layout it joins the shortest column.
 */
export function addLegendRow(
  config: LegendConfig,
  kind: LegendEntryKind,
  type: NodeType | EdgeType | string,
): LegendConfig {
  return upsertEntry(config, kind, type, { hidden: false, pinned: true })
}

/**
 * Give a row another type of the same kind. The old type is hidden, the new
 * one pinned in its place with the same label.
 */
export function changeLegendRowType(config: LegendConfig, key: string, newType: string): LegendConfig {
  const { kind, type } = splitKey(key)
  if (type === newType) return config
  const newKey = legendKey(kind, newType)
  const label = entryMap(config).get(key)?.label
  let next = upsertEntry(config, kind, type, { hidden: true, pinned: false, label: undefined })
  next = upsertEntry(next, kind, newType, { hidden: false, pinned: true, label })
  if (config.layout) {
    next = {
      ...next,
      layout: config.layout.map((c) => c.filter((k) => k !== newKey).map((k) => (k === key ? newKey : k))),
    }
  }
  return next
}

/**
 * Move a row to `index` in column `column`, both counted in the legend as
 * drawn before the move. Saves the arrangement as the layout.
 */
export function moveLegendRow(
  config: LegendConfig,
  types: CanvasTypes,
  key: string,
  column: number,
  index: number,
): LegendConfig {
  const layout = layoutOf(resolveLegend(types, config))
  const fromColumn = layout.findIndex((c) => c.includes(key))
  if (fromColumn < 0) return config
  const toColumn = Math.min(Math.max(0, column), layout.length - 1)
  const fromIndex = layout[fromColumn].indexOf(key)
  let toIndex = Math.max(0, index)
  if (fromColumn === toColumn && fromIndex < toIndex) toIndex -= 1
  layout[fromColumn].splice(fromIndex, 1)
  toIndex = Math.min(toIndex, layout[toColumn].length)
  layout[toColumn].splice(toIndex, 0, key)
  return { ...config, layout }
}

/**
 * Change the column count. An arranged legend keeps its arrangement: fewer
 * columns fold the extra ones into the last, more add empty columns to drag
 * rows into. An unarranged one simply refills.
 */
export function setLegendColumns(config: LegendConfig, types: CanvasTypes, columns: number): LegendConfig {
  const count = clampLegendColumns(columns)
  if (!config.layout) return { ...config, columns: count }
  const next = { ...config, columns: count }
  const layout = layoutOf(resolveLegend(types, next))
  return { ...next, layout }
}

/** Back to the canvas' own rows: every edit, removal, addition and arrangement dropped. */
export function resetLegend(config: LegendConfig): LegendConfig {
  return { title: config.title, columns: config.columns }
}
