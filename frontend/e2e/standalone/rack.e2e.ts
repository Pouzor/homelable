import { expect, test } from '@playwright/test'
import { boxOf, centerOf, drag, mount, openRack, port, rack, save, switchMount } from '../helpers'

test('a device is mounted in a rack, then dragged to another slot', async ({ page }) => {
  await openRack(page, { racks: [rack('Bay 1')] })

  await page.getByRole('button', { name: 'Add Device' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'New device' }).click()
  await dialog.getByLabel('Label', { exact: true }).fill('NAS')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(dialog).toBeHidden()

  const nas = mount(page, 'NAS')
  await expect(nas).toBeVisible()
  const start = await nas.getAttribute('title')

  // Four slots away, towards the middle of the rack.
  const from = await centerOf(nas)
  const middle = await centerOf(page.locator('.rack-node'))
  const slots = 4 * (await boxOf(nas)).height
  await drag(page, from, { x: from.x, y: from.y + (from.y > middle.y ? -slots : slots) })
  await expect(nas).not.toHaveAttribute('title', start!)
  const moved = await nas.getAttribute('title')

  await save(page)
  await page.reload()
  await expect(nas).toHaveAttribute('title', moved!)
})

test('two ports are patched by dragging a cable between them', async ({ page }) => {
  await openRack(page, {
    racks: [rack('Bay 1')],
    devices: [switchMount('Core', 'Bay 1', 8), switchMount('Access', 'Bay 1', 3)],
  })
  await page.getByRole('button', { name: 'Patch', exact: true }).click()
  const cables = page.getByTestId(/^cable-hit-/)
  await expect(cables).toHaveCount(0)

  await drag(
    page,
    await centerOf(port(mount(page, 'Core'), '1')),
    await centerOf(port(mount(page, 'Access'), '2')),
  )
  await expect(cables).toHaveCount(1)

  await save(page)
  await page.reload()
  await page.getByRole('button', { name: 'Patch', exact: true }).click()
  await expect(cables).toHaveCount(1)
})
