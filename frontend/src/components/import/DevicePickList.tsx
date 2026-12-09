import type { ReactNode } from 'react'
import { Plus } from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'

export interface DeviceGroup<T extends string> {
  type: T
  label: string
  icon: LucideIcon
  color: string
  /** A line under the group's heading. */
  note?: ReactNode
}

interface DevicePickListProps<N extends { id: string }, T extends string> {
  devices: N[]
  checked: ReadonlySet<string>
  onToggle: (id: string) => void
  onToggleAll: () => void
  /** Display order; an empty group is skipped. */
  groups: readonly DeviceGroup<T>[]
  groupOf: (device: N) => T
  /** The row's text: name, address, details. */
  renderRow: (device: N) => ReactNode
  /** Drawn at the row's right edge (a signal badge). */
  renderTrailing?: (device: N) => ReactNode
  accent: string
}

/** The fetched devices, grouped by type, each with a tick for "add to canvas". */
export function DevicePickList<N extends { id: string }, T extends string>({
  devices, checked, onToggle, onToggleAll, groups, groupOf, renderRow, renderTrailing, accent,
}: DevicePickListProps<N, T>) {
  if (devices.length === 0) return null

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <input
          type="checkbox"
          checked={checked.size === devices.length}
          ref={(el) => { if (el) el.indeterminate = checked.size > 0 && checked.size < devices.length }}
          onChange={onToggleAll}
          className="w-3 h-3 cursor-pointer"
          style={{ accentColor: accent }}
          title="Select all"
        />
        <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
          Devices ({checked.size}/{devices.length} selected)
        </span>
      </div>

      {groups.map(({ type, label, icon: Icon, color, note }) => {
        const group = devices.filter((d) => groupOf(d) === type)
        if (group.length === 0) return null
        return (
          <div key={type}>
            <div className="flex items-center gap-1.5 mb-1">
              <Icon size={11} style={{ color }} />
              <span className="text-[10px] font-medium uppercase tracking-wider" style={{ color }}>
                {label} ({group.length})
              </span>
            </div>
            {note && <p className="text-[11px] text-muted-foreground mb-1">{note}</p>}
            {group.map((device) => {
              const on = checked.has(device.id)
              return (
                <div
                  key={device.id}
                  className={`flex items-start gap-2 p-2 mb-1 rounded-md text-xs cursor-pointer transition-colors border bg-secondary ${
                    on ? '' : 'border-transparent hover:bg-border'
                  }`}
                  style={on ? { borderColor: `${accent}66` } : undefined}
                  onClick={() => onToggle(device.id)}
                >
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => onToggle(device.id)}
                    onClick={(e) => e.stopPropagation()}
                    className="w-3 h-3 mt-0.5 cursor-pointer shrink-0"
                    style={{ accentColor: accent }}
                  />
                  <div className="flex-1 min-w-0">{renderRow(device)}</div>
                  {renderTrailing?.(device)}
                </div>
              )
            })}
          </div>
        )
      })}
    </div>
  )
}

interface AddToCanvasButtonProps {
  count: number
  onClick: () => void
  accent: string
  onAccent: string
}

/** The footer action once devices are fetched. */
export function AddToCanvasButton({ count, onClick, accent, onAccent }: AddToCanvasButtonProps) {
  return (
    <Button
      onClick={onClick}
      disabled={count === 0}
      style={{ background: accent, color: onAccent }}
      className="gap-1.5"
    >
      <Plus size={13} />
      Add {count} to Canvas
    </Button>
  )
}
