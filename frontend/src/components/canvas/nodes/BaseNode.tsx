import { createElement, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { NodeResizer, useUpdateNodeInternals, useViewport, type NodeProps, type Node } from '@xyflow/react'
import { Cpu, MemoryStick, HardDrive, ExternalLink, Layers, ChevronRight, type LucideIcon } from 'lucide-react'
import type { NodeData } from '@/types'
import { resolveNodeColors } from '@/utils/nodeColors'
import { resolveNodeIcon, isImageIconKey } from '@/utils/nodeIcons'
import { NodeIcon } from '@/components/ui/NodeIcon'
import { ServiceIcon } from '@/components/ui/ServiceIcon'
import { resolvePropertyIcon } from '@/utils/propertyIcons'
import { useThemeStore } from '@/stores/themeStore'
import { THEMES } from '@/utils/themes'
import { useCanvasStore, serviceStatusKey } from '@/stores/canvasStore'
import { useDesignStore } from '@/stores/designStore'
import { maskIp, primaryIp, splitIps } from '@/utils/maskIp'
import { sideHandleCount } from '@/utils/handleUtils'
import { SideHandles } from './SideHandles'
import { getServiceUrl } from '@/utils/serviceUrl'

interface BaseNodeProps extends NodeProps<Node<NodeData>> {
  icon: LucideIcon
}

function formatStorage(gb: number): string {
  if (gb >= 1024) return `${(gb / 1024).toFixed(1).replace(/\.0$/, '')} TB`
  return `${gb} GB`
}

export function BaseNode({ id, data, selected, icon: typeIcon, width, height }: BaseNodeProps) {
  const updateNodeInternals = useUpdateNodeInternals()
  useEffect(() => { updateNodeInternals(id) }, [data.top_handles, data.bottom_handles, data.left_handles, data.right_handles, id, updateNodeInternals])

  const { zoom } = useViewport()
  const borderWidth = useMemo(() => Math.max(1, 1 / zoom), [zoom])

  const activeTheme = useThemeStore((s) => s.activeTheme)
  const hideIp = useCanvasStore((s) => s.hideIp)
  const serviceStatuses = useCanvasStore((s) => s.serviceStatuses)
  const growNodeHeight = useCanvasStore((s) => s.growNodeHeight)
  const theme = THEMES[activeTheme]

  const resolvedIcon = resolveNodeIcon(typeIcon, data.custom_icon)
  const colors = resolveNodeColors(data, activeTheme)
  const statusColor = theme.colors.statusColors[data.status]
  const isOnline = data.status === 'online'
  // Hiding a service is a property of this node, not of the device: another
  // canvas drawing the same device answers for itself.
  const services = (data.services ?? []).filter((svc) => svc.visible !== false)
  const showServices = data.custom_colors?.show_services === true
  const serviceHost = data.ip ? primaryIp(data.ip) : data.hostname
  // Drill-down: the design this node opens. Only drawn when that design is
  // known here — the live view loads no design list, so it shows no button.
  const linkedDesign = useDesignStore((s) =>
    data.linked_design_id ? s.designs.find((d) => d.id === data.linked_design_id) : undefined)
  const openLinkedDesign = useDesignStore((s) => s.openLinkedDesign)

  // Properties: prefer new system; fall back to legacy hardware fields for unmigrated nodes
  const visibleProperties = data.properties?.filter((p) => p.visible) ?? null
  const showLegacyHardware = !data.properties && data.show_hardware &&
    (data.cpu_count != null || data.cpu_model || data.ram_gb != null || data.disk_gb != null)

  // Resolved per-side connection-point counts (missing field → side default).
  const topCount = sideHandleCount(data, 'top')
  const bottomCount = sideHandleCount(data, 'bottom')
  const leftCount = sideHandleCount(data, 'left')
  const rightCount = sideHandleCount(data, 'right')

  // A stored height is a minimum (#630): keep it while the content fits, grow
  // it just enough when the content no longer does, never shrink it. The
  // content wrapper is shrink-0, so overflowing content spills past the card's
  // padding box instead of being squashed, and the overflow is measurable.
  // The same measure floors the resize handle, so a drag cannot pull the card
  // under its content and then fight the grow on every step.
  const cardRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [contentFit, setContentFit] = useState(0)
  useLayoutEffect(() => {
    const card = cardRef.current
    const content = contentRef.current
    if (!card || !content) return
    const borders = card.offsetHeight - card.clientHeight
    setContentFit(Math.ceil(content.offsetHeight + borders))
    if (!height) return
    const overflow = content.offsetHeight - card.clientHeight
    if (overflow > 0) growNodeHeight(id, height + overflow)
  }, [id, height, data, hideIp, growNodeHeight])

  return (
    <div
      ref={cardRef}
      className="relative flex flex-col rounded-lg border transition-all duration-200"
      style={{
        background: colors.background,
        borderColor: colors.border,
        borderWidth,
        boxShadow: isOnline && selected
          ? `0 0 0 ${borderWidth}px ${colors.border}, 0 0 10px ${colors.border}2e, 0 0 3px ${colors.border}1a`
          : isOnline
          ? `0 0 10px ${colors.border}2e, 0 0 3px ${colors.border}1a`
          : selected
          ? `0 0 0 ${borderWidth}px ${colors.border}, 0 0 8px ${colors.border}44`
          : 'none',
        opacity: data.status === 'offline' ? 0.55 : 1,
        // Grow node so each handle stays clickable (~14px slot on each axis).
        minWidth: Math.max(140, Math.max(topCount, bottomCount) * 14),
        minHeight: Math.max(50, Math.max(leftCount, rightCount) * 14),
        width: width ? '100%' : undefined,
        height: height ? '100%' : undefined,
      }}
    >
      <NodeResizer
        isVisible={selected}
        minWidth={140}
        minHeight={Math.max(50, contentFit)}
        lineStyle={{ borderColor: 'transparent' }}
        handleStyle={{ borderColor: colors.border, background: colors.border, width: 8, height: 8, borderRadius: 2 }}
      />
      <SideHandles
        data={data}
        sides={['top', 'left', 'right']}
        handleBackground={theme.colors.handleBackground}
        handleBorder={theme.colors.handleBorder}
        labelColor={theme.colors.nodeSubtextColor}
        showLabels
      />

      {/* Status dot — absolute to avoid affecting node auto-width */}
      <div
        className="absolute top-2 right-2 w-1.5 h-1.5 rounded-full"
        style={{ backgroundColor: statusColor }}
        title={data.status}
      />

      <div ref={contentRef} className="flex flex-col shrink-0 min-w-0">
        {/* Main row */}
        <div className="flex flex-row items-center gap-2.5 px-2.5 py-2 min-w-0 overflow-hidden">
          {/* Icon */}
          <div
            className="flex items-center justify-center w-7 h-7 rounded-md shrink-0"
            style={{
              color: isOnline ? colors.icon : theme.colors.nodeSubtextColor,
              background: theme.colors.nodeIconBackground,
            }}
          >
            {isImageIconKey(data.custom_icon)
              ? <NodeIcon typeIcon={typeIcon} customIconKey={data.custom_icon} size={15} />
              : createElement(resolvedIcon, { size: 15 })}
          </div>

          {/* Label + IP */}
          <div className="flex flex-col min-w-0">
            <div
              className="text-xs font-medium leading-tight truncate"
              style={{ color: theme.colors.nodeLabelColor }}
              title={data.label}
            >
              {data.label}
            </div>
            {data.ip && splitIps(data.ip).map((ip) => (
              <div
                key={ip}
                className="font-mono text-[10px] truncate"
                style={{ color: theme.colors.nodeSubtextColor }}
                title={ip}
              >
                {hideIp ? maskIp(ip) : ip}
              </div>
            ))}
          </div>
        </div>

        {/* Properties section (new system) */}
        {visibleProperties && visibleProperties.length > 0 && (
          <>
            <div style={{ height: 1, background: `${colors.border}44`, margin: '0 8px' }} />
            <div className="flex flex-col gap-1 px-2.5 py-1.5 overflow-hidden">
              {visibleProperties.map((prop) => {
                const Icon = resolvePropertyIcon(prop.icon)
                const hasValue = Boolean(prop.value.trim())
                return (
                  <div key={prop.key} className="flex items-center gap-1 font-mono text-[10px] min-w-0 overflow-hidden" style={{ color: theme.colors.nodeSubtextColor }}>
                    {Icon && <Icon size={9} className="shrink-0" />}
                    <span className={hasValue ? 'truncate max-w-15 shrink-0' : 'truncate min-w-0'} title={prop.key}>{prop.key}</span>
                    {hasValue && (
                      <span className="truncate min-w-0" title={prop.value}>· {prop.value}</span>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )}

        {showServices && services.length > 0 && (
          <>
            <div style={{ height: 1, background: `${colors.border}44`, margin: '0 8px' }} />
            <div className="flex flex-col gap-1 px-2.5 py-1.5 overflow-hidden">
              {services.map((svc, idx) => {
                const url = getServiceUrl(svc, serviceHost)
                const svcOffline = serviceStatuses[serviceStatusKey(id, svc.port, svc.protocol, svc.host)] === 'offline'
                const row = (
                  <div
                    className="nodrag flex items-center justify-between gap-2 px-1.5 py-1 rounded text-[10px] min-w-0 overflow-hidden"
                    style={{
                      background: theme.colors.nodeIconBackground,
                      color: theme.colors.nodeSubtextColor,
                    }}
                  >
                    
                    <div className="flex items-center justify-between gap-2 w-full min-w-0">
                      {/* LEFT: icon + service name */}
                      <span className="flex items-center gap-1 min-w-0">
                        <ServiceIcon iconKey={svc.icon} size={11} />
                        <span
                          className="font-medium truncate"
                          style={{ minWidth: 0, color: svcOffline ? '#f85149' : undefined }}
                          title={svc.service_name}
                        >
                          {svc.service_name}
                        </span>
                      </span>

                      {/* RIGHT: path + port */}
                      <div className="flex items-center gap-2 shrink-0 min-w-0">
                        {svc.path && (
                          <span
                            className="truncate text-[#8b949e] text-right max-w-[80px]"
                            title={svc.path}
                          >
                            {svc.path}
                          </span>
                        )}

                        <span className="font-mono opacity-80 flex items-center gap-1">
                          <span>{svc.port}</span>
                          <ExternalLink
                            size={9}
                            className={`shrink-0 ${url ? '' : 'opacity-0'}`}
                          />
                        </span>
                      </div>
                    </div>
                  </div>
                )

                if (!url) return <div key={`${svc.port}-${svc.protocol}-${svc.service_name}-${idx}`}>{row}</div>

                return (
                  <a
                    key={`${svc.port}-${svc.protocol}-${svc.service_name}-${idx}`}
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="block hover:opacity-85 transition-opacity"
                    title={url}
                    onClick={(e) => e.stopPropagation()}
                  >
                    {row}
                  </a>
                )
              })}
            </div>
          </>
        )}

        {/* Legacy hardware section — fallback for nodes not yet migrated */}
        {showLegacyHardware && (
          <>
            <div style={{ height: 1, background: `${colors.border}44`, margin: '0 8px' }} />
            <div className="flex flex-col gap-1 px-2.5 py-1.5">
              {(data.cpu_model || data.cpu_count != null) && (
                <div className="flex items-center gap-1 font-mono text-[10px]" style={{ color: theme.colors.nodeSubtextColor }}>
                  <Cpu size={9} className="shrink-0" />
                  {data.cpu_model && (
                    <span className="truncate max-w-20" title={data.cpu_model}>{data.cpu_model}</span>
                  )}
                  {data.cpu_count != null && (
                    <span className="shrink-0">{data.cpu_model ? `· ${data.cpu_count}c` : `${data.cpu_count} cores`}</span>
                  )}
                </div>
              )}
              {(data.ram_gb != null || data.disk_gb != null) && (
                <div className="flex items-center gap-2 font-mono text-[10px]" style={{ color: theme.colors.nodeSubtextColor }}>
                  {data.ram_gb != null && (
                    <span className="flex items-center gap-0.5">
                      <MemoryStick size={9} className="shrink-0" />
                      {formatStorage(data.ram_gb)}
                    </span>
                  )}
                  {data.disk_gb != null && (
                    <span className="flex items-center gap-0.5">
                      <HardDrive size={9} className="shrink-0" />
                      {formatStorage(data.disk_gb)}
                    </span>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {linkedDesign && (
        <>
          <div style={{ height: 1, background: `${colors.border}44`, margin: '0 8px' }} />
          <div className="px-2.5 py-1.5">
            <button
              type="button"
              className="nodrag flex items-center justify-between gap-2 w-full px-1.5 py-1 rounded text-[10px] min-w-0 cursor-pointer hover:opacity-85 transition-opacity"
              style={{ background: theme.colors.nodeIconBackground, color: theme.colors.nodeSubtextColor }}
              title={`Open ${linkedDesign.name}`}
              aria-label={`Open ${linkedDesign.name}`}
              onClick={(e) => {
                // A click on the button is a navigation, not a node selection.
                e.stopPropagation()
                openLinkedDesign(linkedDesign.id)
              }}
            >
              <span className="flex items-center gap-1 min-w-0">
                <Layers size={11} className="shrink-0" />
                <span className="font-medium truncate">{linkedDesign.name}</span>
              </span>
              <ChevronRight size={11} className="shrink-0" />
            </button>
          </div>
        </>
      )}

      <SideHandles
        data={data}
        sides={['bottom']}
        handleBackground={theme.colors.handleBackground}
        handleBorder={theme.colors.handleBorder}
        labelColor={theme.colors.nodeSubtextColor}
        showLabels
      />
    </div>
  )
}
