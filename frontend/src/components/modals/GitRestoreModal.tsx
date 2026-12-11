import { useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useGitRestoreStore } from '@/stores/gitRestoreStore'
import { useCanvasStore } from '@/stores/canvasStore'
import { useRackStore } from '@/rack/store'
import type { RestoreCategory, RestoreChoice, RestoreItem, RestoreItemStatus, RestorePreview, RestoreResult } from '@/api/client'
import {
  RESTORE_CATEGORIES,
  RESTORE_LABEL,
  STATUS_LABEL,
  choiceFor,
  hasDifferences,
  itemAction,
  restoreSummary,
} from '@/utils/gitRestore'

const ACCENT = '#00d4ff'

const STATUS_CLASS: Record<RestoreItemStatus, string> = {
  git_only: 'text-primary border-primary/40',
  changed: 'text-warning border-warning/40',
  local_only: 'text-muted-foreground border-border',
  unchanged: 'text-muted-foreground border-border',
}

/** What applying does to an item, in words, given its current choice. */
const EFFECT: Record<'write' | 'delete', Record<RestoreItemStatus, string>> = {
  write: { git_only: 'will be added', changed: 'will be replaced', local_only: '', unchanged: '' },
  delete: { git_only: '', changed: '', local_only: 'will be removed', unchanged: '' },
}

function Counts({ counts }: { counts: Record<RestoreItemStatus, number> }) {
  const parts: [RestoreItemStatus, string][] = [
    ['git_only', `+${counts.git_only} only in git`],
    ['changed', `~${counts.changed} changed`],
    ['local_only', `−${counts.local_only} only here`],
  ]
  const shown = parts.filter(([status]) => counts[status] > 0)
  if (shown.length === 0) return <span className="text-[10px] text-muted-foreground">Up to date</span>
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map(([status, text]) => (
        <span key={status} className={`text-[10px] px-1.5 rounded border ${STATUS_CLASS[status]}`}>{text}</span>
      ))}
    </span>
  )
}

function ChoiceToggle({ value, onChange, label }: { value: RestoreChoice; onChange: (c: RestoreChoice) => void; label: string }) {
  return (
    <div className="inline-flex rounded-md border border-border overflow-hidden shrink-0" role="group" aria-label={label}>
      {(['local', 'git'] as const).map((choice) => (
        <button
          key={choice}
          type="button"
          aria-pressed={value === choice}
          onClick={() => onChange(choice)}
          className={`px-2 h-6 text-[11px] transition-colors ${
            value === choice ? 'bg-primary/15 text-primary' : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {choice === 'local' ? 'Keep local' : 'Use git'}
        </button>
      ))}
    </div>
  )
}

function ItemRow({ category, item }: { category: RestoreCategory; item: RestoreItem }) {
  const decisions = useGitRestoreStore((s) => s.decisions)
  const overrides = useGitRestoreStore((s) => s.overrides)
  const prune = useGitRestoreStore((s) => s.prune)
  const setOverride = useGitRestoreStore((s) => s.setOverride)
  const choice = choiceFor(category, item.id, decisions, overrides)
  const action = itemAction(category, item, decisions, overrides, prune)
  const fallback = decisions[category] ?? 'local'
  return (
    <li className="flex items-center gap-2 py-0.5 text-xs">
      <span className="truncate text-foreground min-w-0 flex-1" title={item.label}>{item.label}</span>
      <span className={`text-[10px] px-1.5 rounded border shrink-0 ${STATUS_CLASS[item.status]}`}>{STATUS_LABEL[item.status]}</span>
      <span className="text-[10px] text-muted-foreground w-24 text-right shrink-0">{action ? EFFECT[action][item.status] : ''}</span>
      <ChoiceToggle
        value={choice}
        label={`${item.label} choice`}
        // Back to the category's choice drops the override rather than pinning it.
        onChange={(c) => setOverride(category, item.id, c === fallback ? null : c)}
      />
    </li>
  )
}

function CategoryRow({ preview, category, hint }: { preview: RestorePreview; category: RestoreCategory; hint: string }) {
  const [expanded, setExpanded] = useState(false)
  const decision = useGitRestoreStore((s) => s.decisions[category] ?? 'local')
  const setDecision = useGitRestoreStore((s) => s.setDecision)
  const data = preview.categories[category]
  if (!data) return null
  const differing = data.items.filter((i) => i.status !== 'unchanged')
  const label = RESTORE_LABEL[category]
  return (
    <li className="py-1.5 border-t border-border first:border-t-0">
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          disabled={differing.length === 0}
          aria-expanded={expanded}
          aria-label={`${expanded ? 'Hide' : 'Show'} ${label} items`}
          className="text-muted-foreground disabled:opacity-30 shrink-0"
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs font-medium text-foreground">{label}</span>
            <Counts counts={data.counts} />
          </div>
          <p className="text-[10px] text-muted-foreground leading-tight">{hint}</p>
        </div>
        {hasDifferences(preview, category) && (
          <ChoiceToggle value={decision} onChange={(c) => setDecision(category, c)} label={`${label} choice`} />
        )}
      </div>
      {expanded && (
        <ul className="mt-1 ml-6 max-h-48 overflow-y-auto pr-1" aria-label={`${label} items`}>
          {differing.map((item) => <ItemRow key={item.id} category={category} item={item} />)}
          {data.counts.unchanged > 0 && (
            <li className="text-[10px] text-muted-foreground pt-0.5">{data.counts.unchanged} unchanged</li>
          )}
        </ul>
      )}
    </li>
  )
}

function Warnings({ preview }: { preview: RestorePreview }) {
  if (preview.warnings.length === 0) return null
  return (
    <ul className="rounded-md border border-warning/40 bg-warning/5 px-3 py-2 space-y-0.5" aria-label="Restore warnings">
      {preview.warnings.map((w) => <li key={w} className="text-[11px] text-warning leading-snug">{w}</li>)}
    </ul>
  )
}

function Result({ result }: { result: RestoreResult }) {
  const applied = Object.entries(result.applied) as [RestoreCategory, number][]
  const removed = Object.entries(result.removed) as [RestoreCategory, number][]
  return (
    <div className="space-y-3 text-xs" role="status">
      <p className="text-foreground">
        {applied.length === 0 && removed.length === 0 ? 'Nothing needed restoring.' : 'Restored from git:'}
      </p>
      {(applied.length > 0 || removed.length > 0) && (
        <ul className="space-y-0.5">
          {applied.map(([c, n]) => <li key={`a-${c}`}>{RESTORE_LABEL[c]}: {n} restored</li>)}
          {removed.map(([c, n]) => <li key={`r-${c}`}>{RESTORE_LABEL[c]}: {n} removed</li>)}
        </ul>
      )}
      {result.relinked > 0 && (
        <p className="text-muted-foreground">{result.relinked} link(s) to something no longer here were cleared.</p>
      )}
      {result.skipped.length > 0 && (
        <div>
          <p className="text-warning">Skipped:</p>
          <ul className="list-disc ml-4 text-warning">
            {result.skipped.map((s) => <li key={s}>{s}</li>)}
          </ul>
        </div>
      )}
      <p className="text-muted-foreground">
        The database as it was before is saved on the server at{' '}
        <span className="font-mono text-foreground break-all">{result.backup_path}</span>.
      </p>
      <p className="text-muted-foreground">Reload Homelable to see the restored data everywhere.</p>
    </div>
  )
}

/**
 * Settings → Git sync → Restore from git. Reads the branch tip, shows per kind
 * of data what differs from this instance, and applies the user's choices.
 */
export function GitRestoreModal() {
  const phase = useGitRestoreStore((s) => s.phase)
  const preview = useGitRestoreStore((s) => s.preview)
  const decisions = useGitRestoreStore((s) => s.decisions)
  const overrides = useGitRestoreStore((s) => s.overrides)
  const prune = useGitRestoreStore((s) => s.prune)
  const result = useGitRestoreStore((s) => s.result)
  const error = useGitRestoreStore((s) => s.error)
  const close = useGitRestoreStore((s) => s.close)
  const loadPreview = useGitRestoreStore((s) => s.loadPreview)
  const setPrune = useGitRestoreStore((s) => s.setPrune)
  const apply = useGitRestoreStore((s) => s.apply)
  const canvasDirty = useCanvasStore((s) => s.hasUnsavedChanges)
  const rackDirty = useRackStore((s) => s.hasUnsavedChanges)
  const unsaved = canvasDirty || rackDirty

  const summary = preview ? restoreSummary(preview, decisions, overrides, prune) : { writes: 0, deletes: 0 }
  const busy = phase === 'loading' || phase === 'applying'
  const nothingToDo = summary.writes + summary.deletes === 0

  return (
    <Dialog open={phase !== 'closed'} onOpenChange={(v) => !v && close()}>
      <DialogContent className="bg-popover border-border max-w-[calc(100%-2rem)] sm:max-w-2xl max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="text-foreground">Restore from git</DialogTitle>
          <DialogDescription className="text-xs">
            {preview
              ? <>Backup at <span className="font-mono">{preview.commit.slice(0, 7)}</span>, compared with this instance.</>
              : 'Reads the latest backup in the git sync repository.'}
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 min-h-0 overflow-y-auto space-y-3 pr-1">
          {phase === 'loading' && <p className="text-xs text-muted-foreground" role="status">Reading the repository…</p>}

          {phase === 'error' && (
            <p className="text-xs text-destructive break-words" role="alert">{error}</p>
          )}

          {phase === 'done' && result && <Result result={result} />}

          {(phase === 'ready' || phase === 'applying') && preview && (
            <>
              {error && (
                <p className="text-xs text-destructive break-words" role="alert">
                  {error}{' '}
                  <button type="button" className="underline" onClick={() => { void loadPreview() }}>Read again</button>
                </p>
              )}
              <Warnings preview={preview} />
              {preview.mode === 'empty' ? (
                <div className="space-y-2">
                  <p className="text-xs text-foreground">This instance is empty: everything in the backup will be restored.</p>
                  <ul className="text-xs space-y-0.5" aria-label="Backup contents">
                    {RESTORE_CATEGORIES.filter((c) => preview.categories[c.key]).map((c) => (
                      <li key={c.key} className="flex justify-between">
                        <span className="text-muted-foreground">{c.label}</span>
                        <span className="font-mono text-foreground">{preview.categories[c.key]?.items.length ?? 0}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                <>
                  <ul aria-label="Restore choices">
                    {RESTORE_CATEGORIES.map((c) => (
                      <CategoryRow key={c.key} preview={preview} category={c.key} hint={c.hint} />
                    ))}
                  </ul>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={prune}
                      onChange={(e) => setPrune(e.target.checked)}
                      className="mt-0.5 cursor-pointer accent-primary"
                      aria-label="Remove local-only items"
                    />
                    <span className="text-xs text-foreground">
                      Remove what exists only here
                      <span className="block text-[10px] text-muted-foreground leading-tight">
                        Only for the categories (or items) set to Use git. Off: those items are kept.
                      </span>
                    </span>
                  </label>
                </>
              )}
              {unsaved && (
                <p className="text-[11px] text-warning leading-snug">
                  The open canvas has unsaved changes: they are not part of the comparison and will be lost after the reload.
                </p>
              )}
            </>
          )}
        </div>

        <DialogFooter className="gap-2 items-center">
          {(phase === 'ready' || phase === 'applying') && preview && (
            <span className="text-[11px] text-muted-foreground mr-auto" aria-live="polite">
              {nothingToDo
                ? 'Nothing selected to restore.'
                : `${summary.writes} item(s) from git${summary.deletes ? `, ${summary.deletes} removed` : ''}. A copy of the database is taken first.`}
            </span>
          )}
          {phase === 'done' ? (
            <>
              <Button variant="ghost" onClick={close}>Close</Button>
              <Button onClick={() => window.location.reload()} style={{ background: ACCENT, color: '#0d1117' }}>
                Reload Homelable
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={close} disabled={phase === 'applying'}>Cancel</Button>
              {phase === 'error' ? (
                <Button variant="outline" onClick={() => { void loadPreview() }}>Try again</Button>
              ) : (
                <Button
                  onClick={() => { void apply() }}
                  disabled={busy || !preview || nothingToDo}
                  style={{ background: ACCENT, color: '#0d1117' }}
                >
                  {phase === 'applying' ? 'Restoring…' : preview?.mode === 'empty' ? 'Restore everything' : 'Apply'}
                </Button>
              )}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
