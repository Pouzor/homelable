import { expect, type Locator, type Page } from '@playwright/test'
import type { Node } from '@xyflow/react'
import type { Design, NodeData, Port, Rack, RackDevice } from '@/types'
import { WALKTHROUGH_VERSION } from '@/utils/walkthrough'
import type { StandaloneCanvas, StandaloneRackCanvas } from '@/utils/standaloneStorage'

const DESIGN_ID = 'e2e-design'

// ─── Seeding ─────────────────────────────────────────────────────────────────
// Types come from the app, so a storage change breaks the typecheck here rather
// than a test at run time.

/** Open the app on one saved design. Without a saved canvas it would show the demo. */
async function open(page: Page, design_type: Design['design_type'], key: string, canvas: unknown) {
  const design: Design = {
    id: DESIGN_ID,
    name: 'E2E',
    design_type,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
  }
  await page.addInitScript(
    ([designs, canvasKey, data, tourVersion]) => {
      // Runs again on reload, where it must not undo what the test saved.
      if (localStorage.getItem('homelable_designs')) return
      // The tour invite floats over the canvas and the dialogs.
      localStorage.setItem('homelable.walkthrough', JSON.stringify({ seenVersion: tourVersion, status: 'skipped' }))
      localStorage.setItem('homelable_designs', designs)
      localStorage.setItem(canvasKey, data)
    },
    [JSON.stringify([design]), `${key}:${DESIGN_ID}`, JSON.stringify(canvas), WALKTHROUGH_VERSION] as const,
  )
  await page.goto('/')
  await expect(page.locator('.react-flow__pane')).toBeVisible()
  await settled(page)
}

/**
 * Wait for the pan/zoom to hold still. Loading a canvas animates a fit-to-view, and
 * coordinates read while it runs are stale by the time the mouse gets there.
 */
export async function settled(page: Page) {
  await page.locator('.react-flow__viewport').evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let last = ''
        let since = performance.now()
        const tick = () => {
          const now = performance.now()
          const transform = (el as HTMLElement).style.transform
          if (transform !== last) {
            last = transform
            since = now
          }
          // Longer than the delay before the fit starts (50 ms).
          if (now - since > 250) resolve()
          else requestAnimationFrame(tick)
        }
        tick()
      }),
  )
}

export async function openCanvas(page: Page, nodes: Node<NodeData>[] = []) {
  const canvas: StandaloneCanvas = { nodes, edges: [] }
  await open(page, 'network', 'homelable_canvas', canvas)
}

export async function openRack(page: Page, content: Partial<StandaloneRackCanvas> = {}) {
  const canvas: StandaloneRackCanvas = { racks: [], devices: [], cables: [], inventory: [], ...content }
  await open(page, 'rack', 'homelable_rack', canvas)
}

export function serverNode(label: string, x: number, y: number): Node<NodeData> {
  return { id: label, type: 'server', position: { x, y }, data: { label, type: 'server', status: 'unknown', services: [] } }
}

export function zoneNode(label: string, x: number, y: number): Node<NodeData> {
  return {
    id: label,
    type: 'groupRect',
    position: { x, y },
    width: 300,
    height: 260,
    zIndex: -9,
    data: { label, type: 'groupRect', status: 'unknown', services: [] },
  }
}

export function rack(name: string): Rack {
  return {
    id: name,
    name,
    uHeight: 12,
    widthStandard: '19',
    numbering: 'bottom-up',
    style: { frame: '#1c2129', rail: '#39424f', interior: '#0d1117', showNumbers: true, enclosed: false },
    position: { x: 0, y: 0 },
  }
}

export function switchMount(label: string, rackId: string, uStart: number): RackDevice {
  const ports: Port[] = [0.6, 0.75, 0.9].map((x, i) => ({
    id: `${label}-p${i + 1}`, label: `${i + 1}`, type: 'rj45', x, y: 0.5,
  }))
  return {
    id: label, rackId, deviceId: null, nodeId: null, label,
    uStart, uHeight: 1, colStart: 0, colSpan: 12,
    faceplateId: 'switch-24', status: 'unknown', ports,
  }
}

// ─── Locators ────────────────────────────────────────────────────────────────

export const nodeByLabel = (page: Page, label: string) =>
  page.locator('.react-flow__node').filter({ has: page.getByText(label, { exact: true }) })

export const handle = (node: Locator, side: 'top' | 'right' | 'bottom' | 'left') =>
  node.locator(`.react-flow__handle[data-handleid="${side}"]`)

/** A mounted device. Its tooltip also says where it sits: "NAS · 1U · U3". */
export const mount = (page: Page, label: string) => page.locator(`.rack-node [title^="${label} · "]`)

export const port = (device: Locator, label: string) =>
  device.locator('g').filter({ has: device.page().locator(`title:text-is("${label} · rj45")`) })

// ─── Actions ─────────────────────────────────────────────────────────────────

export async function boxOf(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error(`Not on screen: ${locator}`)
  return box
}

export async function centerOf(locator: Locator) {
  const { x, y, width, height } = await boxOf(locator)
  return { x: x + width / 2, y: y + height / 2 }
}

type Point = { x: number; y: number }

/** Press, travel, release. The travel is stepped: React Flow ignores a jump. */
export async function drag(page: Page, from: Point, to: Point) {
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(to.x, to.y, { steps: 12 })
  await page.mouse.up()
}

export async function save(page: Page) {
  await page.getByRole('banner').getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText(/^(Canvas|Rack canvas) saved$/)).toBeVisible()
}
