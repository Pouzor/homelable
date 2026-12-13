import { useMemo } from 'react'
import { useThemeStore } from '@/stores/themeStore'
import { THEMES } from '@/utils/themes'
import { EDGE_TYPE_BASE_WIDTH, EDGE_TYPE_DEFAULT_LINE, clampWidthMult, dashArrayFor } from '@/utils/edgeLineStyle'
import type { EdgeType, NodeType } from '@/types'

/** Colours a legend swatch takes from the active theme (and the custom style, when it is the theme). */
export function useSwatchColors() {
  const activeTheme = useThemeStore((s) => s.activeTheme)
  const customStyle = useThemeStore((s) => s.customStyle)
  const theme = THEMES[activeTheme] ?? THEMES.default
  const isCustom = activeTheme === 'custom'
  return useMemo(() => ({
    theme,
    node(type: string) {
      const accent = theme.colors.nodeAccents[type as NodeType] ?? theme.colors.nodeAccents.generic
      const custom = isCustom ? customStyle.nodes[type as NodeType] : undefined
      return { border: custom?.borderColor ?? accent.border, icon: custom?.iconColor ?? accent.icon }
    },
    edge(type: string) {
      const t = type as EdgeType
      const custom = isCustom ? customStyle.edges[t] : undefined
      const width = (EDGE_TYPE_BASE_WIDTH[t] ?? 2) * clampWidthMult(custom?.widthMult)
      const line = custom?.lineStyle ?? EDGE_TYPE_DEFAULT_LINE[t] ?? 'solid'
      return {
        color: custom?.color ?? theme.colors.edgeColors[t] ?? theme.colors.edgeColors.ethernet,
        width,
        dash: dashArrayFor(line, width),
      }
    },
  }), [theme, isCustom, customStyle])
}
