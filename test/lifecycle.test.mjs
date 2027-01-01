// The demo is also the end-to-end test: request, limit, hand-off, approval,
// check, done, over the real board, scheduler and worktrees with fake agents.
// What it prints has to be what the record says, and nothing of this machine's
// real work may show under its "Demo data" banner.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { runLifecycle } from '../scripts/demo-lifecycle.mjs'

let demo
const lines = []
before(async () => { demo = await runLifecycle({ log: (s) => lines.push(s) }) }, { timeout: 120000 })
after(async () => { await demo?.stop(); if (demo) rmSync(demo.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) })

const card = (id) => JSON.parse(readFileSync(join(demo.home, 'cards', id, 'card.json'), 'utf8'))

test('the first agent hits its limit, the second finishes from its bundle in the same worktree, and Leg checks it', () => {
  const c = card(demo.ids.verified)
  assert.equal(c.status, 'done')
  const runs = [1, 2].map((n) => JSON.parse(readFileSync(join(demo.home, 'cards', c.card_id, 'runs', String(n), 'run.json'), 'utf8')))
  assert.deepEqual(runs.map((r) => r.adapter), ['fake-claude', 'fake-codex'])
  assert.equal(demo.rows.verified.status, 'verified')
  const check = demo.rows.verified.evidence.find((e) => e.label === 'Check')
  assert.equal(check.checked_by, 'Leg')
  assert.match(check.value, /passed/)
})

test('the approval named what it would start, and a click for another version of the card was refused', () => {
  assert.equal(demo.asked.status, 'requested')
  assert.match(demo.asked.action.what, /fake-codex take over at build/)
  assert.equal(demo.refused.status, 409)
  assert.match(demo.refused.body.error, /Nothing was approved/)
})

test('red tests are a failure and a card nobody checked is not a checked one, whatever the agent said', () => {
  assert.equal(card(demo.ids.failed).status, 'failed')
  assert.equal(demo.rows.failed.status, 'failed')
  assert.equal(demo.rows.failed.needs_you, true)
  assert.equal(demo.rows.unchecked.status, 'completed')
  assert.match(demo.rows.unchecked.detail, /ran no check/)
})

test('a release cut off by the limit is not handed on; the inbox asks what is there', () => {
  const c = card(demo.ids.outside)
  assert.equal(c.status, 'paused')
  assert.equal(existsSync(join(demo.home, 'cards', c.card_id, 'runs', '2')), false, 'no second agent was started')
  assert.equal(demo.rows.outside.needs_you, true)
  assert.match(demo.rows.outside.detail, /gh release create v1\.4\.0.*no recorded result/)
  assert.match(demo.rows.outside.action.what, /say what is there/)
})

test('the inbox holds each thing once, across Leg, DashClaw and the handoffs', async () => {
  const d = await demo.inbox()
  const rows = [...d.needs, ...d.active, ...d.recent]
  assert.equal(new Set(rows.map((e) => e.id)).size, rows.length)
  assert.deepEqual(d.sources.filter((s) => s.state !== 'ok').map((s) => `${s.id} ${s.error ?? s.note}`), [])
  const joined = rows.find((e) => e.id === 'agent-comms:hnd-scout-retry-webhooks')
  assert.deepEqual(joined.seen_in, ['agent-comms', 'dashclaw'])
  assert.equal(rows.some((e) => e.id === 'dashclaw:act_demo_1'), false, 'its DashClaw half is not listed again')
  assert.equal(rows.find((e) => e.id === 'agent-comms:hnd-scout-fix-rounding').status, 'claimed')
  assert.equal(rows.find((e) => e.id === 'agent-comms:hnd-scout-tidy-logs').status, 'completed')
  assert.ok(rows.every((e) => !('binding' in e)), 'the join key stays on the server')
})

test('the projects view shows both repositories and the file two terminals both changed', async () => {
  const d = (await demo.api('/api/projects')).body
  assert.deepEqual(d.projects.map((p) => p.name).sort(), ['billing-api', 'storefront'])
  const billing = d.projects.find((p) => p.name === 'billing-api')
  assert.deepEqual(billing.conflicts.map((c) => [c.kind, c.files]), [['files', ['src/invoice.js']]])
  assert.deepEqual(d.projects.find((p) => p.name === 'storefront').cards, { verified: 1, unverified: 1, running: 0, claimable: 0, approval: 1, paused: 0, failed: 1, uncertain: 1, cancelled: 0 })
})

test('a demo board says it is one, and shows none of this machine\'s own conversations', async () => {
  assert.equal((await demo.api('/api/health')).body.demo, true)
  assert.ok(existsSync(join(demo.home, 'demo.json')))
  // the index is built in the background: wait for it to have looked
  let h
  for (let i = 0; i < 60; i++) { h = (await demo.api('/api/history?limit=50')).body; if (h.refreshed_at) break; await new Promise((r) => setTimeout(r, 250)) }
  assert.ok(h.refreshed_at, 'the index was read')
  assert.deepEqual(h.records.map((r) => r.id).sort(), demo.terminals.map((t) => `leg:${t}`).sort())
  assert.equal(h.total, demo.terminals.length)
})

test('the story it tells has all nine steps', () => assert.equal(lines.length, 9))
