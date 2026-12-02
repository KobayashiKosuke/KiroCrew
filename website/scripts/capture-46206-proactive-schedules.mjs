/** Real-browser evidence on the REAL Members page: a Bot's Schedules tab has one
 * Proactive section holding the Heartbeat and the three goal check-ins, each
 * switch saves through `PUT /api/members/{slug}/goals/schedules` and survives a
 * reload, a check-in needs a goal, and the Goals tab has no Check-ins card
 * (#46206).
 *
 * Mounts through capture/members-page.html with ?route=/members?member=Radar;
 * the API is route-intercepted and STATEFUL: a schedules PUT changes the record
 * every later read returns, as the gateway's goal record does. Serves the dev
 * build itself (vite in-process, loopback, ephemeral port).
 *
 * Frames per theme (dark, light), full viewport:
 *   proactive-schedules-<theme>.png   the Schedules tab
 *   proactive-saved-<theme>.png       after Weekly report is switched on and the page reloaded
 *   proactive-no-goal-<theme>.png     the Schedules tab of a Bot with no goal
 *   proactive-goals-<theme>.png       the Goals tab
 *
 * `--before` takes the same tabs on a build without this change (no switch
 * checks), for the before set.
 *
 * Usage (in website/):
 *   node scripts/capture-46206-proactive-schedules.mjs <out-dir> [--before]
 */
import { chromium } from 'playwright'
import { createServer } from 'vite'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { routeRadarDm, openRadarDm, makeCheck } from './lib/radar-dm-fixture.mjs'

const OUT = resolve(process.argv[2] || '../temp-screenshots/proactive-schedules')
const BEFORE = process.argv.includes('--before')
mkdirSync(OUT, { recursive: true })
const server = await createServer({
  configFile: './vite.config.ts',
  server: { host: '127.0.0.1', port: 0, strictPort: false },
  logLevel: 'warn',
})
await server.listen()
const BASE = server.resolvedUrls?.local?.[0]?.replace(/\/$/, '') || `http://127.0.0.1:${server.config.server.port}`
const { LD_LIBRARY_PATH: _mise, ...browserEnv } = process.env
const browser = await chromium.launch({ env: browserEnv })
const state = { failures: 0 }
const check = makeCheck(state)

const NOW = Math.floor(Date.now() / 1000)
const record = (withGoal) => ({
  slug: 'radar', member: 'Radar',
  goals: withGoal ? [{ id: 'g00000001', number: 1, text: 'Keep CI green and the issue queue triaged', created_at: NOW, updated_at: NOW, updated_by: 'user' }] : [],
  key_results: withGoal ? [{ id: 'k00000001', text: 'Nightly runs green', target: '7 of 7', current: '6 of 7', updated_at: NOW - 3600, readings: [], goal_ids: ['g00000001'] }] : [],
  schedules: { time: '09:00', timezone: '', daily: withGoal, weekly: false, weekday: 1, monthly: false, month_day: 1, heartbeat: withGoal, interval: 60, active_from: 0, active_to: 24 },
  reports: [], removed_key_result: null, removed_goal: null,
  limits: { goal_text_max_chars: 2000, key_result_text_max_chars: 200, key_result_value_max_chars: 40, key_result_reading_max_chars: 120 },
  spend: { status: 'reported', credits: 42.37, partial: false },
})
const USAGE = (days) => ({ slug: 'radar', member: 'Radar', days, usage: { status: 'reported', partial: false, credits: 58.9, cost: null, model_calls: 214, input_tokens: 1_204_000, output_tokens: 88_400 } })
const json = (body) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })

async function openCard(page, theme, tab) {
  await openRadarDm(page, BASE, theme)
  await page.getByTestId('member-identity-pill').click()
  const card = page.getByTestId('crew-profile-panel')
  await card.waitFor()
  await card.getByRole('tab', { name: tab }).click()
  return card
}

for (const theme of ['dark', 'light']) {
  for (const withGoal of [true, false]) {
    if (!withGoal && BEFORE) continue
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 })
    const page = await ctx.newPage()
    // A cold dev server optimises its dependencies on the first load.
    page.setDefaultTimeout(180_000)
    const errors = []; page.on('pageerror', e => errors.push(String(e)))
    const goals = record(withGoal)
    const puts = []
    await routeRadarDm(page)
    // Registered after the fixture's catch-all, so these answer first.
    await page.route(u => /^\/api\/members\/[^/]+\/(goals|goals\/schedules|usage)$/.test(new URL(u).pathname), async route => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.pathname.endsWith('/usage')) return route.fulfill(json(USAGE(Number(url.searchParams.get('days') || 7))))
      if (url.pathname.endsWith('/goals/schedules') && req.method() === 'PUT') {
        // The body names the member beside the fields it changes.
        const { member: _member, ...changes } = req.postDataJSON() || {}
        puts.push(changes)
        Object.assign(goals.schedules, changes)
        const { spend: _spend, ...answer } = goals
        return route.fulfill(json(answer))
      }
      return route.fulfill(json(goals))
    })
    const card = await openCard(page, theme, 'Schedules')
    if (!BEFORE) await page.getByTestId('crew-checkins').waitFor()
    else await page.getByTestId('crew-heartbeat-row').waitFor()
    await page.waitForTimeout(400) // flake-ok: capture script, lets the tab switch settle before the frame
    const name = withGoal ? 'schedules' : 'no-goal'
    if (!BEFORE) {
      const pane = page.getByTestId('crew-profile-pane-schedule')
      check(`[${theme}] the section header reads Proactive`, (await pane.getByTestId('crew-schedule-heading-self').textContent()) === 'Proactive')
      const labels = await pane.getByRole('switch').evaluateAll(els => els.map(el => el.getAttribute('aria-label')))
      check(`[${theme}] Heartbeat then the three check-ins: ${labels.join(', ')}`, labels.slice(0, 4).join('|') === 'Heartbeat|Daily Goal Reminder|Weekly report|Monthly review')
      if (!withGoal) {
        const disabled = await pane.getByRole('switch').evaluateAll(els => els.slice(0, 4).every(el => el.getAttribute('aria-disabled') === 'true'))
        check(`[${theme}] with no goal every switch is disabled`, disabled)
        check(`[${theme}] with no goal the section says why`, (await pane.textContent()).includes('Set a goal to turn these on.'))
        await pane.getByRole('switch', { name: 'Weekly report' }).click({ force: true })
        check(`[${theme}] a disabled switch writes nothing`, puts.length === 0)
      }
    }
    await page.screenshot({ path: resolve(OUT, `proactive-${name}-${theme}.png`) })

    if (withGoal && !BEFORE) {
      // Each switch saves; the saved record is what a reload shows.
      // One flip at a time: the section serializes its writes, so each waits
      // for the row to show the saved state before the next.
      for (const [testId, label, after] of [
        ['crew-checkin-weekly', 'Weekly report', 'true'],
        ['crew-checkin-monthly', 'Monthly review', 'true'],
        ['crew-checkin-daily', 'Daily Goal Reminder', 'false'],
        ['crew-heartbeat-row', 'Heartbeat', 'false'],
      ]) {
        await page.getByTestId(testId).getByRole('switch', { name: label }).click()
        await page.locator(`[data-testid="${testId}"][data-on="${after}"]`).waitFor()
        await page.getByTestId(testId).getByRole('switch', { name: label }).and(page.locator(':not([aria-disabled="true"])')).waitFor()
      }
      check(`[${theme}] each switch wrote its field: ${JSON.stringify(puts)}`, JSON.stringify(puts) === JSON.stringify([{ weekly: true }, { monthly: true }, { daily: false }, { heartbeat: false }]))
      await page.reload()
      await openCard(page, theme, 'Schedules')
      await page.getByTestId('crew-checkins').waitFor()
      await page.waitForTimeout(400) // flake-ok: capture script, lets the tab switch settle before the frame
      const on = async id => page.getByTestId(id).getAttribute('data-on')
      check(`[${theme}] after a reload Weekly and Monthly are on, Daily off`, (await on('crew-checkin-weekly')) === 'true' && (await on('crew-checkin-monthly')) === 'true' && (await on('crew-checkin-daily')) === 'false')
      check(`[${theme}] after a reload the Heartbeat is off`, (await on('crew-heartbeat-row')) === 'false')
      await page.screenshot({ path: resolve(OUT, `proactive-saved-${theme}.png`) })
    }

    if (withGoal) {
      await card.getByRole('tab', { name: 'Goals' }).click()
      await page.getByTestId('crew-goals-key-results').waitFor()
      await page.waitForTimeout(400) // flake-ok: capture script, lets the tab switch settle before the frame
      if (!BEFORE) check(`[${theme}] the Goals tab has no Check-ins card`, (await page.getByTestId('crew-goals-checkins').count()) === 0)
      await page.screenshot({ path: resolve(OUT, `proactive-goals-${theme}.png`) })
    }
    check(`[${theme}] no page errors`, errors.length === 0)
    if (errors.length) console.log(errors.join('\n'))
    await ctx.close()
  }
}
await browser.close()
await server.close()
if (state.failures) { console.error(`${state.failures} check(s) failed`); process.exit(1) }
console.log(`wrote ${OUT}`)
