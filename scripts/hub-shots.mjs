// Runs the demo lifecycle, then opens every page at a desktop and a phone width
// and fails on what has broken a page here before: a console error, sideways
// scroll, text under 14px, a missing demo banner. Then it uses the controls the
// way a person does: approve, open a terminal, disconnect and connect a source.
// Pictures go to scripts/shots.
//
//   node scripts/hub-shots.mjs [tag]
import { chromium } from 'playwright'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runLifecycle } from './demo-lifecycle.mjs'

const tag = process.argv[2] || 'hub'
const out = fileURLToPath(new URL('./shots/', import.meta.url))
mkdirSync(out, { recursive: true })

const demo = await runLifecycle()
const browser = await chromium.launch()
const report = {}
let bad = 0
try {
  const pages = { board: '/', inbox: '/inbox', projects: '/projects', health: '/health', floor: '/floor' }
  await Promise.all([1280, 400].flatMap((w) => Object.entries(pages).map(async ([name, path]) => {
    const page = await browser.newPage({ viewport: { width: w, height: 900 } })
    const errors = []
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()) })
    page.on('pageerror', (e) => errors.push(String(e)))
    await page.goto(demo.url + path, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector(['board', 'floor'].includes(name) ? '.cap-token' : '#hub section', { timeout: 20000 })
    await page.waitForFunction(() => !/^Reading/.test(document.querySelector('.verdict h1')?.textContent ?? ''), { timeout: 20000 })
    await page.waitForTimeout(1000)
    const m = await page.evaluate(() => ({
      banner: Boolean(document.getElementById('demo-banner')),
      line: document.querySelector('h1')?.textContent ?? null,
      rows: document.querySelectorAll('.hub-row').length,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      small: [...document.querySelectorAll('body *')].filter((e) => e.textContent.trim() && !e.children.length && e.getClientRects().length && parseFloat(getComputedStyle(e).fontSize) < 14).map((e) => e.textContent.trim().slice(0, 30)).slice(0, 5),
    }))
    await page.screenshot({ path: `${out}${tag}-${name}-${w}.png`, fullPage: true })
    report[`${name}-${w}`] = { ...m, errors }
    if (errors.length || m.overflow > 1 || m.small.length || !m.banner) bad++
    await page.close()
  })))

  const step = async (name, fn) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    try { await fn(page); report[name] = 'ok' } catch (err) { bad++; report[name] = String(err.message).split('\n')[0] } finally { await page.close() }
  }
  const see = (page, sel, text) => page.locator(sel, { hasText: text }).first().waitFor({ timeout: 15000 })
  await step('open a terminal from the inbox', async (page) => {
    await page.goto(`${demo.url}/inbox`)
    await page.locator(`[data-id="leg:session:${demo.terminals[0]}"] a`, { hasText: 'Open terminal' }).click()
    await see(page, '#session-drawer', 'Split the invoice module')
    if (new URL(page.url()).hash) throw new Error('the link is still in the address after it was used')
  })
  await step('disconnect and connect a source', async (page) => {
    await page.goto(`${demo.url}/health`)
    await page.getByRole('button', { name: 'Disconnect declick tools' }).click()
    const field = page.getByLabel(/declick folder/)
    await field.fill('not a path')
    await page.keyboard.press('Enter')
    await see(page, '[role=alert]', 'Give the full path')
    await field.fill(join(demo.home, 'demo', 'declick'))
    await page.keyboard.press('Enter')
    await page.getByRole('button', { name: 'Disconnect declick tools' }).waitFor({ timeout: 15000 })
  })
  await step('approve from the inbox', async (page) => {
    await page.goto(`${demo.url}/inbox`)
    const row = page.locator(`[data-id="leg:card:${demo.ids.waiting}"]`)
    await row.getByRole('button', { name: /^Approve/ }).click()
    await see(page, '#toast', 'Approved: Add a wishlist')
    await row.locator('.hub-status', { hasText: 'checked by Leg' }).waitFor({ timeout: 40000 })
  })
  await step('say what happened outside', async (page) => {
    await page.goto(`${demo.url}/inbox`)
    const row = page.locator(`[data-id="leg:card:${demo.ids.outside}"]`)
    await row.getByRole('button', { name: /^It happened/ }).click()
    await row.locator('[role=alert]', { hasText: 'Say what shows it' }).waitFor({ timeout: 15000 })
    const field = row.getByRole('textbox')
    await field.fill('v1.4.0 is on the releases page')
    await row.getByRole('button', { name: /^It happened/ }).click()
    await see(page, '#toast', 'Leg carries on')
    await row.locator('.hub-status', { hasText: 'completed' }).waitFor({ timeout: 40000 })
    const told = readFileSync(join(demo.home, 'cards', demo.ids.outside, 'runs', '2', 'prompt.txt'), 'utf8')
    if (!/it happened\. Do not do it again\. Seen there: v1\.4\.0 is on the releases page/.test(told)) throw new Error('the next agent was not told')
  })
} finally {
  await browser.close()
  await demo.stop()
  rmSync(demo.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
console.log(JSON.stringify(report, null, 1))
console.log(`${Object.keys(report).length} of 14 checks ran (10 pages, 4 uses), ${bad} with a problem`)
process.exitCode = bad || Object.keys(report).length !== 14 ? 1 : 0
