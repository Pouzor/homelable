import { CREDENTIALS } from '../backend'
import { expect, skipTour, test } from './fixtures'

test('a wrong password is refused, the right one opens the app and lasts a reload', async ({ page }) => {
  await skipTour(page)
  await page.goto('/')

  await page.getByLabel('Username').fill(CREDENTIALS.username)
  await page.getByLabel('Password').fill('wrong')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.getByText('Invalid username or password')).toBeVisible()
  await expect(page.locator('.react-flow__pane')).toHaveCount(0)

  await page.getByLabel('Password').fill(CREDENTIALS.password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(page.locator('.react-flow__pane')).toBeVisible()

  await page.reload()
  await expect(page.locator('.react-flow__pane')).toBeVisible()

  await page.getByRole('button', { name: 'Logout' }).click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
})
