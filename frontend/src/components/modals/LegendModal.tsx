import { Fragment, useMemo, useState } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, RotateCcw, Trash2, X } from 'lucide-react'
import modalStyles from './modal-interactive.module.css'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator, SelectTrigger, SelectValue,
} from '@/components/ui/select'
import { SectionHeader } from '@/rack/components/SectionHeader'
import { LegendSwatch, LegendView } from '@/components/canvas/nodes/LegendView'
import { DEVICE_TYPE_GROUPS } from '@/utils/nodeTypeGroups'
import {
  LEGEND_DEFAULT_TITLE,
  LEGEND_MAX_COLUMNS,
  LEGEND_SIZE,
  addLegendRow,
  changeLegendRowType,
  clampLegendColumns,
  defaultLegendLabel,
  moveLegendRow,
  removeLegendRow,
  resetLegend,
  resolveLegend,
  setLegendColumns,
  setLegendLabel,
  type CanvasTypes,
  type LegendRow,
} from '@/utils/legend'
import { EDGE_TYPE_LABELS, type EdgeType, type LegendConfig, type LegendEntryKind } from '@/types'

const EDGE_TYPES = Object.keys(EDGE_TYPE_LABELS) as EdgeType[]
const COLUMN_CHOICES = Array.from({ length: LEGEND_MAX_COLUMNS }, (_, i) => i + 1)
/**
 * The preview draws the legend at its canvas size in the modal's left column.
 * A legend wider than the column shrinks as a whole — text and icons too — so
 * the preview always shows the real layout.
 */
const PREVIEW_FIT_WIDTH = 260
/** Canvas height (before scaling) the preview stops at; a taller legend scrolls inside, as on the canvas. */
const PREVIEW_MAX_HEIGHT = 520

const triggerClass = `bg-secondary border-border text-sm h-8 cursor-pointer ${modalStyles['modal-interactive']} ${modalStyles['modal-radius']}`

interface LegendModalProps {
  open: boolean
  onClose: () => void
  onSubmit: (config: LegendConfig) => void
  onDelete?: () => void
  initial?: LegendConfig | null
  /** The canvas' node and link types — what the automatic rows come from. */
  types: CanvasTypes
  /** The legend's size on the canvas, so the preview shows what will fit. */
  size?: { width?: number | null; height?: number | null }
  title?: string
}

/** Type options for one kind; `exclude` holds types already listed elsewhere. */
function TypeOptions({ kind, exclude }: { kind: LegendEntryKind; exclude: Set<string> }) {
  if (kind === 'edge') {
    return (
      <>
        {EDGE_TYPES.filter((t) => !exclude.has(t)).map((t) => (
          <SelectItem key={t} value={t} className="text-sm">{EDGE_TYPE_LABELS[t]}</SelectItem>
        ))}
      </>
    )
  }
  const groups = DEVICE_TYPE_GROUPS
    .map((g) => ({ ...g, types: g.types.filter((t) => !exclude.has(t)) }))
    .filter((g) => g.types.length > 0)
  return (
    <>
      {groups.map((group, i) => (
        <Fragment key={group.label}>
          {i > 0 && <SelectSeparator className="bg-border" />}
          <SelectGroup>
            <SelectLabel className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/50 px-2 py-1">
              {group.label}
            </SelectLabel>
            {group.types.map((t) => (
              <SelectItem key={t} value={t} className="text-sm pl-4">{defaultLegendLabel('node', t)}</SelectItem>
            ))}
          </SelectGroup>
        </Fragment>
      ))}
    </>
  )
}

export function LegendModal({ open, onClose, onSubmit, onDelete, initial, types, size, title = 'Add Legend' }: LegendModalProps) {
  const [draft, setDraft] = useState<LegendConfig>({ title: LEGEND_DEFAULT_TITLE, columns: 1, ...initial })
  const legend = useMemo(() => resolveLegend(types, draft), [types, draft])
  const columnCount = clampLegendColumns(draft.columns)
  const previewWidth = size?.width || LEGEND_SIZE.width
  const previewHeight = Math.min(size?.height || LEGEND_SIZE.height, PREVIEW_MAX_HEIGHT)
  const previewScale = Math.min(1, PREVIEW_FIT_WIDTH / previewWidth)

  const listed = useMemo(() => {
    const byKind: Record<LegendEntryKind, Set<string>> = { node: new Set(), edge: new Set() }
    for (const row of legend.columns.flat()) byKind[row.kind].add(row.type)
    return byKind
  }, [legend])

  const moveKey = (key: string, column: number, index: number) =>
    setDraft((d) => moveLegendRow(d, types, key, column, index))
  const move = (row: LegendRow, column: number, index: number) => moveKey(row.key, column, index)

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    onSubmit({ ...draft, title: draft.title?.trim() || LEGEND_DEFAULT_TITLE })
    onClose()
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="bg-popover border-border text-foreground max-w-[calc(100%-2rem)] sm:max-w-5xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="text-sm font-semibold">{title}</DialogTitle>
        </DialogHeader>

        {/* Preview on the left (30%), everything that edits it on the right (70%). */}
        <form onSubmit={handleSubmit} className="grid grid-cols-[3fr_7fr] items-start gap-6 mt-1">
          {/* The legend as it will be drawn, at its canvas size, before any save.
              A dot grid behind it, like the canvas it sits on. Sticky, so it
              stays in view while the rows scroll. */}
          <section className="sticky top-0 flex min-w-0 flex-col gap-2">
            <SectionHeader aside={<span className="text-[11px] text-muted-foreground/60">Drag rows to reorder</span>}>
              Preview
            </SectionHeader>
            <div
              data-testid="legend-preview"
              className="flex justify-center rounded-lg border border-border bg-background px-3 py-4"
              style={{
                backgroundImage: 'radial-gradient(rgba(139,148,158,0.18) 1px, transparent 1px)',
                backgroundSize: '14px 14px',
              }}
            >
              <div
                data-testid="legend-preview-frame"
                style={{ width: previewWidth * previewScale, height: previewHeight * previewScale, flexShrink: 0, overflow: 'hidden' }}
              >
                <div
                  style={{
                    width: previewWidth,
                    height: previewHeight,
                    transform: `scale(${previewScale})`,
                    transformOrigin: 'top left',
                  }}
                >
                  <LegendView legend={legend} sortable onMove={moveKey} testIdPrefix="legend-preview" />
                </div>
              </div>
            </div>
          </section>

          <div className="flex min-w-0 flex-col gap-4">
            <section className="flex flex-col gap-3">
              <SectionHeader>Settings</SectionHeader>
              <div className="grid grid-cols-[1fr_auto] gap-3 items-end">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="legend-title" className="text-xs text-muted-foreground">Title</Label>
                  <Input
                    id="legend-title"
                    value={draft.title ?? ''}
                    placeholder={LEGEND_DEFAULT_TITLE}
                    onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
                    className="bg-secondary border-border h-8 text-sm"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label className="text-xs text-muted-foreground">Columns</Label>
                  <Select
                    value={String(columnCount)}
                    onValueChange={(v) => setDraft((d) => setLegendColumns(d, types, Number(v)))}
                  >
                    <SelectTrigger className={`${triggerClass} w-20`} aria-label="Legend columns">
                      <SelectValue>{String(columnCount)}</SelectValue>
                    </SelectTrigger>
                    <SelectContent className="bg-secondary border-border">
                      {COLUMN_CHOICES.map((n) => (
                        <SelectItem key={n} value={String(n)} className="text-sm">{n}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer w-fit">
                <input
                  type="checkbox"
                  checked={draft.auto !== false}
                  onChange={(e) => setDraft((d) => ({ ...d, auto: e.target.checked }))}
                />
                List the node and link types used on this canvas automatically
              </label>
            </section>

            <section className="flex flex-col gap-3">
              <SectionHeader
                aside={
                  <div className="flex gap-2">
                    <AddRowSelect kind="node" exclude={listed.node} onAdd={(t) => setDraft((d) => addLegendRow(d, 'node', t))} />
                    <AddRowSelect kind="edge" exclude={listed.edge} onAdd={(t) => setDraft((d) => addLegendRow(d, 'edge', t))} />
                  </div>
                }
              >
                Rows
              </SectionHeader>
              <div className="flex flex-col gap-3 max-h-[48vh] overflow-y-auto pr-1">
                {legend.columns.map((rows, column) => (
                  <div key={column} className="flex flex-col gap-1.5" data-testid={`legend-modal-column-${column}`}>
                    {columnCount > 1 && (
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                        Column {column + 1} · {rows.length}
                      </div>
                    )}
                    {rows.length === 0 && (
                      <div className="rounded-md border border-dashed border-border px-3 py-2 text-xs text-muted-foreground/60">
                        Empty — drag a row here in the preview, or use ← →
                      </div>
                    )}
                    {rows.map((row, index) => (
                      <div key={row.key} className="flex items-center gap-2" data-testid={`legend-modal-row-${row.key}`}>
                        <span className="flex w-6 shrink-0 justify-center" title={row.kind === 'node' ? 'Node type' : 'Link type'}>
                          <LegendSwatch kind={row.kind} type={row.type} />
                        </span>
                        <Select value={row.type} onValueChange={(v) => v && setDraft((d) => changeLegendRowType(d, row.key, v))}>
                          <SelectTrigger className={`${triggerClass} w-44 shrink-0`} aria-label={`Type of ${row.label}`}>
                            <SelectValue>{row.defaultLabel}</SelectValue>
                          </SelectTrigger>
                          <SelectContent className="bg-secondary border-border">
                            <TypeOptions kind={row.kind} exclude={new Set([...listed[row.kind]].filter((t) => t !== row.type))} />
                          </SelectContent>
                        </Select>
                        <div className="relative flex-1 min-w-0">
                          <Input
                            aria-label={`Label of ${row.defaultLabel}`}
                            value={row.customLabel}
                            placeholder={row.defaultLabel}
                            onChange={(e) => setDraft((d) => setLegendLabel(d, row.key, e.target.value))}
                            className={`bg-secondary border-border h-8 text-sm ${row.present ? '' : 'pr-24'}`}
                          />
                          {!row.present && (
                            <span
                              className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded-full border border-border px-2 py-px text-[10px] text-muted-foreground"
                              title="Listed by hand: no node or link of this type is on the canvas"
                            >
                              not on canvas
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center overflow-hidden rounded-md border border-border divide-x divide-border">
                          <RowButton label={`Move ${row.label} up`} disabled={index === 0} onClick={() => move(row, column, index - 1)}>
                            <ChevronUp size={14} />
                          </RowButton>
                          <RowButton label={`Move ${row.label} down`} disabled={index === rows.length - 1} onClick={() => move(row, column, index + 2)}>
                            <ChevronDown size={14} />
                          </RowButton>
                          {columnCount > 1 && (
                            <>
                              <RowButton label={`Move ${row.label} left`} disabled={column === 0} onClick={() => move(row, column - 1, index)}>
                                <ChevronLeft size={14} />
                              </RowButton>
                              <RowButton label={`Move ${row.label} right`} disabled={column === columnCount - 1} onClick={() => move(row, column + 1, index)}>
                                <ChevronRight size={14} />
                              </RowButton>
                            </>
                          )}
                        </div>
                        <RowButton
                          label={`Remove ${row.label}`}
                          className="rounded-md hover:text-[#f85149]"
                          onClick={() => setDraft((d) => removeLegendRow(d, row.key))}
                        >
                          <X size={14} />
                        </RowButton>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </section>

            <div className="flex items-center justify-between gap-2 pt-1">
              <div className="flex gap-2">
                {onDelete && (
                  <Button type="button" variant="ghost" size="sm" className="text-[#f85149] hover:text-[#f85149]" onClick={() => { onDelete(); onClose() }}>
                    <Trash2 size={14} /> Delete
                  </Button>
                )}
                <Button type="button" variant="ghost" size="sm" onClick={() => setDraft((d) => resetLegend(d))}>
                  <RotateCcw size={14} /> Reset rows
                </Button>
              </div>
              <div className="flex gap-2">
                <Button type="button" variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
                <Button type="submit" size="sm">Save</Button>
              </div>
            </div>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function RowButton({ label, disabled, onClick, className = '', children }: {
  label: string
  disabled?: boolean
  onClick: () => void
  className?: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={`h-8 w-8 inline-flex items-center justify-center bg-secondary/40 text-muted-foreground transition-colors hover:text-foreground hover:bg-secondary disabled:opacity-25 disabled:pointer-events-none ${className}`}
    >
      {children}
    </button>
  )
}

function AddRowSelect({ kind, exclude, onAdd }: { kind: LegendEntryKind; exclude: Set<string>; onAdd: (type: string) => void }) {
  const label = kind === 'node' ? '+ Node type' : '+ Link type'
  return (
    <Select value={null} onValueChange={(v) => v && onAdd(v as string)}>
      <SelectTrigger className={`${triggerClass} h-6 w-32 text-xs`} aria-label={label}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectContent className="bg-secondary border-border">
        <TypeOptions kind={kind} exclude={exclude} />
      </SelectContent>
    </Select>
  )
}
