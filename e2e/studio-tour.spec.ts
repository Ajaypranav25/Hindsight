/** The guided tour: three steps on the bug hunt, at every layout width. */
import type { Page } from '@playwright/test'
import { chart, expect, outputLines, penStep, replaceProgram, test, waitForRun } from './fixtures'

const card = (page: Page) => page.getByRole('region', { name: /^Tour \d of 3/ })
const next = (page: Page) => card(page).getByRole('button', { name: 'Next' })

/** Goes through the tour as its card says, by keyboard and pointer. */
async function takeTour(page: Page) {
  // Rewind.
  await page.getByRole('button', { name: 'Take the tour' }).click()
  await expect(card(page)).toBeFocused()
  await expect(card(page)).toContainText('Rewind')
  await waitForRun(page, /Runtime error/)
  const end = await penStep(page)
  await page.getByRole('button', { name: 'Step back over' }).click()
  await expect(card(page)).toContainText('all back at that step')
  expect(await penStep(page)).toBeLessThan(end)

  // Where did this come from?
  await next(page).click()
  await expect(card(page)).toContainText('Where did this come from?')
  const origin = page.getByRole('button', { name: 'Jump to where total was set' })
  await expect(origin).toBeInViewport()
  // Shown without pointing at the row, which is what brings a row's buttons up otherwise.
  await expect(origin.locator('..')).toHaveCSS('opacity', '1')
  const before = await penStep(page)
  await origin.click()
  await expect(card(page)).toContainText('adding the last score, 84')
  expect(await penStep(page)).toBeLessThan(before)

  // What if?
  await next(page).click()
  await expect(card(page)).toContainText('What if?')
  const whatIf = page.getByRole('button', { name: /^What if total were different/ })
  await expect(whatIf).toBeInViewport()
  await expect(whatIf.locator('..')).toHaveCSS('opacity', '1')
  await whatIf.click()
  await page.getByRole('textbox', { name: /^What if total were/ }).fill('88')
  await page.keyboard.press('Enter')
  await expect(card(page)).toContainText('the average passes')
  await waitForRun(page, /Finished/)
}

test('the tour teaches rewind, origins and what-if, then stays away', async ({ studio: page }) => {
  // Act
  await takeTour(page)
  await expect(outputLines(page).last()).toContainText('average score: 83.1666')
  await card(page).getByRole('button', { name: 'Finish' }).click()

  // Assert: neither the tour nor the hint is offered again, except in Help.
  await expect(card(page)).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Take the tour' })).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('hindsight:hint-dismissed'))).toBe('true')
  await page.getByRole('button', { name: 'Help and shortcuts' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Take the tour' }).click()
  await expect(card(page)).toContainText('Tour 1 of 3')
  await expect(card(page)).toBeFocused()

  // Escape closes it, as its button does.
  await page.keyboard.press('Escape')
  await expect(card(page)).toHaveCount(0)
})

test('the tour keeps the program it replaces and ends with its own', async ({ studio: page }) => {
  // Arrange
  await replaceProgram(page, 'print("mine")\n')
  await waitForRun(page)

  // Act
  await page.getByRole('button', { name: 'Take the tour' }).click()
  await expect(card(page)).toBeVisible()
  await page.getByRole('button', { name: /Examples/ }).click()
  await page.getByRole('menuitem', { name: /^Your previous program/ }).click()

  // Assert
  await expect(card(page)).toHaveCount(0)
  await expect(outputLines(page).first()).toContainText('mine')
})

for (const [name, viewport] of [
  ['tablet', { width: 900, height: 1000 }],
  ['phone', { width: 390, height: 800 }],
] as const) {
  test.describe(`${name} layout`, () => {
    test.use({ viewport })

    test('the tour works with the panels in tabs', async ({ studio: page }) => {
      await page.getByRole('tab', { name: 'Heap' }).click()
      await takeTour(page)
      const wide = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
      )
      expect(wide).toBe(false)
      await expect(chart(page)).toBeVisible()
    })
  })
}
