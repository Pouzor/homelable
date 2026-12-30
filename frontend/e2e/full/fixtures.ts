import { expect, test as base, type APIRequestContext, type Page } from '@playwright/test'
import type { Design } from '@/types'
import { WALKTHROUGH_VERSION } from '@/utils/walkthrough'
import { BACKEND_PORT, CREDENTIALS } from '../backend'
import { settled } from '../helpers'

interface Fixtures {
  /** The backend's API, signed in. For seeding, and for checking what was stored. */
  api: APIRequestContext
  /** A canvas of its own for the test, saved empty so it does not show the demo. */
  design: Design
  /** The page, signed in. Tests of the login screen use plain `page` alone. */
  app: Page
}

/** The tour invite floats over the canvas and the dialogs. */
export async function skipTour(page: Page) {
  await page.addInitScript((seenVersion) => {
    localStorage.setItem('homelable.walkthrough', JSON.stringify({ seenVersion, status: 'skipped' }))
  }, WALKTHROUGH_VERSION)
}

export const test = base.extend<Fixtures, { token: string }>({
  token: [
    async ({ playwright }, provide) => {
      const request = await playwright.request.newContext()
      const res = await request.post(`http://127.0.0.1:${BACKEND_PORT}/api/v1/auth/login`, { data: CREDENTIALS })
      expect(res).toBeOK()
      await provide(((await res.json()) as { access_token: string }).access_token)
      await request.dispose()
    },
    { scope: 'worker' },
  ],

  api: async ({ playwright, token }, provide) => {
    const request = await playwright.request.newContext({
      baseURL: `http://127.0.0.1:${BACKEND_PORT}/api/v1/`,
      extraHTTPHeaders: { Authorization: `Bearer ${token}` },
    })
    await provide(request)
    await request.dispose()
  },

  design: async ({ api }, provide, testInfo) => {
    const created = await api.post('designs', { data: { name: testInfo.title.slice(0, 40) } })
    expect(created).toBeOK()
    const design = (await created.json()) as Design
    expect(await api.post('canvas/save', { data: { design_id: design.id } })).toBeOK()
    await provide(design)
    await api.delete(`designs/${design.id}`)
  },

  app: async ({ page, token }, provide) => {
    await skipTour(page)
    // The app keeps its token in sessionStorage, which `storageState` does not carry.
    await page.addInitScript((value) => {
      sessionStorage.setItem('homelable-auth', JSON.stringify({ state: { token: value }, version: 0 }))
    }, token)
    await provide(page)
  },
})

export { expect }

export async function openDesign(page: Page, design: Design) {
  await page.goto(`/?design=${design.id}`)
  await expect(page.locator('.react-flow__pane')).toBeVisible()
  await settled(page)
}
