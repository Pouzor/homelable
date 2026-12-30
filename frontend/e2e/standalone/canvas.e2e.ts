import { expect, test } from '@playwright/test'
import { boxOf, centerOf, drag, handle, nodeByLabel, openCanvas, save, serverNode, zoneNode } from '../helpers'

test('a node added from the sidebar survives a save and a reload', async ({ page }) => {
  await openCanvas(page)

  await page.getByRole('button', { name: 'Add Node' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByPlaceholder('My Server').fill('NAS')
  await dialog.getByPlaceholder('192.168.1.x').fill('192.168.1.20')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(nodeByLabel(page, 'NAS')).toBeVisible()

  await save(page)
  await page.reload()

  await expect(nodeByLabel(page, 'NAS')).toBeVisible()
  await expect(nodeByLabel(page, 'NAS')).toContainText('192.168.1.20')
})

test('an unsaved node is gone after a reload', async ({ page }) => {
  await openCanvas(page, [serverNode('Kept', 0, 0)])

  await page.getByRole('button', { name: 'Add Node' }).click()
  await page.getByPlaceholder('My Server').fill('Unsaved')
  await page.getByRole('dialog').getByRole('button', { name: 'Add', exact: true }).click()
  await expect(nodeByLabel(page, 'Unsaved')).toBeVisible()

  page.on('dialog', (d) => void d.accept())
  await page.reload()

  await expect(nodeByLabel(page, 'Kept')).toBeVisible()
  await expect(nodeByLabel(page, 'Unsaved')).toHaveCount(0)
})

test('two nodes are linked by dragging between their handles', async ({ page }) => {
  await openCanvas(page, [serverNode('Router', 0, 0), serverNode('Switch', 400, 0)])
  const edges = page.locator('.react-flow__edge')
  await expect(edges).toHaveCount(0)

  await drag(
    page,
    await centerOf(handle(nodeByLabel(page, 'Router'), 'bottom')),
    await centerOf(handle(nodeByLabel(page, 'Switch'), 'top')),
  )
  await page.getByRole('dialog').getByRole('button', { name: 'Connect' }).click()
  await expect(edges).toHaveCount(1)

  await save(page)
  await page.reload()
  await expect(edges).toHaveCount(1)
})

test('a node moves from one zone to another and follows the new one', async ({ page }) => {
  await openCanvas(page, [zoneNode('Zone A', 0, 0), zoneNode('Zone B', 400, 0), serverNode('NAS', 80, 340)])
  const nas = nodeByLabel(page, 'NAS')
  const zoneA = nodeByLabel(page, 'Zone A')
  const zoneB = nodeByLabel(page, 'Zone B')
  const confirm = page.getByRole('dialog').getByRole('button', { name: 'Add to zone' })

  await drag(page, await centerOf(nas), await centerOf(zoneA))
  await confirm.click()
  await expect(confirm).toBeHidden()

  // Leaving a zone only frees the node; it takes a second drop to join the next.
  await drag(page, await centerOf(nas), await centerOf(zoneB))
  const dropped = await centerOf(nas)
  await drag(page, dropped, { x: dropped.x + 24, y: dropped.y + 24 })
  await expect(page.getByRole('dialog')).toContainText('Zone B')
  const before = await boxOf(nas)
  await confirm.click()
  await expect(confirm).toBeHidden()

  // Its coordinates are now relative to the zone, but it must not jump on screen.
  const joined = await boxOf(nas)
  expect(joined.x).toBeCloseTo(before.x, 0)
  expect(joined.y).toBeCloseTo(before.y, 0)

  const zone = await boxOf(zoneB)
  const grip = { x: zone.x + 20, y: zone.y + zone.height - 20 }
  await drag(page, grip, { x: grip.x + 80, y: grip.y + 40 })

  // Rigid move: the gap between the node and the zone is what must hold.
  const movedZone = await boxOf(zoneB)
  const movedNas = await boxOf(nas)
  expect(movedZone.x).toBeGreaterThan(zone.x + 40)
  expect(movedNas.x - movedZone.x).toBeCloseTo(joined.x - zone.x, 0)
  expect(movedNas.y - movedZone.y).toBeCloseTo(joined.y - zone.y, 0)
})
