// AI Connect's own chat component, from npm, on a page whose plan gateway is plan-ledger.
// A visitor with no wallet signs in, has no plan, picks one, gets the answer, then stops a second answer.
import { expect, test } from '@playwright/test'

test('sign in, subscribe, ask, stop: the SDK and the books agree', async ({ page }) => {
  const gateway: string[] = []
  page.on('response', (r) => {
    const url = new URL(r.url())
    if (url.port === '8787' && !url.pathname.startsWith('/dev/')) gateway.push(`${r.status()} ${r.request().method()} ${url.pathname}`)
  })
  await page.goto('/')
  await expect(page.getByTestId('spent')).toHaveText('$0.000000')

  // Sign in on the gateway's page, in the popup the SDK opens.
  const opened = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Sign in with TensorPass' }).click()
  const popup = await opened
  await expect(popup.getByText('http://localhost:5173 wants to use your plan')).toBeVisible()
  await popup.getByLabel('Email').fill('reader@example.com')
  await popup.getByRole('button', { name: 'Authorize' }).click()
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible()
  await page.screenshot({ path: 'shots/1-signed-in.png' })

  // No plan yet: the gateway refuses, and the SDK shows the plans the gateway lists.
  await page.getByRole('textbox').first().fill('Say hello in one short line.')
  await page.keyboard.press('Enter')
  await expect(page.getByText('$20.00 a month')).toBeVisible()
  expect(gateway).toContain('402 POST /v1/chat/completions')
  await page.screenshot({ path: 'shots/2-no-plan.png' })

  // The billing page opens in a new tab. The SDK then answers the question it kept.
  const billing = page.waitForEvent('popup')
  await page.getByRole('button', { name: 'Choose Light' }).click()
  await expect((await billing).getByText('You are subscribed')).toBeVisible()
  await page.bringToFront()
  // The SDK reads the plan again when its tab gets the focus back. A headless browser does not send that
  // event when a tab comes to the front, so the test sends it.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(page.getByTestId('request')).toHaveCount(1, { timeout: 60_000 })
  await expect(page.locator('[data-outcome="completed"]')).toHaveCount(1, { timeout: 60_000 })
  const afterFirst = await page.getByTestId('spent').innerText()
  expect(afterFirst).not.toBe('$0.000000')
  expect(await page.getByTestId('cost').innerText()).toBe(afterFirst)
  await page.screenshot({ path: 'shots/3-answered.png' })

  // Stop the next answer part way.
  await page.getByRole('textbox').first().fill('Explain how a bicycle stays upright, in detail.')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('request')).toHaveCount(2)
  // Wait until some of the answer is on the page, however fast the model is.
  const chat = page.locator('section').first()
  const before = (await chat.innerText()).length
  await expect.poll(async () => (await chat.innerText()).length, { timeout: 60_000 }).toBeGreaterThan(before + 150)
  await page.getByRole('button', { name: /stop/i }).click()
  await expect(page.locator('[data-outcome="stopped"]')).toHaveCount(1)
  await expect(page.getByTestId('spent')).not.toHaveText(afterFirst)
  await page.screenshot({ path: 'shots/4-stopped.png' })

  // Sign out revokes the sign-in at the gateway.
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in with TensorPass' })).toBeVisible()
  await expect.poll(() => gateway).toContain('200 POST /oauth/revoke')
  console.log(gateway.join('\n'))
})
