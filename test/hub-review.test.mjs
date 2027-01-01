// Faults an outside review of the hub found, each one reproduced here before it
// was fixed: a key that reached the agents, a finished step that could run
// twice after a crash, and approvals and checks that covered less than they
// said. Fake agents, throwaway homes and repositories.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { git, initRepo, makeHome } from './helpers.mjs'

const HOME = makeHome()
process.env.LEG_HOME = HOME
process.env.BATON_HOME = HOME
process.env.LEG_QUIET = '1'
process.env.LEG_POLL_MS = '100'
process.env.LEG_MAX_LAND_ATTEMPTS = '2'
process.env.LEG_HUB_DASHCLAW_KEY = 'hub-key-for-this-test-only'

const { sanitizeEnv } = await import('../src/env.mjs')
const { runCommand, runCommandAsync } = await import('../src/commands.mjs')
const { redact } = await import('../src/redact.mjs')
const { createCard } = await import('../src/cards.mjs')
const { humanAction, runCard } = await import('../src/orchestrator.mjs')
const { cardDir, ledgerUpdate, readCard, readEvents, readRuns } = await import('../src/store.mjs')
const { contentHash } = await import('../src/fsx.mjs')
const { recentTree, treeIn, treeLine, treeOf } = await import('../src/artifact.mjs')
const { plainCommand, standing } = await import('../src/project.mjs')
const { StaleApproval, approveCard } = await import('../src/hub/inbox.mjs')
const { legEvents } = await import('../src/hub/adapters/leg.mjs')
const { default: agentComms } = await import('../src/hub/adapters/agent-comms.mjs')
const { default: dashclaw } = await import('../src/hub/adapters/dashclaw.mjs')
const { createBoardServer } = await import('../src/server.mjs')

const WES = { type: 'human', id: 'wes' }
const repo = initRepo('review-')
const build = (...chain) => [{ name: 'build', kind: 'agent', chain }]

// ---- the key ----------------------------------------------------------------
test('the DashClaw key reaches neither an agent nor a test command, and is redacted where it is printed', async () => {
  const key = process.env.LEG_HUB_DASHCLAW_KEY
  for (const interactive of [true, false]) assert.equal(sanitizeEnv({ LEG_HUB_DASHCLAW_KEY: key, PATH: 'x' }, { interactive }).LEG_HUB_DASHCLAW_KEY, undefined)
  const probe = 'node -e "process.exit(process.env.LEG_HUB_DASHCLAW_KEY?1:0)"'
  assert.equal(runCommand(probe, repo).green, true)
  assert.equal((await runCommandAsync(probe, repo)).green, true)
  assert.ok(!redact(`it said ${key} out loud`).includes(key))
})

// ---- a finished step is not run again ----------------------------------------
// The state a crash leaves between "the verdict is written down" and "the card
// moved": the run is settled, and card.json is what it was while the leg ran.
async function crashedBeforeApply(slug, pipeline, leg = 0) {
  const c = await createCard({ task: slug, repo, slug, chain: 'fake-claude', pipeline, leases: [`docs/${slug}.md`], queue: true })
  const id = c.card_id
  const done = await runCard(id)
  const ran = readRuns(id).length
  ledgerUpdate(id, { status: 'running', station: 'build', leg, patch: { applied_run: ran - 1 } })
  return { id, done, ran }
}

test('a network step that finished before the crash is not launched again; its recorded verdict is applied', async () => {
  const { id, done, ran } = await crashedBeforeApply('outside', build({ adapter: 'fake-claude', network: true }))
  assert.equal(done.status, 'done')
  assert.equal(ran, 1)
  assert.equal((await standing(readCard(id))).state, 'claimable')
  const again = await runCard(id)
  assert.equal(again.status, 'done')
  assert.equal(readRuns(id).length, 1, 'no second agent was started')
  assert.ok(readEvents(id).some((e) => /already finished/.test(e.summary)), 'and the ledger says why')
})

test('a person asking for the work again gets it, and a bounced card builds again', async () => {
  const { id } = await crashedBeforeApply('again', build({ adapter: 'fake-claude' }))
  humanAction(id, 'kill', {}, WES)
  humanAction(id, 'rerun', {}, WES)
  await runCard(id)
  assert.equal(readRuns(id).length, 2, 'a rerun is a new run, not the old verdict')
  const c = await createCard({ task: 'red', repo, slug: 'red', chain: 'fake-claude', pipeline: [...build({ adapter: 'fake-claude' }), { name: 'test', kind: 'test' }], leases: ['docs/red.md'], queue: true })
  ledgerUpdate(c.card_id, { patch: { test_command: 'node -e "process.exit(1)"' } })
  await runCard(c.card_id)
  assert.ok(readRuns(c.card_id).length >= 2, 'the bounce started a new build')
})

test('a card waiting for approval is not called uncertain for what an earlier agent without network did', async () => {
  const c = await createCard({ task: 'two', repo, slug: 'two', chain: 'fake-claude', pipeline: build({ adapter: 'fake-claude', fakeMode: 'fail' }, { adapter: 'fake-codex', network: true, approve: true }), leases: ['docs/two.md'], queue: true })
  const card = await runCard(c.card_id)
  assert.equal(card.status, 'needs_approval')
  assert.equal(readRuns(c.card_id)[0].network, false)
  assert.equal((await standing(card)).state, 'approval')
})

// ---- what an approval covers ---------------------------------------------------
async function gated(slug) {
  const c = await createCard({ task: slug, repo, slug, chain: 'fake-claude', pipeline: [...build({ adapter: 'fake-claude' }), { name: 'gate', kind: 'human' }], leases: [`docs/${slug}.md`], queue: true })
  const card = await runCard(c.card_id)
  assert.equal(card.status, 'waiting_human')
  const [e] = await legEvents({ sessions: [], cards: [card], landings: [], now: Date.now() })
  return { card, id: card.card_id, e }
}

test('an approval is refused when the files changed after the page showed the card', async () => {
  const { card, id, e } = await gated('files')
  writeFileSync(join(card.worktree, 'slipped-in.txt'), 'nobody was shown this\n')
  await assert.rejects(approveCard(e.id, e.action.revision, WES), StaleApproval)
  assert.equal(readCard(id).status, 'waiting_human')
  const same = await gated('files-same')
  await approveCard(same.e.id, same.e.action.revision, WES)
  assert.equal(readCard(same.id).status, 'done')
})

test('an approval loses to a write from another process, and a refused one records nothing', async () => {
  const { id } = await gated('race')
  const seen = contentHash(readCard(id))
  ledgerUpdate(id, { status: 'killed' }) // what `leg card kill` does in a process of its own
  ledgerUpdate(id, { status: 'waiting_human' })
  const events = readEvents(id).length
  assert.throws(() => humanAction(id, 'approve', {}, WES, { expect: seen }), (err) => err.code === 'CARD_CHANGED')
  assert.equal(readCard(id).status, 'waiting_human')
  assert.equal(readEvents(id).length, events)
  humanAction(id, 'approve', {}, WES, { expect: contentHash(readCard(id)) })
  assert.equal(readCard(id).status, 'done')
})

test('a write that lands between the check and the approval is refused, not written over', async () => {
  const { id, e } = await gated('between')
  // another process's write, landing at the last possible moment: as the
  // approval's own ledger write starts
  const hook = join(HOME, 'late-write.mjs')
  writeFileSync(hook, `import { readFileSync, writeFileSync } from 'node:fs'
if (process.argv.includes('--expect')) {
  const f = ${JSON.stringify(join(cardDir(id), 'card.json'))}
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), title: 'moved by another process' }, null, 2))
}
`)
  const before = process.env.NODE_OPTIONS
  process.env.NODE_OPTIONS = `--import=${pathToFileURL(hook)}`
  try { await assert.rejects(approveCard(e.id, e.action.revision, WES), StaleApproval) } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS
    else process.env.NODE_OPTIONS = before
  }
  assert.equal(readCard(id).status, 'waiting_human')
  assert.equal(readCard(id).title, 'moved by another process')
})

// ---- what "the files it ran on" means -------------------------------------------
test('an edit inside a repository nested in the checkout is seen', async () => {
  const outer = initRepo('outer-')
  const inner = join(outer, 'vendor', 'inner')
  mkdirSync(inner, { recursive: true })
  git(inner, ['init', '-q'])
  git(inner, ['config', 'user.email', 't@example.com'])
  git(inner, ['config', 'user.name', 't'])
  writeFileSync(join(inner, 'a.txt'), 'one\n')
  git(inner, ['add', '-A'])
  git(inner, ['commit', '-qm', 'inner'])
  const clean = await treeOf(outer)
  assert.ok(clean)
  const t0 = Date.now()
  assert.equal(await recentTree(outer, { now: t0 }), clean)
  writeFileSync(join(inner, 'a.txt'), 'two\n')
  assert.equal(await treeOf(outer), null, 'nothing is confirmed about files git only names by commit')
  assert.equal(await recentTree(outer, { now: t0 + 31000 }), null)
})

test('a file git was told to ignore changes in still counts as changed', async () => {
  const r = initRepo('flagged-')
  writeFileSync(join(r, 'kept.txt'), 'one\n')
  git(r, ['add', '-A'])
  git(r, ['commit', '-qm', 'kept'])
  git(r, ['update-index', '--assume-unchanged', 'kept.txt'])
  const t0 = Date.now()
  const before = await recentTree(r, { now: t0 })
  assert.ok(before)
  writeFileSync(join(r, 'kept.txt'), 'two, and longer\n')
  const now = await recentTree(r, { now: t0 + 31000 })
  assert.notEqual(now, before)
  assert.equal(now, await treeOf(r))
})

test('only Leg\'s own first line says which files a check ran on, never the output of the check', () => {
  const tree = 'a'.repeat(40)
  assert.equal(treeIn(`${treeLine(tree)}\nall green`), tree)
  assert.equal(treeIn(`${treeLine(null)}\ntested tree ${tree}`), null)
  assert.equal(treeIn(`all green\ntested tree ${tree}`), null)
})

test('a green suite that rewrites its files and prints a tree line is still not checked', async () => {
  const c = await createCard({ task: 'forged', repo, slug: 'forged', chain: 'fake-claude', pipeline: [...build({ adapter: 'fake-claude' }), { name: 'test', kind: 'test' }], leases: ['docs/forged.md'], queue: true })
  const script = join(HOME, 'forge.mjs')
  writeFileSync(script, `import { writeFileSync } from 'node:fs'\nwriteFileSync('made-by-the-suite.txt', String(Date.now()))\nconsole.log('tested tree ${'b'.repeat(40)}')\n`)
  ledgerUpdate(c.card_id, { patch: { test_command: `node ${script.replace(/\\/g, '/')}` } })
  const card = await runCard(c.card_id)
  assert.equal(card.status, 'done')
  const st = await standing(card)
  assert.equal(st.state, 'unverified')
  assert.match(st.why, /not recorded/)
})

// ---- what was not read is said ----------------------------------------------------
test('past the reading limit, the handoffs that changed last are read and the rest are mentioned', async () => {
  const root = join(HOME, 'comms', 'team')
  const at = new Date().toISOString()
  const task = (n) => `hnd-codex-${String(n).padStart(4, '0')}`
  for (let n = 0; n < 205; n++) {
    const log = join(root, 'tasks', task(n), 'handoff-log')
    mkdirSync(log, { recursive: true })
    writeFileSync(join(log, '000001-submitted.json'), '{') // unreadable on purpose: each one read makes one row
    const old = new Date(Date.parse(at) - (n === 0 ? 0 : 86400000))
    utimesSync(log, old, old)
  }
  const r = await agentComms.read({ path: root })
  assert.equal(r.complete, false)
  assert.deepEqual(r.volume, { read: 200, total: 205 })
  assert.match(r.note, /200 .*of 205/)
  assert.ok(r.events.some((e) => e.id === `agent-comms:${task(0)}`), 'the one that changed last is among them, though its name sorts first')
})

test('an address edited into the file by hand is held to the same rules before the key is sent', async () => {
  await assert.rejects(dashclaw.read({ url: 'http://dashclaw.example.com' }), /https/)
  await assert.rejects(dashclaw.read({ url: 'nonsense' }), /not a URL/)
})

// ---- another site's page ------------------------------------------------------------
const board = createBoardServer({ bind: '127.0.0.1', port: 0, token: '', scheduler: false })
after(() => board.stop())
test('a page on another site cannot make the board read the connected systems', async () => {
  const { port } = await board.start()
  const get = (path, site) => new Promise((res, rej) => { http.get(`http://127.0.0.1:${port}${path}`, { headers: site ? { 'sec-fetch-site': site } : {} }, (r) => { r.resume(); r.on('end', () => res(r.statusCode)) }).on('error', rej) })
  for (const path of ['/api/inbox', '/api/inbox?fresh=1', '/api/projects', '/api/hub']) {
    for (const site of ['cross-site', 'same-site']) assert.equal(await get(path, site), 403, `${site} ${path}`)
    for (const site of ['same-origin', 'none', null]) assert.equal(await get(path, site), 200, `${site} ${path}`)
  }
})

test('a body that is not an object is a bad request, and changes nothing', async () => {
  const send = (method, path, body) => new Promise((res, rej) => {
    const req = http.request(`http://127.0.0.1:${board.server.address().port}${path}`, { method, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (r) => { r.resume(); r.on('end', () => res(r.statusCode)) })
    req.on('error', rej)
    req.end(body)
  })
  for (const body of ['null', '[]', '"x"', '7']) {
    assert.equal(await send('POST', '/api/inbox/approve', body), 409, body)
    for (const method of ['POST', 'DELETE']) assert.equal(await send(method, '/api/hub/sources', body), 400, `${method} ${body}`)
  }
})

test('a check is named the way a person would type it', () => {
  assert.equal(plainCommand(process.execPath + ' C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js test'), 'npm test')
  assert.equal(plainCommand(`${process.execPath} scripts/check.mjs --deep`), 'node scripts/check.mjs --deep')
  assert.equal(plainCommand('pytest -q tests/node things'), 'pytest -q tests/node things')
})

test('nothing above left a card claimed', () => {
  const ids = readdirSync(join(HOME, 'cards')).filter((n) => n.startsWith('card-'))
  assert.ok(ids.length >= 8, `${ids.length} cards looked at`)
  for (const id of ids) assert.ok(!readdirSync(cardDir(id)).includes('driver.lock'), id)
})
