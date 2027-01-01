// The hub's routes: the owner's alone, one write that approves only what was on
// the page, and no way for a page to choose where the DashClaw key is sent.
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { initRepo, makeHome } from './helpers.mjs'

const HOME = makeHome()
process.env.LEG_HOME = HOME
process.env.BATON_HOME = HOME
process.env.LEG_QUIET = '1'
process.env.USERPROFILE = join(HOME, 'os-home')
process.env.HOME = join(HOME, 'os-home')
const share = await import('../src/share.mjs')
const { createBoardServer } = await import('../src/server.mjs')
const { createCard } = await import('../src/cards.mjs')
const { ledgerUpdate, readCard } = await import('../src/store.mjs')
const { hubFile, readHubConfig } = await import('../src/hub/config.mjs')

const repo = initRepo('hubsrv-')
const TOKENS = { wes: share.newToken(), dana: share.newToken(), sam: share.newToken() }
const SHARE = { version: 1, on: true, bind: '100.64.0.1', bind_kind: 'address', port: 0, owner: 'wes', loopback_owner: false, people: [['wes', 'owner'], ['dana', 'operator'], ['sam', 'guest']].map(([name, role]) => ({ name, role, token_sha256: share.hashToken(TOKENS[name]), created_at: new Date().toISOString(), last_seen: null })) }

let own, shared, ownBase, sharedBase
before(async () => {
  own = createBoardServer({ bind: '127.0.0.1', port: 0, token: '', scheduler: false })
  ownBase = `http://127.0.0.1:${(await own.start()).port}`
  shared = createBoardServer({ bind: '127.0.0.1', port: 0, token: '', scheduler: false, share: SHARE })
  sharedBase = `http://127.0.0.1:${(await shared.start()).port}`
})
after(async () => { await own.stop(); await shared.stop() })

function request(base, path, { method = 'GET', token = null, body = null, headers = {} } = {}) {
  return new Promise((res, rej) => {
    const req = http.request(base + path, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(JSON.stringify(body)) } : {}), ...headers } }, (r) => {
      let data = ''
      r.on('data', (c) => { data += c })
      r.on('end', () => { let json = null; try { json = JSON.parse(data) } catch { /* a page */ } res({ status: r.statusCode, text: data, json }) })
    })
    req.on('error', rej)
    if (body) req.write(JSON.stringify(body))
    req.end()
  })
}

const ROUTES = [['GET', '/api/inbox'], ['POST', '/api/inbox/approve'], ['POST', '/api/inbox/found'], ['POST', '/api/inbox/stays'], ['GET', '/api/projects'], ['GET', '/api/hub'], ['POST', '/api/hub/sources'], ['DELETE', '/api/hub/sources']]

test('a guest, an operator and a stranger are refused every hub route; the owner is not', async () => {
  for (const [method, path] of ROUTES) {
    const body = method === 'GET' ? null : { id: 'nothing' }
    for (const who of ['sam', 'dana']) assert.equal((await request(sharedBase, path, { method, body, token: TOKENS[who] })).status, 403, `${who} ${method} ${path}`)
    assert.equal((await request(sharedBase, path, { method, body })).status, 401, `nobody ${method} ${path}`)
    const mine = (await request(sharedBase, path, { method, body, token: TOKENS.wes })).status
    assert.ok(![401, 403].includes(mine), `wes ${method} ${path} got ${mine}`)
  }
})

test('the page approves what it showed once; an older view of the card is refused', async () => {
  const c = await createCard({ task: 'bound', repo, slug: 'bound', chain: 'fake-claude,fake-codex', approve: 'fake-codex', leases: ['docs/bound.md'], queue: true })
  const id = c.card_id
  ledgerUpdate(id, { status: 'needs_approval', leg: 1 })
  const find = async () => (await request(ownBase, '/api/inbox?fresh=1')).json.needs.find((e) => e.id === `leg:card:${id}`)
  const shown = await find()
  await new Promise((r) => setTimeout(r, 5))
  ledgerUpdate(id, { patch: { title: 'changed underneath' } })
  const late = await request(ownBase, '/api/inbox/approve', { method: 'POST', body: { id: shown.id, revision: shown.action.revision } })
  assert.equal(late.status, 409)
  assert.equal(readCard(id).status, 'needs_approval')
  const now = await find()
  const ok = await request(ownBase, '/api/inbox/approve', { method: 'POST', body: { id: now.id, revision: now.action.revision } })
  assert.equal(ok.status, 200, ok.text)
  assert.notEqual(readCard(id).status, 'needs_approval')
  assert.equal((await request(ownBase, '/api/inbox/approve', { method: 'POST', body: { id: now.id, revision: now.action.revision } })).status, 409, 'the same click twice')
})

test('another site in your browser can not press Approve or connect a folder', async () => {
  for (const path of ['/api/inbox/approve', '/api/inbox/found', '/api/inbox/stays', '/api/hub/sources']) {
    const r = await request(ownBase, path, { method: 'POST', body: { id: 'x' }, headers: { origin: 'https://evil.test' } })
    assert.equal(r.status, 403, path)
  }
})

test('only the owner says that a project stays on this machine, and a wrong answer is refused with a reason', async () => {
  const save = (base, stays_here, token) => request(base, '/api/settings', { method: 'PATCH', body: { stays_here }, token })
  for (const who of ['sam', 'dana']) assert.equal((await save(sharedBase, { repo, stays: true }, TOKENS[who])).status, 403, who)
  assert.equal((await save(ownBase, { repo: 'relative', stays: true })).status, 400)
  const on = await save(ownBase, { repo, stays: true })
  assert.equal(on.status, 200, on.text)
  assert.equal(on.json.preferences.stays_here.length, 1)
  assert.deepEqual((await save(ownBase, { repo, stays: false })).json.preferences.stays_here, [])
})

test('a page may name a folder on this machine, and never the DashClaw address or a network path', async () => {
  const post = (body) => request(ownBase, '/api/hub/sources', { method: 'POST', body })
  const dash = await post({ id: 'dashclaw', path: 'https://evil.test' })
  assert.equal(dash.status, 400)
  assert.match(dash.json.error, /leg hub connect dashclaw/)
  for (const path of ['\\\\evil.test\\share', '//evil.test/share', 'relative', join(HOME, 'missing'), HOME]) assert.equal((await post({ id: 'agent-comms', path })).status, 400, path)
  assert.equal((await post({ id: 'nope', path: HOME })).status, 400)
  assert.equal(existsSync(hubFile()), false, 'a refusal writes nothing')
  const team = join(HOME, 'comms', 'team')
  mkdirSync(join(team, 'tasks'), { recursive: true })
  writeFileSync(join(team, 'PROTOCOL.md'), 'x')
  const ok = await post({ id: 'agent-comms', path: join(HOME, 'comms') })
  assert.equal(ok.status, 200, ok.text)
  assert.equal(ok.json.sources.find((s) => s.id === 'agent-comms').state, 'ok')
  assert.deepEqual(readHubConfig(), { 'agent-comms': { path: team } })
  assert.equal((await request(ownBase, '/api/hub/sources', { method: 'DELETE', body: { id: 'agent-comms' } })).status, 200)
  assert.deepEqual(readHubConfig(), {})
})

test('the pages are served, and a board that is not a demo does not call itself one', async () => {
  for (const p of ['/inbox', '/projects', '/health']) { const r = await request(ownBase, p); assert.equal(r.status, 200); assert.match(r.text, /id="hub"/) }
  for (const p of ['/nav.js', '/hub.js']) assert.equal((await request(ownBase, p)).status, 200, p)
  assert.equal('demo' in (await request(ownBase, '/api/health')).json, false)
})
