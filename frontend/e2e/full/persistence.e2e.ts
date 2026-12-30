import { nodeByLabel, save } from '../helpers'
import { expect, openDesign, test } from './fixtures'

test('a saved node is stored by the backend and comes back after a reload', async ({ app, api, design }) => {
  await openDesign(app, design)

  await app.getByRole('button', { name: 'Add Node' }).click()
  const dialog = app.getByRole('dialog')
  await dialog.getByPlaceholder('My Server').fill('NAS')
  await dialog.getByPlaceholder('192.168.1.x').fill('192.168.1.20')
  await dialog.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(nodeByLabel(app, 'NAS')).toBeVisible()
  await save(app)

  const stored = (await (await api.get(`canvas?design_id=${design.id}`)).json()) as { nodes: object[] }
  expect(stored.nodes).toEqual([expect.objectContaining({ label: 'NAS', ip: '192.168.1.20' })])

  await app.reload()
  await expect(nodeByLabel(app, 'NAS')).toContainText('192.168.1.20')
})

test('an unreachable backend shows an error, never the demo canvas', async ({ app, api, design }) => {
  const seeded = await api.post('canvas/save', {
    data: { design_id: design.id, nodes: [{ id: 'e2e-outage', type: 'server', label: 'Survivor', pos_x: 0, pos_y: 0 }] },
  })
  expect(seeded).toBeOK()

  // Only the canvas request is cut: the rest of the app must stay up around the error.
  const canvasRequest = /\/api\/v1\/canvas\?/
  await app.route(canvasRequest, (route) => route.abort('connectionrefused'))
  await app.goto(`/?design=${design.id}`)
  await expect(app.getByRole('alert')).toContainText('Backend not responding')
  await expect(app.locator('.react-flow__node')).toHaveCount(0)

  await app.unroute(canvasRequest)
  await app.getByRole('alert').getByRole('button', { name: 'Retry' }).click()
  await expect(nodeByLabel(app, 'Survivor')).toBeVisible()
  await expect(app.getByRole('alert')).toHaveCount(0)
})
