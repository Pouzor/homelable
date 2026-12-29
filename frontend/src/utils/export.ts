import { toPng, toSvg } from 'html-to-image'

export type ExportQuality = 'standard' | 'high' | 'ultra'
export type ExportFormat = 'png' | 'svg'
export type ExportBackground = 'dark' | 'white'

export interface ExportOptions {
  /** Keep the dot grid in the image. */
  showGrid?: boolean
}

export const EXPORT_QUALITY_OPTIONS: { value: ExportQuality; label: string; pixelRatio: number; hint: string }[] = [
  { value: 'standard', label: 'Standard', pixelRatio: 1, hint: '1× — small file' },
  { value: 'high',     label: 'High',     pixelRatio: 2, hint: '2× — recommended' },
  { value: 'ultra',    label: 'Ultra',    pixelRatio: 4, hint: '4× — print quality, large file' },
]

export const EXPORT_BACKGROUND_OPTIONS: { value: ExportBackground; label: string; color: string; hint: string }[] = [
  { value: 'dark',  label: 'Dark',  color: '#0d1117', hint: 'screen / docs' },
  { value: 'white', label: 'White', color: '#ffffff', hint: 'printing' },
]

function backgroundColor(background: ExportBackground): string {
  return (EXPORT_BACKGROUND_OPTIONS.find((o) => o.value === background) ?? EXPORT_BACKGROUND_OPTIONS[0]).color
}

// The `.react-flow` element and the `.react-flow__background` grid layer above
// it both paint their own opaque background (colorMode dark), and
// html-to-image's `backgroundColor` option only shows through transparent areas.
// Force the chosen colour directly on the live elements for the duration of the
// capture, then restore whatever was there before.
async function withBackground<T>(
  element: HTMLElement,
  color: string,
  capture: () => Promise<T>,
): Promise<T> {
  const painted = [element, ...element.querySelectorAll<HTMLElement>('.react-flow__background')]
  const previous = painted.map((el) => el.style.backgroundColor)
  painted.forEach((el) => { el.style.backgroundColor = color })
  try {
    return await capture()
  } finally {
    painted.forEach((el, i) => { el.style.backgroundColor = previous[i] })
  }
}

// Leaves the on-screen controls (zoom buttons, radial toolbar) out of the image,
// and the grid when it is not wanted. The React Flow attribution is a panel too,
// but stays. html-to-image also passes text nodes, which have no classList.
function exportFilter(showGrid: boolean): (node: HTMLElement) => boolean {
  return (node) => {
    const classes = node.classList
    if (!classes) return true
    if (classes.contains('react-flow__panel')) return classes.contains('react-flow__attribution')
    return showGrid || !classes.contains('react-flow__background')
  }
}

export async function exportToPng(
  element: HTMLElement,
  quality: ExportQuality = 'high',
  background: ExportBackground = 'dark',
  { showGrid = true }: ExportOptions = {},
): Promise<void> {
  const option = EXPORT_QUALITY_OPTIONS.find((o) => o.value === quality) ?? EXPORT_QUALITY_OPTIONS[1]
  const color = backgroundColor(background)
  const dataUrl = await withBackground(element, color, () =>
    toPng(element, {
      backgroundColor: color,
      filter: exportFilter(showGrid),
      pixelRatio: option.pixelRatio,
    }),
  )

  triggerDownload(dataUrl, 'homelable-canvas.png')
}

export async function exportToSvg(
  element: HTMLElement,
  background: ExportBackground = 'dark',
  { showGrid = true }: ExportOptions = {},
): Promise<void> {
  const color = backgroundColor(background)
  const dataUrl = await withBackground(element, color, () =>
    toSvg(element, {
      backgroundColor: color,
      filter: exportFilter(showGrid),
    }),
  )

  triggerDownload(dataUrl, 'homelable-canvas.svg')
}

function triggerDownload(dataUrl: string, filename: string): void {
  const link = document.createElement('a')
  link.download = filename
  link.href = dataUrl
  // Firefox only triggers a programmatic click when the anchor is in the DOM.
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}
