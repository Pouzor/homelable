import { useEffect, useMemo, useRef, useState } from 'react'
import { Cable } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { designsApi, type DiscoveredLink, type DiscoveredLinksData } from '@/api/client'
import { useCanvasStore } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { reviewCount, reviewLinks, type LinkReview } from '@/utils/linkReview'

const pairOf = (l: { source: string; target: string }) => `${l.source}|${l.target}`

/**
 * The toolbar's link review: shown when the SNMP links disagree with the
 * canvas. It lists what to draw, remove and relabel; Apply edits the canvas
 * and leaves it unsaved — saving stays the user's call.
 *
 * The links are fetched when a design opens and after a scan or sync ends
 * (`scanEventTs`), never on a timer.
 */
export function LinkReviewButton() {
  const designId = useDesignStore((s) => s.activeDesignId)
  const nodes = useCanvasStore((s) => s.nodes)
  const edges = useCanvasStore((s) => s.edges)
  const scanEventTs = useCanvasStore((s) => s.scanEventTs)
  const apply = useCanvasStore((s) => s.applyLinkReview)
  const [data, setData] = useState<{ designId: string; links: DiscoveredLinksData } | null>(null)
  const [open, setOpen] = useState(false)
  // What the user unticked; anything new shows ticked.
  const [skipped, setSkipped] = useState<Set<string>>(new Set())
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!designId) return
    let live = true
    designsApi.discoveredLinks(designId)
      .then((res) => { if (live) setData({ designId, links: res.data }) })
      .catch(() => { if (live) setData(null) })
    return () => { live = false }
  }, [designId, scanEventTs])

  useEffect(() => {
    if (!open) return
    const onPointer = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as globalThis.Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('pointerdown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const review = useMemo<LinkReview | null>(
    // Links fetched for the design just left must not be compared with this one.
    () => (data && data.designId === designId ? reviewLinks(nodes, edges, data.links) : null),
    [data, designId, nodes, edges],
  )
  const count = review ? reviewCount(review) : 0
  if (!review || count === 0) return null

  const labelOf = (id: string) => nodes.find((n) => n.id === id)?.data.label ?? id
  const ends = (l: { source: string; target: string }) => `${labelOf(l.source)} → ${labelOf(l.target)}`
  const keys = {
    add: (l: DiscoveredLink) => `add:${pairOf(l)}`,
    stale: (id: string) => `stale:${id}`,
    changed: (id: string) => `changed:${id}`,
  }
  const toggle = (key: string) => setSkipped((s) => {
    const next = new Set(s)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })
  const selection: LinkReview = {
    add: review.add.filter((l) => !skipped.has(keys.add(l))),
    stale: review.stale.filter((e) => !skipped.has(keys.stale(e.id))),
    changed: review.changed.filter((c) => !skipped.has(keys.changed(c.edge.id))),
  }
  const chosen = reviewCount(selection)

  const onApply = () => {
    apply(selection)
    setOpen(false)
    setSkipped(new Set())
    toast.success(`Applied ${chosen} link change(s) — save the canvas to keep them`)
  }

  const row = (key: string, title: string, detail: string | null) => (
    <label key={key} className="flex items-start gap-2 rounded px-2 py-1 cursor-pointer hover:bg-secondary">
      <input
        type="checkbox"
        className="mt-0.5 cursor-pointer"
        checked={!skipped.has(key)}
        onChange={() => toggle(key)}
        aria-label={title}
      />
      <span className="min-w-0">
        <span className="block text-xs text-foreground truncate">{title}</span>
        {detail && <span className="block text-[11px] text-muted-foreground font-mono truncate">{detail}</span>}
      </span>
    </label>
  )
  const linkDetail = (l: { label: string | null; speed: string | null }) =>
    [l.label, l.speed].filter(Boolean).join(' · ') || null

  return (
    <div ref={rootRef} className="relative flex items-center">
      <Button
        size="sm" variant="ghost"
        className="gap-1.5 text-muted-foreground hover:text-foreground cursor-pointer hover:bg-secondary"
        onClick={() => setOpen((o) => !o)}
        aria-haspopup="dialog"
        aria-expanded={open}
        title="The switches report links this canvas does not show"
      >
        <Cable size={14} /> {count} link change{count === 1 ? '' : 's'}
      </Button>
      {open && (
        <div role="dialog" aria-label="Discovered link changes"
          className="absolute right-0 top-full mt-1 z-50 w-96 max-h-[70vh] overflow-y-auto rounded-md border border-border bg-card p-2 shadow-lg space-y-2">
          <p className="px-2 text-[11px] text-muted-foreground leading-tight">
            From the last SNMP import. Applying edits the canvas; it is saved when you save.
          </p>
          {review.add.length > 0 && (
            <section>
              <h3 className="px-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Draw</h3>
              {review.add.map((l) => row(keys.add(l), ends(l), linkDetail(l)))}
            </section>
          )}
          {review.changed.length > 0 && (
            <section>
              <h3 className="px-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Update</h3>
              {review.changed.map(({ edge, link }) => row(
                keys.changed(edge.id),
                ends(edge),
                `${linkDetail({ label: edge.data?.label ?? null, speed: edge.data?.speed ?? null }) ?? '—'} ⇒ ${linkDetail(link) ?? '—'}`,
              ))}
            </section>
          )}
          {review.stale.length > 0 && (
            <section>
              <h3 className="px-2 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Remove — no longer seen</h3>
              {review.stale.map((e) => row(
                keys.stale(e.id), ends(e),
                linkDetail({ label: e.data?.label ?? null, speed: e.data?.speed ?? null }),
              ))}
            </section>
          )}
          <div className="flex justify-end gap-2 px-2 pt-1">
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setOpen(false)}>Close</Button>
            <Button size="sm" className="h-7 text-xs" disabled={chosen === 0} onClick={onApply}>
              Apply {chosen}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}
