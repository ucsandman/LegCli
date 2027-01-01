// scripts/hub-live-check.mjs reads somebody's real approvals, so what it may do
// is pinned here: GET and nothing else, counts and no words, and no run at all
// with a key that can do more than read unless the person names that role.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { ROOT, makeHome } from './helpers.mjs'

const KEY = 'placeholder-for-a-key'
async function instance({ role = 'readonly', rows = [] } = {}) {
  const seen = []
  const srv = createServer((req, res) => {
    seen.push(`${req.method} ${req.url.split('?')[0]}`)
    const known = req.headers['x-api-key'] === KEY
    const body = !known ? { error: 'no' } : req.url.startsWith('/api/keys') ? { keys: [{ key_prefix: KEY.slice(0, 12), role, label: 'PRIVATE-LABEL' }] } : { actions: rows, total: rows.length }
    res.writeHead(known ? 200 : 401, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  return { seen, url: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) }
}
const check = (args, key = KEY) => new Promise((res) => {
  const { PATH, SystemRoot, TEMP } = process.env
  execFile(process.execPath, [join(ROOT, 'scripts', 'hub-live-check.mjs'), ...args], { env: { PATH, SystemRoot, TEMP, LEG_HOME: makeHome(), LEG_HUB_DASHCLAW_KEY: key } }, (err, stdout, stderr) => res({ code: err?.code ?? 0, said: stdout + stderr }))
})
const row = (n, extra = {}) => ({ action_id: `act_${n}`, status: 'pending_approval', declared_goal: 'PRIVATE-GOAL', agent_id: 'PRIVATE-AGENT', created_at: '2026-12-31T10:00:00Z', approval_expires_at: new Date(Date.now() + 3600000).toISOString(), ...extra })

test('it reads, counts, and prints nobody\'s words', async () => {
  const d = await instance({ rows: [row(1), row(2), row(3, { approval_expires_at: '2026-01-01T00:00:00Z' })] })
  try {
    const r = await check([d.url])
    assert.equal(r.code, 0, r.said)
    assert.match(r.said, /pending rows sent: 3/)
    assert.match(r.said, /shown in the inbox: 3 \(2 need a person, 1 expired\)/)
    assert.doesNotMatch(r.said, /PRIVATE|act_|placeholder/)
    assert.ok(d.seen.length >= 2 && d.seen.every((s) => s.startsWith('GET ')), d.seen.join())
  } finally { await d.stop() }
})

test('a key that can do more than read is refused before the inbox is opened, unless its role is named', async () => {
  const d = await instance({ role: 'admin', rows: [row(1)] })
  try {
    const r = await check([d.url])
    assert.equal(r.code, 3)
    assert.match(r.said, /role is admin/)
    assert.deepEqual(d.seen, ['GET /api/keys'])
    assert.equal((await check([d.url, '--role', 'member'])).code, 3, 'the role named has to be the one it has')
    assert.equal((await check([d.url, '--role', 'admin'])).code, 0)
  } finally { await d.stop() }
})

test('a refused key is a failure, not an empty inbox', async () => {
  const d = await instance()
  try {
    const r = await check([d.url], 'somebody-elses')
    assert.equal(r.code, 1)
    assert.match(r.said, /401/)
  } finally { await d.stop() }
})
