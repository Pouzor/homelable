import { Fragment, useState, useEffect, useCallback } from 'react'
import { toast } from 'sonner'
import {
  Globe, Router, Network, Server, Layers, Box, Container, HardDrive,
  Cpu, Wifi, Camera, Printer, Monitor, Laptop, Smartphone, PlugZap, Anchor, Package, Circle, Flame,
  Radio, Zap, Lightbulb, RadioTower, Share2, BrainCircuit,
  type LucideIcon,
} from 'lucide-react'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { useThemeStore } from '@/stores/themeStore'
import { useCanvasStore } from '@/stores/canvasStore'
import { MIN_HANDLES, clampHandles, sideDefault } from '@/utils/handleUtils'
import { THEMES } from '@/utils/themes'
import { applyOpacity } from '@/utils/colorUtils'
import type {
  NodeType, EdgeType, NodeTypeStyle, EdgeTypeStyle, CustomStyleDef, EdgePathStyle, EdgeLineStyle,
} from '@/types'
import { NODE_TYPE_LABELS, EDGE_TYPE_LABELS } from '@/types'
import {
  EDGE_LINE_STYLES, EDGE_LINE_STYLE_LABELS, EDGE_TYPE_BASE_WIDTH, EDGE_TYPE_DEFAULT_LINE,
  clampWidthMult, dashArrayFor,
} from '@/utils/edgeLineStyle'
import { MIN_ANIM_SPEED, MAX_ANIM_SPEED, clampAnimSpeed, resolveAnimColor } from '@/utils/edgeAnimation'
import { MarkerShapePicker } from './MarkerShapePicker'

// ── Node types exposed for custom style, grouped by category (skip groupRect/group) ──

const NODE_TYPE_GROUPS: { label: string; types: NodeType[] }[] = [
  { label: 'Hardware',       types: ['isp', 'router', 'firewall', 'switch', 'server', 'ai_server', 'nas', 'kvm', 'ap', 'printer'] },
  { label: 'Virtualization', types: ['proxmox', 'xcpng', 'vm', 'lxc', 'docker_host', 'docker_container'] },
  { label: 'IoT',            types: ['iot', 'camera', 'cpl'] },
  { label: 'Zigbee',         types: ['zigbee_coordinator', 'zigbee_router', 'zigbee_enddevice'] },
  { label: 'Z-Wave',         types: ['zwave_coordinator', 'zwave_router', 'zwave_enddevice'] },
  { label: 'Personal',       types: ['computer', 'laptop', 'mobile'] },
  { label: 'Generic',        types: ['generic'] },
]

const EDITABLE_EDGE_TYPES: EdgeType[] = ['ethernet', 'wifi', 'iot', 'vlan', 'virtual', 'cluster', 'fibre', 'electrical', 'zigbee_mesh']

const NODE_ICONS: Record<string, LucideIcon> = {
  isp: Globe, router: Router, firewall: Flame, switch: Network, server: Server, ai_server: BrainCircuit, proxmox: Layers, xcpng: Layers,
  vm: Box, lxc: Container, nas: HardDrive, iot: Cpu, ap: Wifi,
  camera: Camera, printer: Printer, computer: Monitor, laptop: Laptop, mobile: Smartphone, cpl: PlugZap,
  docker_host: Anchor, docker_container: Package,
  zigbee_coordinator: Radio, zigbee_router: Zap, zigbee_enddevice: Lightbulb,
  zwave_coordinator: RadioTower, zwave_router: Share2, zwave_enddevice: Lightbulb,
  generic: Circle,
}

// ── Default style for a node type (from default theme) ─────────────────────

function defaultNodeStyle(nodeType: NodeType): NodeTypeStyle {
  const accent = THEMES.default.colors.nodeAccents[nodeType] ?? THEMES.default.colors.nodeAccents.generic
  return {
    borderColor: accent.border,
    borderOpacity: 1,
    bgColor: THEMES.default.colors.nodeCardBackground,
    bgOpacity: 1,
    iconColor: accent.icon,
    iconOpacity: 1,
    width: 0,
    height: 0,
  }
}

function defaultEdgeStyle(edgeType: EdgeType): EdgeTypeStyle {
  return {
    color: THEMES.default.colors.edgeColors[edgeType],
    opacity: 1,
    pathStyle: 'bezier',
    lineStyle: EDGE_TYPE_DEFAULT_LINE[edgeType],
    widthMult: 1,
    animated: 'none',
    arrowStart: 'none',
    arrowEnd: 'none',
    showLqi: false,
  }
}

/** Edge types the Zigbee import writes an LQI onto — the only ones worth
 *  offering the "show LQI" toggle for. */
const LQI_EDGE_TYPES: EdgeType[] = ['iot', 'zigbee_mesh']

// ── Edge line preview (renders the actual dash pattern + width) ────────────────

interface EdgeLineSwatchProps {
  color: string
  lineStyle: EdgeLineStyle
  strokeWidth: number
  width?: number
}

function EdgeLineSwatch({ color, lineStyle, strokeWidth, width = 40 }: EdgeLineSwatchProps) {
  const h = 12
  return (
    <svg width={width} height={h} className="shrink-0" aria-hidden>
      <line
        x1={2}
        y1={h / 2}
        x2={width - 2}
        y2={h / 2}
        stroke={color}
        strokeWidth={strokeWidth}
        strokeDasharray={dashArrayFor(lineStyle, strokeWidth)}
        strokeLinecap={lineStyle === 'dotted' ? 'round' : 'butt'}
      />
    </svg>
  )
}

// ── Color + opacity row ──────────────────────────────────────────────────────

interface ColorRowProps {
  label: string
  color: string
  opacity: number
  onColorChange: (v: string) => void
  onOpacityChange: (v: number) => void
}

function ColorRow({ label, color, opacity, onColorChange, onOpacityChange }: ColorRowProps) {
  return (
    <div className="flex items-center gap-3">
      <span className="text-xs text-muted-foreground w-20 shrink-0">{label}</span>
      <input
        type="color"
        value={color}
        onChange={(e) => onColorChange(e.target.value)}
        className="w-7 h-7 rounded cursor-pointer border border-border bg-transparent p-0.5"
      />
      <div className="flex items-center gap-2 flex-1">
        <input
          type="range"
          min={0}
          max={1}
          step={0.01}
          value={opacity}
          onChange={(e) => onOpacityChange(parseFloat(e.target.value))}
          className="flex-1 h-1 accent-primary"
        />
        <span className="text-xs text-muted-foreground w-8 text-right">
          {Math.round(opacity * 100)}%
        </span>
      </div>
      <div
        className="w-5 h-5 rounded border border-border shrink-0"
        style={{ background: applyOpacity(color, opacity) }}
      />
    </div>
  )
}

// ── Node type editor ─────────────────────────────────────────────────────────

interface NodeEditorProps {
  nodeType: NodeType
  style: NodeTypeStyle
  onChange: (s: NodeTypeStyle) => void
  onApplyToExisting: () => void
}

function NodeEditor({ nodeType, style, onChange, onApplyToExisting }: NodeEditorProps) {
  const set = useCallback(<K extends keyof NodeTypeStyle>(k: K, v: NodeTypeStyle[K]) => {
    onChange({ ...style, [k]: v })
  }, [style, onChange])

  return (
    <div className="flex flex-col gap-4">
      <div className="text-sm font-semibold text-foreground">{NODE_TYPE_LABELS[nodeType]}</div>
      <div className="flex flex-col gap-3">
        <ColorRow
          label="Border"
          color={style.borderColor}
          opacity={style.borderOpacity}
          onColorChange={(v) => set('borderColor', v)}
          onOpacityChange={(v) => set('borderOpacity', v)}
        />
        <ColorRow
          label="Background"
          color={style.bgColor}
          opacity={style.bgOpacity}
          onColorChange={(v) => set('bgColor', v)}
          onOpacityChange={(v) => set('bgOpacity', v)}
        />
        <ColorRow
          label="Icon"
          color={style.iconColor}
          opacity={style.iconOpacity}
          onColorChange={(v) => set('iconColor', v)}
          onOpacityChange={(v) => set('iconOpacity', v)}
        />
      </div>

      <div className="border-t border-border pt-3">
        <div className="text-xs text-muted-foreground mb-1">Default size</div>
        <div className="text-xs text-muted-foreground/60 mb-2">0 = auto (min 140 × 50 px, grows with content)</div>
        <div className="flex gap-3">
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">W</span>
            <input
              type="number"
              min={0}
              step={10}
              value={style.width}
              onChange={(e) => set('width', parseInt(e.target.value, 10) || 0)}
              className="w-20 h-7 text-xs bg-background border border-border rounded px-2 text-foreground"
            />
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs text-muted-foreground">H</span>
            <input
              type="number"
              min={0}
              step={10}
              value={style.height}
              onChange={(e) => set('height', parseInt(e.target.value, 10) || 0)}
              className="w-20 h-7 text-xs bg-background border border-border rounded px-2 text-foreground"
            />
          </div>
        </div>
      </div>

      <div className="border-t border-border pt-3">
        <div className="text-xs text-muted-foreground mb-1">Default connection points</div>
        <div className="text-xs text-muted-foreground/60 mb-2">New {NODE_TYPE_LABELS[nodeType]} nodes start with these (0–64 per side)</div>
        <div className="grid grid-cols-2 gap-2">
          {([
            ['Top', 'top', 'topHandles'],
            ['Right', 'right', 'rightHandles'],
            ['Bottom', 'bottom', 'bottomHandles'],
            ['Left', 'left', 'leftHandles'],
          ] as const).map(([label, side, key]) => (
            <div key={side} className="flex items-center gap-2">
              <span className="text-xs text-muted-foreground w-12">{label}</span>
              <input
                type="number"
                min={MIN_HANDLES}
                max={64}
                step={1}
                value={style[key] ?? sideDefault(side)}
                onChange={(e) => set(key, clampHandles(side, parseInt(e.target.value, 10)))}
                aria-label={`${label} default connection points`}
                className="w-16 h-7 text-xs bg-background border border-border rounded px-2 text-foreground"
              />
            </div>
          ))}
        </div>
      </div>

      <Button
        size="sm"
        className="self-start bg-primary text-primary-foreground hover:bg-primary/90"
        onClick={onApplyToExisting}
      >
        Apply to existing {NODE_TYPE_LABELS[nodeType]} nodes
      </Button>
    </div>
  )
}

// ── Edge type editor ─────────────────────────────────────────────────────────

interface EdgeEditorProps {
  edgeType: EdgeType
  style: EdgeTypeStyle
  onChange: (s: EdgeTypeStyle) => void
  onApplyToExisting: () => void
}

function EdgeEditor({ edgeType, style, onChange, onApplyToExisting }: EdgeEditorProps) {
  const set = useCallback(<K extends keyof EdgeTypeStyle>(k: K, v: EdgeTypeStyle[K]) => {
    onChange({ ...style, [k]: v })
  }, [style, onChange])

  const animSpeed = clampAnimSpeed(style.animSpeed)
  const animColor = resolveAnimColor(style.animColor)

  return (
    <div className="flex flex-col gap-4">
      <div className="text-sm font-semibold text-foreground">{EDGE_TYPE_LABELS[edgeType]}</div>
      <div className="flex flex-col gap-3">
        <ColorRow
          label="Color"
          color={style.color}
          opacity={style.opacity}
          onColorChange={(v) => set('color', v)}
          onOpacityChange={(v) => set('opacity', v)}
        />
      </div>

      <div className="border-t border-border pt-3 flex flex-col gap-3">
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs text-muted-foreground">Line style</span>
            <EdgeLineSwatch
              color={applyOpacity(style.color, style.opacity)}
              lineStyle={style.lineStyle}
              strokeWidth={EDGE_TYPE_BASE_WIDTH[edgeType] * style.widthMult}
              width={72}
            />
          </div>
          <div className="flex gap-2">
            {EDGE_LINE_STYLES.map((ls) => (
              <button
                key={ls}
                type="button"
                onClick={() => set('lineStyle', ls)}
                className="px-3 py-1 text-xs rounded border transition-colors"
                style={{
                  borderColor: style.lineStyle === ls ? '#00d4ff' : '#30363d',
                  background: style.lineStyle === ls ? '#00d4ff22' : 'transparent',
                  color: style.lineStyle === ls ? '#00d4ff' : '#8b949e',
                }}
              >
                {EDGE_LINE_STYLE_LABELS[ls]}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs text-muted-foreground">Line width</span>
            <span className="text-xs text-muted-foreground">{style.widthMult}×</span>
          </div>
          <input
            type="range"
            min={1}
            max={4}
            step={1}
            value={style.widthMult}
            onChange={(e) => set('widthMult', clampWidthMult(parseInt(e.target.value, 10)))}
            aria-label="Line width multiplier"
            className="w-full h-1 accent-primary"
          />
        </div>

        <div>
          <div className="text-xs text-muted-foreground mb-2">Path style</div>
          <div className="flex gap-2">
            {(['bezier', 'smooth'] as EdgePathStyle[]).map((ps) => (
              <button
                key={ps}
                type="button"
                onClick={() => set('pathStyle', ps)}
                className="px-3 py-1 text-xs rounded border transition-colors"
                style={{
                  borderColor: style.pathStyle === ps ? '#00d4ff' : '#30363d',
                  background: style.pathStyle === ps ? '#00d4ff22' : 'transparent',
                  color: style.pathStyle === ps ? '#00d4ff' : '#8b949e',
                }}
              >
                {ps.charAt(0).toUpperCase() + ps.slice(1)}
              </button>
            ))}
          </div>
        </div>

        <div>
          <div className="text-xs text-muted-foreground mb-2">Animation</div>
          <select
            value={style.animated}
            onChange={(e) => set('animated', e.target.value as EdgeTypeStyle['animated'])}
            className="w-full h-7 text-xs bg-background border border-border rounded px-2 text-foreground"
          >
            <option value="none">None</option>
            <option value="basic">Basic</option>
            <option value="flow">Flow</option>
            <option value="snake">Snake</option>
          </select>
        </div>

        {/* Speed and highlight colour apply live to every edge of this type,
            whatever its own animation mode — no "Apply to existing" needed. */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className="text-xs text-muted-foreground">Animation speed</span>
            <span className="text-xs text-muted-foreground">{animSpeed}×</span>
          </div>
          <input
            type="range"
            min={MIN_ANIM_SPEED}
            max={MAX_ANIM_SPEED}
            step={0.25}
            value={animSpeed}
            onChange={(e) => set('animSpeed', clampAnimSpeed(parseFloat(e.target.value)))}
            aria-label="Animation speed multiplier"
            className="w-full h-1 accent-primary"
          />
        </div>

        <div>
          <div className="text-xs text-muted-foreground mb-1">Animation color</div>
          <div className="text-xs text-muted-foreground/60 mb-2">Snake and Flow highlight. Basic keeps the line color.</div>
          <div className="flex items-center gap-3">
            <input
              type="color"
              value={animColor ?? style.color}
              onChange={(e) => set('animColor', e.target.value)}
              aria-label="Animation color"
              className="w-7 h-7 rounded cursor-pointer border border-border bg-transparent p-0.5"
            />
            <span className="text-xs text-muted-foreground flex-1">
              {animColor ? animColor : 'Same as line'}
            </span>
            {animColor && (
              <button
                type="button"
                onClick={() => set('animColor', undefined)}
                className="px-2 py-0.5 text-xs rounded border border-border text-muted-foreground hover:text-foreground"
              >
                Reset
              </button>
            )}
          </div>
        </div>

        <div>
          <div className="text-xs text-muted-foreground mb-2">Endpoints</div>
          <div className="flex flex-col gap-1.5">
            <MarkerShapePicker label="Start" value={style.arrowStart} onChange={(s) => set('arrowStart', s)} />
            <MarkerShapePicker label="End" value={style.arrowEnd} onChange={(s) => set('arrowEnd', s)} />
          </div>
        </div>

        {/* Only the Zigbee-imported types carry an LQI; a link without one
            prints nothing either way, so the toggle stays where it means
            something. Applies live — no "Apply to existing" round-trip. */}
        {LQI_EDGE_TYPES.includes(edgeType) && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer">
            <input
              type="checkbox"
              checked={style.showLqi ?? false}
              onChange={(e) => set('showLqi', e.target.checked)}
              className="accent-primary cursor-pointer"
            />
            Show LQI on the link
          </label>
        )}
      </div>

      <Button
        size="sm"
        className="self-start bg-primary text-primary-foreground hover:bg-primary/90"
        onClick={onApplyToExisting}
      >
        Apply to existing {EDGE_TYPE_LABELS[edgeType]} edges
      </Button>
    </div>
  )
}

// ── Main modal ───────────────────────────────────────────────────────────────

type Tab = 'nodes' | 'edges'
type Selection = { kind: 'node'; type: NodeType } | { kind: 'edge'; type: EdgeType } | null

interface CustomStyleModalProps {
  open: boolean
  onClose: () => void
  /** When opening, preselect this node type's editor (shortcut from NodeModal). */
  initialNodeType?: NodeType
}

export function CustomStyleModal({ open, onClose, initialNodeType }: CustomStyleModalProps) {
  const { customStyle, setCustomStyle } = useThemeStore()
  const { markUnsaved, applyTypeNodeStyle, applyTypeEdgeStyle, applyAllCustomStyles } = useCanvasStore()

  const [tab, setTab] = useState<Tab>('nodes')
  const [selection, setSelection] = useState<Selection>(null)
  const [draft, setDraft] = useState<CustomStyleDef>(() => ({
    nodes: { ...customStyle.nodes },
    edges: { ...customStyle.edges },
  }))

  // Reset the draft to the saved customStyle whenever the modal is (re)opened.
  // The parent keeps this component mounted and only toggles `open`, so Radix's
  // onOpenChange never fires for a parent-driven open — we key off the prop edge
  // instead. Without this, abandoned edits (Cancel) would leak into the next open.
  useEffect(() => {
    if (open) {
      setDraft({ nodes: { ...customStyle.nodes }, edges: { ...customStyle.edges } })
      if (initialNodeType) {
        setTab('nodes')
        setSelection({ kind: 'node', type: initialNodeType })
      } else {
        setSelection(null)
      }
    }
    // Intentional snapshot-on-open: we don't want live customStyle changes to
    // clobber an in-progress edit, only a fresh open should reset.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const handleOpen = (isOpen: boolean) => {
    if (!isOpen) onClose()
  }

  const getNodeStyle = (t: NodeType): NodeTypeStyle =>
    draft.nodes[t] ?? defaultNodeStyle(t)

  const getEdgeStyle = (t: EdgeType): EdgeTypeStyle =>
    draft.edges[t] ?? defaultEdgeStyle(t)

  const handleNodeChange = (t: NodeType, s: NodeTypeStyle) =>
    setDraft((d) => ({ ...d, nodes: { ...d.nodes, [t]: s } }))

  const handleEdgeChange = (t: EdgeType, s: EdgeTypeStyle) =>
    setDraft((d) => ({ ...d, edges: { ...d.edges, [t]: s } }))

  const handleApplyNodeType = (t: NodeType) => {
    const style = getNodeStyle(t)
    applyTypeNodeStyle(t, style)
    toast.success(`Applied style to all ${NODE_TYPE_LABELS[t]} nodes`)
  }

  const handleApplyEdgeType = (t: EdgeType) => {
    const style = getEdgeStyle(t)
    applyTypeEdgeStyle(t, style)
    toast.success(`Applied style to all ${EDGE_TYPE_LABELS[t]} edges`)
  }

  const handleSave = () => {
    setCustomStyle(draft)
    markUnsaved()
    toast.success('Custom style saved — save your canvas to persist')
    onClose()
  }

  const handleApplyAll = () => {
    setCustomStyle(draft)
    applyAllCustomStyles(draft)
    markUnsaved()
    toast.success('Custom style applied to all nodes and edges')
    onClose()
  }

  const selectedNodeStyle = selection?.kind === 'node' ? getNodeStyle(selection.type) : null
  const selectedEdgeStyle = selection?.kind === 'edge' ? getEdgeStyle(selection.type) : null

  return (
    <Dialog open={open} onOpenChange={handleOpen}>
      <DialogContent className="bg-popover border-border max-w-[calc(100%-2rem)] sm:max-w-3xl max-h-[90vh] flex flex-col p-0 gap-0">
        <DialogHeader className="px-5 pt-5 pb-3 border-b border-border">
          <DialogTitle className="text-sm font-semibold">Custom Style Editor</DialogTitle>
        </DialogHeader>

        <div className="flex flex-1 overflow-hidden min-h-0">
          {/* Left panel — type list */}
          <div className="w-52 shrink-0 border-r border-border flex flex-col overflow-hidden">
            {/* Tabs */}
            <div className="flex border-b border-border">
              {(['nodes', 'edges'] as Tab[]).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => { setTab(t); setSelection(null) }}
                  className="flex-1 py-2 text-xs font-medium transition-colors"
                  style={{
                    borderBottom: tab === t ? '2px solid #00d4ff' : '2px solid transparent',
                    color: tab === t ? '#00d4ff' : '#8b949e',
                  }}
                >
                  {t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>

            {/* Type list */}
            <div className="flex-1 overflow-y-auto py-1">
              {tab === 'nodes' && NODE_TYPE_GROUPS.map((group) => (
                <Fragment key={group.label}>
                  <div className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/60">
                    {group.label}
                  </div>
                  {group.types.map((t) => {
                    const Icon = NODE_ICONS[t] ?? Circle
                    const style = draft.nodes[t]
                    const isSelected = selection?.kind === 'node' && selection.type === t
                    const swatchColor = style
                      ? applyOpacity(style.borderColor, style.borderOpacity)
                      : THEMES.default.colors.nodeAccents[t]?.border ?? '#8b949e'

                    return (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setSelection({ kind: 'node', type: t })}
                        className="w-full flex items-center gap-2 px-3 py-2 text-xs transition-colors text-left"
                        style={{
                          background: isSelected ? '#21262d' : 'transparent',
                          color: isSelected ? '#e6edf3' : '#8b949e',
                        }}
                      >
                        <Icon size={13} />
                        <span className="flex-1 truncate">{NODE_TYPE_LABELS[t]}</span>
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ background: swatchColor }}
                        />
                      </button>
                    )
                  })}
                </Fragment>
              ))}

              {tab === 'edges' && EDITABLE_EDGE_TYPES.map((t) => {
                const style = draft.edges[t]
                const isSelected = selection?.kind === 'edge' && selection.type === t
                const swatchColor = style
                  ? applyOpacity(style.color, style.opacity)
                  : THEMES.default.colors.edgeColors[t]
                const lineStyle = style?.lineStyle ?? EDGE_TYPE_DEFAULT_LINE[t]
                const widthMult = clampWidthMult(style?.widthMult)

                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setSelection({ kind: 'edge', type: t })}
                    className="w-full flex items-center gap-2 px-3 py-2 text-xs transition-colors text-left"
                    style={{
                      background: isSelected ? '#21262d' : 'transparent',
                      color: isSelected ? '#e6edf3' : '#8b949e',
                    }}
                  >
                    <span className="flex-1 truncate">{EDGE_TYPE_LABELS[t]}</span>
                    <EdgeLineSwatch
                      color={swatchColor}
                      lineStyle={lineStyle}
                      strokeWidth={EDGE_TYPE_BASE_WIDTH[t] * widthMult}
                    />
                  </button>
                )
              })}
            </div>
          </div>

          {/* Right panel — editor */}
          <div className="flex-1 overflow-y-auto p-5">
            {!selection && (
              <div className="flex items-center justify-center h-full text-xs text-muted-foreground">
                Select a {tab === 'nodes' ? 'node type' : 'edge type'} from the list to edit its style
              </div>
            )}

            {selection?.kind === 'node' && selectedNodeStyle && (
              <NodeEditor
                key={selection.type}
                nodeType={selection.type}
                style={selectedNodeStyle}
                onChange={(s) => handleNodeChange(selection.type, s)}
                onApplyToExisting={() => handleApplyNodeType(selection.type)}
              />
            )}

            {selection?.kind === 'edge' && selectedEdgeStyle && (
              <EdgeEditor
                key={selection.type}
                edgeType={selection.type}
                style={selectedEdgeStyle}
                onChange={(s) => handleEdgeChange(selection.type, s)}
                onApplyToExisting={() => handleApplyEdgeType(selection.type)}
              />
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex justify-between gap-2 px-5 py-3 border-t border-border">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-muted-foreground hover:text-foreground"
            onClick={onClose}
          >
            Cancel
          </Button>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="border-border text-foreground hover:bg-secondary"
              onClick={handleSave}
            >
              Save Custom Style
            </Button>
            <Button
              type="button"
              size="sm"
              className="bg-primary text-primary-foreground hover:bg-primary/90"
              onClick={handleApplyAll}
            >
              Apply All to Canvas
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
