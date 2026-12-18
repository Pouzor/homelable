import { ArrowRight, Clock } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { brandIconUrl } from '@/utils/nodeIcons'
import { IMPORTERS, type Importer, type ImporterKey } from '@/utils/importers'

export type ImportSourceKey = ImporterKey

interface ImportSourceModalProps {
  open: boolean
  onClose: () => void
  onPick: (source: ImportSourceKey) => void
}

/**
 * The one entry point for every import. The sources are picked here rather than
 * listed in the sidebar: the list only grows, and a stack of near-identical
 * links reads worse the longer it gets.
 */
export function ImportSourceModal({ open, onClose, onPick }: ImportSourceModalProps) {
  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      {/* The dialog primitive pins `sm:max-w-sm`, and a variant utility outranks
          every plain `max-w-*` class — only an inline width actually widens it,
          and the tiles need the room. */}
      <DialogContent
        className="bg-popover border-border max-h-[85vh] flex flex-col"
        style={{ maxWidth: 'min(1120px, calc(100vw - 3rem))' }}
      >
        <DialogHeader>
          <DialogTitle className="text-foreground">Import from…</DialogTitle>
          <DialogDescription>
            Pick a source to pull devices from. Everything lands in the Device Inventory first — nothing
            touches the canvas until you approve it.
          </DialogDescription>
        </DialogHeader>

        <div className="flex-1 overflow-y-auto min-h-0 py-2">
          {/* Three across on a wide screen: nine compact tiles make three full
              rows, and the whole picker fits without scrolling. The scroll stays
              for small screens only. */}
          <div data-testid="import-source-grid" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {IMPORTERS.map((importer) => (
              <ImportSourceTile key={importer.key} importer={importer} onPick={() => onPick(importer.key)} />
            ))}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

function ImportSourceTile({ importer, onPick }: { importer: Importer; onPick: () => void }) {
  const { tile, accent, icon } = importer

  return (
    <button
      type="button"
      onClick={onPick}
      data-tour={tile.dataTour}
      aria-label={`Import from ${importer.product}`}
      className="group relative flex flex-col gap-2 rounded-lg border border-border bg-secondary p-3 text-left transition-colors cursor-pointer hover:bg-[#2a313a] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
    >
      {/* The accent only shows on hover/focus — four saturated brand colors side
          by side fight each other at rest. */}
      <span
        aria-hidden
        className="absolute inset-x-0 top-0 h-0.5 rounded-t-lg opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        style={{ backgroundColor: accent }}
      />

      {/* Glyph and name share one line: the tile stays short enough for three rows. */}
      <div className="flex items-center gap-2.5">
        <span
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md"
          style={{ backgroundColor: `${accent}1a` }}
        >
          <BrandGlyph slug={tile.brandSlug} accent={accent} fallback={icon} />
        </span>
        <div className="flex-1 text-sm font-medium text-foreground">{importer.product}</div>
        <ArrowRight
          size={16}
          className="text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        />
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">{tile.description}</p>

      <div className="mt-auto space-y-1.5">
        <div className="flex flex-wrap gap-1">
          {tile.imports.map((item) => (
            <span
              key={item}
              className="rounded border border-border bg-popover px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
            >
              {item}
            </span>
          ))}
        </div>
        <div className="flex items-start gap-1 text-[11px] text-muted-foreground">
          <Clock size={11} className="mt-0.5 shrink-0" />
          <span>
            {tile.duration}
            {tile.durationNote && <span className="text-muted-foreground/70"> · {tile.durationNote}</span>}
          </span>
        </div>
      </div>
    </button>
  )
}

/**
 * The brand logos come from the dashboard-icons CDN, which is offline in
 * standalone-ish setups and blocked on some networks — swap in the lucide icon
 * rather than leaving a broken image in the tile.
 */
function BrandGlyph({ slug, accent, fallback: Fallback }: { slug?: string; accent: string; fallback: LucideIcon }) {
  // No brand to fetch: draw the glyph rather than request a logo that 404s.
  if (!slug) return <Fallback size={22} style={{ color: accent }} />
  return (
    <>
      <img
        src={brandIconUrl(slug)}
        alt=""
        width={24}
        height={24}
        loading="lazy"
        style={{ width: 24, height: 24, objectFit: 'contain' }}
        onError={(e) => {
          const img = e.currentTarget
          img.style.display = 'none'
          img.nextElementSibling?.removeAttribute('hidden')
        }}
      />
      <span hidden>
        <Fallback size={22} style={{ color: accent }} />
      </span>
    </>
  )
}
