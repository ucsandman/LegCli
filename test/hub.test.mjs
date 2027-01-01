// The hub (src/hub/): other systems' state in one inbox, and the things it may
// never do with it. A repeated event is one row. A source that cannot be read
// is never a quiet one. An approval is joined to a request only when both name
// the same thing, and given only to the exact card that was on the page. A
// completion is no better than its evidence.
//
// Every source here is a folder in a temp home or a server on loopback.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ROOT, git, initRepo, makeHome, sleep } from './helpers.mjs'

const HOME = makeHome()
process.env.LEG_HOME = HOME
process.env.BATON_HOME = HOME
process.env.LEG_QUIET = '1'
// another DashClaw's address and key, the kind a shell carries: never used
process.env.DASHCLAW_URL = 'https://wrong.example.com'
process.env.DASHCLAW_API_KEY = 'wrong-key'
delete process.env.LEG_HUB_DASHCLAW_KEY

const { ADAPTER_CONTRACT, STATUSES, SourceError, event } = await import('../src/hub/contract.mjs')
const { connectSource, disconnectSource, hubFile, readHubConfig, resolveSource } = await import('../src/hub/config.mjs')
const { ADAPTERS, StaleApproval, approveCard, createHub, dedupe, joinApprovals } = await import('../src/hub/inbox.mjs')
const { default: dashclaw } = await import('../src/hub/adapters/dashclaw.mjs')
const { completionProblems, foldHandoff, handoffEvent } = await import('../src/hub/adapters/agent-comms.mjs')
const { healthFrom } = await import('../src/hub/adapters/agnostic.mjs')
const { cardRevision, findConflicts, legEvents } = await import('../src/hub/adapters/leg.mjs')
const { buildProjects } = await import('../src/hub/projects.mjs')
const { recentTree, treeOf } = await import('../src/artifact.mjs')
const { createCard } = await import('../src/cards.mjs')
const { ledgerUpdate, readCard, readEvents } = await import('../src/store.mjs')

const NOW = Date.parse('2026-12-31T12:00:00Z')
const MIN = 60000
const WES = { type: 'human', id: 'wes' }
const iso = (n) => new Date(NOW + n * MIN).toISOString()
const sha = (c) => c.repeat(40)
const json = (file, v) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(v)) }

// ---- an adapter made of a function, and a clock -----------------------------
const fake = (id, read, over = {}) => ({ id, label: id, contract: ADAPTER_CONTRACT, ttlMs: 1000, reads: id, capabilities: { inbox: 'read' }, where: () => `${id}.test`, read, ...over })
const row = (id, over = {}) => event({ id, source: 'leg', status: 'completed', title: id, at: NOW, ...over })
function hubOf(adapters, { sources = Object.fromEntries(adapters.map((a) => [a.id, { path: 'x' }])) } = {}) {
  const clock = { t: NOW }
  const hub = createHub({ adapters, config: () => sources, now: () => clock.t })
  return { hub, clock, sources }
}
const all = (d) => [...d.needs, ...d.active, ...d.recent]

// ---- duplicates -------------------------------------------------------------
test('an event delivered twice, or out of order, is one row with its latest state', () => {
  const old = row('leg:card:1', { status: 'running', at: NOW - MIN })
  const late = row('leg:card:1', { status: 'failed', at: NOW })
  for (const order of [[old, late], [late, old], [late, old, late]]) {
    const out = dedupe(order)
    assert.equal(out.length, 1)
    assert.equal(out[0].status, 'failed')
  }
  assert.equal(dedupe([row('a'), row('b')]).length, 2)
})

test('the inbox itself counts a repeated event once, whichever source repeats it', async () => {
  const twice = [row('leg:card:1', { needs_you: true, status: 'requested' }), row('leg:card:1', { needs_you: true, status: 'requested' })]
  const { hub } = hubOf([fake('leg', async () => ({ events: twice, complete: true })), fake('agent-comms', async () => ({ events: [{ ...twice[0], source: 'agent-comms', seen_in: ['agent-comms'] }], complete: true }))])
  const d = await hub.inbox()
  assert.deepEqual([d.total, d.needs.length], [1, 1])
  assert.deepEqual(d.needs[0].seen_in, ['leg', 'agent-comms'])
})

// ---- sources that are missing, late or wrong --------------------------------
test('a source nobody connected is not read, and is not called unavailable', async () => {
  let reads = 0
  const { hub } = hubOf([fake('dashclaw', async () => { reads++; return { events: [] } })], { sources: {} })
  const d = await hub.inbox()
  assert.equal(d.sources[0].state, 'unconfigured')
  assert.equal(reads, 0)
})

test('a source that never answered is unavailable with its reason; the others still show', async () => {
  const { hub } = hubOf([fake('leg', async () => ({ events: [row('leg:card:1')], complete: true })), fake('agent-comms', async () => { throw new SourceError('its tasks folder is gone') })])
  const d = await hub.inbox()
  assert.deepEqual(d.sources.map((s) => s.state), ['ok', 'unavailable'])
  assert.equal(d.sources[1].error, 'its tasks folder is gone')
  assert.equal(d.total, 1)
})

test('a source that stops answering keeps its last rows, marked with when they were true', async () => {
  let up = true
  const { hub, clock } = hubOf([fake('leg', async () => { if (!up) throw new SourceError('no answer'); return { events: [row('leg:card:1', { status: 'requested', needs_you: true })], complete: true } })])
  assert.equal((await hub.inbox()).sources[0].state, 'ok')
  up = false
  clock.t += 5000
  const d = await hub.inbox()
  assert.equal(d.sources[0].state, 'stale')
  assert.equal(d.sources[0].complete, false, 'an old list can not prove what is missing from it')
  assert.equal(d.needs[0].stale_since, new Date(NOW).toISOString())
  up = true
  clock.t += 5000
  assert.equal((await hub.inbox()).needs[0].stale_since, undefined)
})

test('pointing a source somewhere else drops the old rows instead of calling them stale', async () => {
  const a = fake('leg', async (cfg) => { if (cfg.path === 'second') throw new SourceError('no answer'); return { events: [row('leg:card:1')], complete: true } })
  const sources = { leg: { path: 'first' } }
  const { hub } = hubOf([a], { sources })
  assert.equal((await hub.inbox()).total, 1)
  sources.leg = { path: 'second' }
  const d = await hub.inbox()
  assert.equal(d.total, 0)
  assert.equal(d.sources[0].state, 'unavailable')
})

test('an adapter on another contract version is refused, not guessed at', async () => {
  const { hub } = hubOf([fake('leg', async () => ({ events: [row('x')] }), { contract: ADAPTER_CONTRACT + 1 })])
  const d = await hub.inbox()
  assert.equal(d.sources[0].state, 'unavailable')
  assert.match(d.sources[0].error, /version/)
  assert.equal(d.total, 0)
  for (const a of ADAPTERS) assert.equal(a.contract, ADAPTER_CONTRACT, `${a.id} names its contract`)
})

test('a crash inside an adapter is reported without its text, which could hold anything', async () => {
  const { hub } = hubOf([fake('leg', async () => { throw new TypeError('secret-in-a-message') })])
  const d = await hub.inbox()
  assert.equal(d.sources[0].state, 'unavailable')
  assert.doesNotMatch(JSON.stringify(d), /secret-in-a-message/)
})

test('a page that polls reads a source once per its own interval, and once for callers at the same moment', async () => {
  let reads = 0
  const { hub, clock } = hubOf([fake('leg', async () => { reads++; return { events: [] } })])
  await Promise.all([hub.inbox(), hub.inbox(), hub.health()])
  await hub.inbox()
  assert.equal(reads, 1)
  clock.t += 1000
  await hub.inbox()
  assert.equal(reads, 2)
})

// ---- DashClaw, over a real socket -------------------------------------------
let answer = () => ({ status: 200, body: { actions: [] } })
const seen = []
const stub = createServer((req, res) => {
  seen.push({ url: req.url, method: req.method, key: req.headers['x-api-key'] })
  const a = answer(req)
  res.writeHead(a.status, a.headers ?? { 'Content-Type': 'application/json' })
  res.end(typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {}))
})
await new Promise((r) => stub.listen(0, '127.0.0.1', r))
after(() => { stub.closeAllConnections(); stub.close() })
const DASH = { url: `http://127.0.0.1:${stub.address().port}` }
const action = (over) => ({ action_id: 'act_1', status: 'pending_approval', created_at: iso(-5), approval_expires_at: iso(55), declared_goal: 'Do a thing', agent_id: 'codex', ...over })

test('DashClaw needs Leg\'s own key: the one a shell happens to carry is not used', async () => {
  await assert.rejects(dashclaw.read(DASH, { now: NOW }), /LEG_HUB_DASHCLAW_KEY is not set/)
  assert.equal(seen.length, 0, 'no request went out without it')
})

test('an empty inbox names the DashClaw it read', async () => {
  process.env.LEG_HUB_DASHCLAW_KEY = 'hub-key'
  answer = () => ({ status: 200, body: { actions: [], total: 0 } })
  const { hub } = hubOf([dashclaw], { sources: { dashclaw: DASH } })
  const s = (await hub.inbox()).sources[0]
  assert.equal(s.state, 'ok')
  assert.equal(s.where, new URL(DASH.url).host)
  assert.deepEqual(s.volume, { read: 0, total: 0 })
  assert.deepEqual([...new Set(seen.map((r) => `${r.method} ${r.key}`))], ['GET hub-key'])
})

test('a refused key, an error, a redirect and a strange answer are failures, never an empty list', async () => {
  process.env.LEG_HUB_DASHCLAW_KEY = 'hub-key'
  for (const [a, why] of [
    [{ status: 401 }, /refused the key/], [{ status: 500 }, /answered 500/], [{ status: 200, body: '<html>' }, /did not send the actions list/],
    [{ status: 200, body: { actions: {} } }, /did not send the actions list/], [{ status: 302, headers: { Location: 'http://127.0.0.1:1/' } }, /answered 302/],
  ]) {
    answer = () => a
    await assert.rejects(dashclaw.read(DASH, { now: NOW }), (e) => e instanceof SourceError && why.test(e.message))
  }
})

test('pending, expired and decided requests: only a pending one asks for you', async () => {
  process.env.LEG_HUB_DASHCLAW_KEY = 'hub-key'
  answer = () => ({ status: 200, body: { total: 9, actions: [action({}), action({ action_id: 'act_2', approval_expires_at: iso(-1) }), action({ action_id: 'act_3', status: 'denied' }), action({ action_id: 'act_4', status: 'completed' })] } })
  const r = await dashclaw.read(DASH, { now: NOW })
  assert.deepEqual(r.events.map((e) => [e.id, e.status, e.needs_you, e.links.length]), [['dashclaw:act_1', 'requested', true, 1], ['dashclaw:act_2', 'expired', false, 0]])
  assert.equal(r.complete, false)
  assert.match(r.note, /4 of 9/)
  assert.equal(r.events[0].action, null, 'Leg never offers to approve it here')
})

// ---- handoffs ---------------------------------------------------------------
const envelope = (over = {}) => ({ version: 1, from: 'scout', to: 'codex', instruction: 'Fix the retry', repo: { path: '/work/api', access: 'write', paths: ['src'], base: sha('a') }, verify: ['npm test'], requires: {}, expires_at: iso(60), ...over })
const asked = (over, task = 'hnd-a-b') => [{ type: 'requested', at: iso(-20), envelope: envelope(over), envelope_sha: sha('c') }, { type: 'submitted', at: iso(-19), action_id: 'act_1', task }]
const evidence = (over = {}) => ({ commit: sha('b'), baseline: sha('a'), changed_files_total: 2, tests: [{ command: 'npm test', exit_code: 0 }], checked_by_ledger: ['commit'], ...over })
const finished = (ev, { approval = { approved_by: 'usr_1', action_id: 'act_1' }, over } = {}) => [
  ...asked(over), ...(approval ? [{ type: 'approved', at: iso(-15), ...approval }] : []),
  { type: 'claimed', at: iso(-14), by: 'codex' }, { type: 'completed', at: iso(-2), evidence: ev },
]
const fold = (entries, now = NOW) => handoffEvent('hnd-a-b', foldHandoff(entries), now)

test('a completion whose evidence holds is completed, and still not checked by Leg', () => {
  const e = fold(finished(evidence()))
  assert.equal(e.status, 'completed')
  assert.equal(e.needs_you, false)
  assert.deepEqual(e.problems, [])
  assert.match(e.evidence.find((x) => x.label === 'Test').checked_by, /nobody/)
})

test('a completion whose evidence does not hold says so and needs you, for each way it can fail', () => {
  for (const [name, entries, why] of [
    ['no evidence', finished(null), /no evidence/],
    ['a red test', finished(evidence({ tests: [{ command: 'npm test', exit_code: 1 }] })), /exiting 1/],
    ['a test with no code', finished(evidence({ tests: [{ command: 'npm test' }] })), /without a code/],
    ['a required check missing', finished(evidence({ tests: [] })), /has no result/],
    ['no commit', finished(evidence({ commit: null })), /names no commit/],
    ['a commit nobody checked', finished(evidence({ checked_by_ledger: [] })), /did not check the commit/],
    ['another baseline', finished(evidence({ baseline: sha('f') })), /baseline/],
    ['no approval', finished(evidence(), { approval: null }), /no approval/],
    ['another action\'s approval', finished(evidence(), { approval: { approved_by: 'usr_1', action_id: 'act_9' } }), /different action/],
    ['approved by an agent', finished(evidence(), { approval: { approved_by: 'agent_codex', action_id: 'act_1' } }), /not a person/],
    ['a deployment never shown', finished(evidence(), { over: { requires: { deployment: true } } }), /deployment/],
  ]) {
    const e = fold(entries)
    assert.equal(e.status, 'claimed', name)
    assert.equal(e.needs_you, true, name)
    assert.ok(e.problems.some((p) => why.test(p)), `${name}: ${e.problems.join(' | ')}`)
  }
  assert.ok(completionProblems(foldHandoff(finished(null))).length)
})

test('denied, expired and overdue requests are finished business', () => {
  assert.deepEqual([fold([...asked(), { type: 'denied', at: iso(-1), reason: 'no' }])].map((e) => [e.status, e.needs_you, e.binding]), [['denied', false, null]])
  assert.deepEqual([fold([...asked(), { type: 'expired', at: iso(-1) }])].map((e) => [e.status, e.needs_you]), [['expired', false]])
  const late = fold(asked({ expires_at: iso(-1) }))
  assert.deepEqual([late.status, late.needs_you, late.binding], ['expired', false, null], 'past its own deadline it can not be approved, swept or not')
})

test('a log with a gap, an unknown entry or an unknown envelope is unreadable, not skipped', async () => {
  const dir = join(HOME, 'comms', 'team')
  mkdirSync(join(dir, 'tasks'), { recursive: true })
  writeFileSync(join(dir, 'PROTOCOL.md'), 'x')
  const write = (task, entries, names) => entries.forEach((e, i) => json(join(dir, 'tasks', task, 'handoff-log', names?.[i] ?? `${String(i + 1).padStart(6, '0')}.json`), e))
  write('hnd-a-fine', asked())
  write('hnd-a-gap', asked(), ['000001.json', '000003.json'])
  write('hnd-a-word', [...asked(), { type: 'teleported', at: iso(-1) }])
  write('hnd-a-version', asked({ version: 2 }))
  const a = ADAPTERS.find((x) => x.id === 'agent-comms')
  const r = await a.read({ path: dir }, { now: NOW })
  assert.deepEqual(r.events.map((e) => [e.id.split(':')[1], e.status, e.needs_you]).sort(), [['hnd-a-fine', 'requested', true], ['hnd-a-gap', 'unreadable', true], ['hnd-a-version', 'unreadable', true], ['hnd-a-word', 'unreadable', true]])
  assert.match(r.note, /3 of 4/)
  await assert.rejects(a.read({ path: join(HOME, 'nowhere') }, {}), SourceError)
})

// ---- which approval is which ------------------------------------------------
const pendingRow = (over = {}) => ({ ...event({ id: 'dashclaw:act_1', source: 'dashclaw', status: 'requested', needs_you: true, title: 'x', at: iso(-19), expires_at: iso(30), links: [{ label: 'Review in DashClaw', href: 'https://d.test/approvals', external: true }], refs: ['dashclaw:act_1'] }), binding: `handoff:hnd-a-b:${sha('c')}`, ...over })
const read = (over = {}) => ({ id: 'dashclaw', state: 'ok', complete: true, where: 'd.test', read_at: iso(0), ...over })

test('a handoff and the DashClaw request that names its exact envelope are one row with one review link', () => {
  const out = joinApprovals([fold(asked()), pendingRow()], read())
  assert.equal(out.length, 1)
  assert.deepEqual(out[0].seen_in, ['agent-comms', 'dashclaw'])
  assert.equal(out[0].links.length, 1)
  assert.equal(out[0].expires_at, iso(30), 'the earlier deadline is the one that counts')
  assert.deepEqual(out[0].problems, [])
})

test('the same action id for a different request stays two rows, and the handoff offers no review link', () => {
  const out = joinApprovals([fold(asked()), pendingRow({ binding: `handoff:hnd-a-b:${sha('d')}` })], read())
  assert.equal(out.length, 2)
  const h = out.find((e) => e.source === 'agent-comms')
  assert.deepEqual(h.links, [])
  assert.match(h.problems[0], /different request/)
})

test('a DashClaw that does not say which request it holds is joined with a warning', () => {
  const out = joinApprovals([fold(asked()), pendingRow({ binding: null })], read())
  assert.equal(out.length, 1)
  assert.match(out[0].problems[0], /action id only/)
})

test('a request DashClaw no longer lists is not approved by that: it stops asking and says the log is behind', () => {
  const [h] = joinApprovals([fold(asked())], read())
  assert.equal(h.status, 'requested')
  assert.equal(h.needs_you, false)
  assert.match(h.detail, /not among the pending approvals at d\.test/)
})

test('a DashClaw that cannot be read, or showed only part of its list, proves nothing: the handoff still asks', () => {
  for (const dash of [undefined, read({ state: 'unavailable', complete: false }), read({ state: 'stale', complete: false }), read({ complete: false })]) {
    const [h] = joinApprovals([fold(asked())], dash)
    assert.equal(h.needs_you, true)
    assert.match(h.detail, /cannot check/)
  }
})

test('an approval already in the handoff log takes the older DashClaw row away', () => {
  const approved = [...asked(), { type: 'approved', at: iso(1), approved_by: 'usr_1', action_id: 'act_1' }]
  assert.deepEqual(joinApprovals([fold(approved), pendingRow()], read()).map((e) => [e.source, e.status]), [['agent-comms', 'approved']])
  // read after the approval and still pending there: two systems disagree, so both show
  assert.equal(joinApprovals([fold(approved), pendingRow()], read({ read_at: iso(2) })).length, 2)
})

// ---- approving one of Leg's own cards ---------------------------------------
const repo = initRepo('hub-')
async function waitingCard(slug) {
  const c = await createCard({ task: slug, repo, slug, chain: 'fake-claude,fake-codex', approve: 'fake-codex', leases: [`docs/${slug}.md`], queue: true })
  ledgerUpdate(c.card_id, { status: 'needs_approval', leg: 1 })
  return readCard(c.card_id)
}

test('an approval takes the exact card that was on the page; after any change it is refused and nothing moves', async () => {
  const c = await waitingCard('bound')
  const id = `leg:card:${c.card_id}`
  const [e] = await legEvents({ sessions: [], cards: [readCard(c.card_id)], landings: [], now: Date.now() })
  assert.equal(e.action.type, 'approve')
  assert.match(e.action.what, /fake-codex/)
  const shown = e.action.revision
  for (const bad of [undefined, null, '', '0'.repeat(16), [shown]]) await assert.rejects(approveCard(id, bad, WES), StaleApproval)
  await sleep(5)
  ledgerUpdate(c.card_id, { patch: { title: 'something else entirely' } })
  const events = readEvents(c.card_id).length
  await assert.rejects(approveCard(id, shown, WES), /changed after the page showed it/)
  assert.equal(readCard(c.card_id).status, 'needs_approval')
  assert.equal(readEvents(c.card_id).length, events, 'a refusal writes nothing')
  const now = cardRevision(readCard(c.card_id))
  assert.notEqual(now, shown)
  await approveCard(id, now, WES)
  assert.notEqual(readCard(c.card_id).status, 'needs_approval')
  await assert.rejects(approveCard(id, now, WES), StaleApproval, 'the same click delivered twice')
})

test('only Leg\'s own cards can be approved here', async () => {
  for (const id of ['dashclaw:act_1', 'agent-comms:hnd-a-b', 'leg:session:s-1', 'leg:card:card-nope', 'leg:card:../../x', null]) await assert.rejects(approveCard(id, 'x', WES), StaleApproval)
})

// ---- projects and their conflicts -------------------------------------------
const live = (id, over = {}) => ({ session_id: id, agent: 'claude', account: 'default', status: 'running', repo, cwd: repo, started_at: iso(-9), updated_at: iso(-1), runner_pid: process.pid, files_touched: [], ...over })

test('two live terminals in one checkout, and one file changed in two worktrees, are conflicts; separate files are not', () => {
  const side = `${repo}-side`
  const a = live('s-claude-aaaa', { files_touched: ['src/a.js', 'src/b.js'] })
  assert.deepEqual(findConflicts([a, live('s-codex-bbbb')]).map((c) => c.kind), ['checkout'])
  const other = (files) => live('s-codex-cccc', { worktree: { path: side, branch: 'leg/x' }, files_touched: files })
  const [c] = findConflicts([a, other(['src\\a.js'])])
  assert.equal(c.kind, 'files')
  assert.deepEqual(c.files, ['src/a.js'])
  assert.deepEqual(findConflicts([a, other(['src/z.js'])]), [])
  // a card's driver in the same checkout counts as an owner too
  assert.equal(findConflicts([a], [{ card_id: 'card-1', title: 't', worktree: repo, status: 'running' }]).length, 1)
  assert.equal(findConflicts([a], [{ card_id: 'card-1', title: 't', worktree: repo, status: 'done' }]).length, 0)
})

test('a conflict between live terminals is one inbox row that needs you, and goes away when one ends', async () => {
  const a = live('s-claude-aaaa')
  const b = live('s-codex-bbbb', { agent: 'codex' })
  const rows = async (sessions) => (await legEvents({ sessions, cards: [], landings: [], now: NOW })).filter((e) => e.kind === 'conflict')
  const [one] = await rows([a, b])
  const [same] = await rows([b, a])
  assert.deepEqual([one.status, one.needs_you, one.links.length], ['conflict', true, 2])
  assert.equal(same.id, one.id, 'the id does not depend on who was read first')
  assert.deepEqual(await rows([a, { ...b, status: 'ended' }]), [])
  assert.deepEqual(await rows([a, { ...b, repo: `${repo}-other`, cwd: `${repo}-other` }]), [])
})

test('projects group by checkout and count what was read; a landing that bounced is not a landing', async () => {
  const d = await buildProjects({ sessions: [live('s-claude-aaaa')], cards: [], landings: [{ ts: iso(-3), repo, status: 'landed', sha: sha('a'), tested: true, what: 'x' }, { ts: iso(-1), repo, status: 'bounced', reason: 'conflict' }], worktrees: [], now: NOW })
  assert.equal(d.projects.length, 1)
  assert.match(d.projects[0].id, /^[a-z0-9._-]+-[0-9a-f]{8}$/i)
  assert.equal(d.projects[0].landed.at, iso(-3))
  assert.deepEqual(d.volume, { terminals: 1, cards: 0, landings: 2, worktrees: 0 })
})

// ---- the tree a polling page sees -------------------------------------------
test('the remembered tree is the real one after every kind of edit, including a second edit of a dirty file', async () => {
  const dir = initRepo('tree-')
  let now = NOW
  const look = () => recentTree(dir, { now: (now += 60000) })
  const first = await look()
  assert.equal(first, await treeOf(dir))
  assert.equal(await look(), first)
  const marks = new Set([first])
  for (const step of [
    () => writeFileSync(join(dir, 'new file.txt'), 'one'), () => writeFileSync(join(dir, 'new file.txt'), 'three'),
    () => writeFileSync(join(dir, 'README.md'), 'changed'), () => writeFileSync(join(dir, 'README.md'), 'changed again'),
  ]) {
    step()
    const t = await look()
    assert.equal(t, await treeOf(dir))
    assert.ok(!marks.has(t), 'each edit is a different tree')
    marks.add(t)
  }
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-q', '-m', 'same content'])
  assert.ok(marks.has(await look()), 'committing the same content keeps the tree')
  assert.equal(await recentTree(join(HOME, 'gone')), null)
})

// ---- configuration ----------------------------------------------------------
test('connecting a source stores an address and never a key; bad addresses are refused', () => {
  for (const u of ['http://dash.example.com', 'https://a:b@dash.example.com', 'ftp://x', 'nope', '']) assert.throws(() => resolveSource('dashclaw', u), SourceError, u)
  for (const p of ['\\\\server\\share', '//server/share']) assert.throws(() => resolveSource('agent-comms', p), /not a network path/, p)
  for (const p of ['relative/path', HOME, '']) assert.throws(() => resolveSource('agent-comms', p), SourceError, p)
  assert.throws(() => resolveSource('constructor', HOME), SourceError)
  connectSource('dashclaw', 'https://dash.example.com/approvals?x=1')
  assert.deepEqual(readHubConfig(), { dashclaw: { url: 'https://dash.example.com' } })
  assert.doesNotMatch(readFileSync(hubFile(), 'utf8'), /key/i)
  assert.equal(disconnectSource('dashclaw'), true)
  assert.deepEqual(readHubConfig(), {})
})

// ---- harness health ---------------------------------------------------------
test('a harness check that looked at nothing, or left no result, has not passed', () => {
  const of = (sources, ts = iso(-60)) => healthFrom({ digest: { ts, sources } }, NOW)
  assert.equal(of({ doctor: { ok: true, count: 40, failed: 0 } }).doctor.state, 'passing')
  assert.equal(of({ doctor: { ok: true, count: 40, failed: 2 } }).doctor.state, 'failing')
  for (const d of [undefined, { ok: false }, { ok: true, count: 0, failed: 0 }, { ok: true, count: 40 }]) assert.equal(of({ doctor: d }).doctor.state, 'unknown', JSON.stringify(d))
  assert.equal(of({ canary: { ok: true, count: 24, guardFalse: 1 } }).guards.state, 'failing')
  assert.equal(of({ doctor: { ok: true, count: 1, failed: 0 } }, iso(-60 * 30)).doctor.stale, true)
  assert.equal(healthFrom({}, NOW).doctor.state, 'unknown')
})

// ---- the page's words -------------------------------------------------------
test('the page has a word for every status, and only the checked one is green', () => {
  const src = readFileSync(join(ROOT, 'src', 'board', 'hub.js'), 'utf8')
  const table = src.slice(src.indexOf('const STATUS = {'), src.indexOf('const SOURCE = {'))
  for (const s of STATUSES) assert.match(table, new RegExp(`\\b${s}: \\[`), s)
  assert.deepEqual([...table.matchAll(/(\w+): \['[^']*', 'ok'\]/g)].map((m) => m[1]), ['verified'])
  assert.ok(all({ needs: [], active: [], recent: [] }).length === 0)
})
