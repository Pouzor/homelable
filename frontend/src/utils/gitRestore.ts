import type {
  RestoreCategory,
  RestoreChoice,
  RestoreItem,
  RestoreItemStatus,
  RestorePreview,
} from '@/api/client'

/** Display order, and the names the restore modal shows. */
export const RESTORE_CATEGORIES: { key: RestoreCategory; label: string; hint: string }[] = [
  { key: 'diagrams', label: 'Diagrams', hint: 'Network and electrical canvases: nodes, links, layout' },
  { key: 'racks', label: 'Racks', hint: 'Rack canvases: racks, mounted gear, cables' },
  { key: 'styles', label: 'Canvas styles', hint: 'The theme and custom style of each canvas' },
  { key: 'documents', label: 'Documents', hint: 'Bodies and settings of every document' },
  { key: 'history', label: 'Document history', hint: 'Earlier versions of each document' },
  { key: 'inventory', label: 'Device inventory', hint: 'Devices and the links discovered between them' },
  { key: 'media', label: 'Media files', hint: 'Uploaded images — only added, never overwritten' },
  { key: 'settings', label: 'Settings', hint: 'Intervals, scan ranges, auto-sync — merged over the local ones' },
]

export const RESTORE_LABEL: Record<RestoreCategory, string> = Object.fromEntries(
  RESTORE_CATEGORIES.map((c) => [c.key, c.label]),
) as Record<RestoreCategory, string>

export const STATUS_LABEL: Record<RestoreItemStatus, string> = {
  git_only: 'only in git',
  local_only: 'only here',
  changed: 'changed',
  unchanged: 'unchanged',
}

export type Decisions = Partial<Record<RestoreCategory, RestoreChoice>>
export type Overrides = Partial<Record<RestoreCategory, Record<string, RestoreChoice>>>

/** The choice that applies to one item: its override, else its category's, else local. */
export function choiceFor(
  category: RestoreCategory, itemId: string, decisions: Decisions, overrides: Overrides,
): RestoreChoice {
  return overrides[category]?.[itemId] ?? decisions[category] ?? 'local'
}

/**
 * What applying would do to one item — the server's `resolve`, so the modal can
 * count before anything is sent. Git wins on new and changed items; an item
 * only here goes when git is chosen *and* pruning is on. Media are never removed.
 */
export function itemAction(
  category: RestoreCategory, item: RestoreItem, decisions: Decisions, overrides: Overrides, prune: boolean,
): 'write' | 'delete' | null {
  if (choiceFor(category, item.id, decisions, overrides) !== 'git') return null
  if (item.status === 'git_only' || item.status === 'changed') return 'write'
  if (item.status === 'local_only' && prune && category !== 'media') return 'delete'
  return null
}

export interface RestoreSummary {
  writes: number
  deletes: number
}

export function restoreSummary(
  preview: RestorePreview, decisions: Decisions, overrides: Overrides, prune: boolean,
): RestoreSummary {
  let writes = 0
  let deletes = 0
  for (const { key } of RESTORE_CATEGORIES) {
    for (const item of preview.categories[key]?.items ?? []) {
      const action = itemAction(key, item, decisions, overrides, prune)
      if (action === 'write') writes += 1
      else if (action === 'delete') deletes += 1
    }
  }
  return { writes, deletes }
}

/** Every category the backup holds, set to git: what an empty instance restores. */
export function allFromGit(preview: RestorePreview): Decisions {
  return Object.fromEntries(
    RESTORE_CATEGORIES.filter((c) => preview.categories[c.key]).map((c) => [c.key, 'git']),
  ) as Decisions
}

/** Whether a category has anything a choice would change (not every item unchanged). */
export function hasDifferences(preview: RestorePreview, category: RestoreCategory): boolean {
  return (preview.categories[category]?.items ?? []).some((i) => i.status !== 'unchanged')
}
