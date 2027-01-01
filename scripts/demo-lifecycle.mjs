// The whole path of a piece of work, on demo data: an agent hits its usage
// limit, the next one needs an approval, the approval goes through the inbox,
// Leg runs the tests, and only then does anything read as checked. Beside it, a
// card whose tests fail and a card nobody checked.
//
//   node scripts/demo-lifecycle.mjs [--port 4863] [--window] [--once]
//
// Every agent is bin/fake-agent.mjs, every other system is a stub on this
// machine, and everything lives in one temp folder. No model, account, key or
// real project is touched. demo.json in that folder is what makes every page
// say "Demo data".
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createSocket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const MIN = 60000
const iso = (ms) => new Date(ms).toISOString()
const sha = (c) => c.repeat(40)
const json = (file, v) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(v, null, 2) + '\n') }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })

// Only what a child needs to start: no key of yours reaches a demo process,
// and its user folder is an empty one, or the board's History would list your
// own conversations under a banner that says everything is made up.
function cleanEnv(home, extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/(_KEY|_TOKEN|_SECRET|_PASSWORD)$/i.test(k) && !/^(LEG|BATON|DASHCLAW|FAKE)_/.test(k) && !/^(CLAUDE_CONFIG_DIR|CODEX_HOME|GROK_HOME|COPILOT_HOME|GEMINI_CONFIG_DIR)$/.test(k)))
  const user = join(home, 'demo', 'user')
  mkdirSync(user, { recursive: true })
  return { ...env, HOME: user, USERPROFILE: user, LEG_HOME: home, LEG_HARNESS_HOME: home, LEG_NO_USAGE_POLL: '1', LEG_TRUST: 'never', LEG_QUIET: '1', LEG_POLL_MS: '100', LEG_MAX_LAND_ATTEMPTS: '1', LEG_MAX_CONCURRENT: '3', ...extra }
}

const freePort = () => new Promise((res, rej) => { const s = createSocket(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)) }) })

function makeRepo(home, name, files) {
  const repo = join(home, 'demo', name)
  mkdirSync(repo, { recursive: true })
  for (const [f, text] of Object.entries(files)) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), text) }
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'demo@example.com')
  git(repo, 'config', 'user.name', 'Demo')
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'start')
  return repo
}

// Three handoffs in agent-comms' own log format: one waiting, one whose
// evidence holds, one that says done and does not.
function seedHandoffs(home, now) {
  const team = join(home, 'demo', 'agent-comms', 'team')
  mkdirSync(join(team, 'tasks'), { recursive: true })
  writeFileSync(join(team, 'PROTOCOL.md'), '# Demo protocol\n')
  const log = (task, entries) => entries.forEach((e, i) => json(join(team, 'tasks', task, 'handoff-log', `${String(i + 1).padStart(6, '0')}.json`), e))
  const envelope = (instruction, over = {}) => ({ version: 1, from: 'scout', to: 'codex', instruction, repo: { path: '/demo/billing-api', access: 'write', paths: ['src'], base: sha('a') }, verify: ['npm test'], requires: {}, lease_minutes: 30, expires_at: iso(now + 90 * MIN), ...over })
  const done = (env, n, tests) => [
    { type: 'requested', at: iso(now - 80 * MIN), envelope: env, envelope_sha: sha('e') },
    { type: 'submitted', at: iso(now - 79 * MIN), action_id: `act_demo_${n}` },
    { type: 'approved', at: iso(now - 70 * MIN), approved_by: 'usr_demo', action_id: `act_demo_${n}` },
    { type: 'dispatching', at: iso(now - 69 * MIN) }, { type: 'delivered', at: iso(now - 69 * MIN) },
    { type: 'claimed', at: iso(now - 68 * MIN), by: 'codex', lease_until: iso(now - 38 * MIN) },
    { type: 'completed', at: iso(now - 45 * MIN), by: 'codex', summary: 'Three files changed.', evidence: { commit: sha('b'), baseline: sha('a'), changed_files_total: 3, tests, checked_by_ledger: ['commit', 'changed_files'] } },
  ]
  log('hnd-scout-retry-webhooks', [
    { type: 'requested', at: iso(now - 12 * MIN), envelope: envelope('Retry failed webhooks with a backoff'), envelope_sha: sha('c') },
    { type: 'submitted', at: iso(now - 11 * MIN), action_id: 'act_demo_1' },
  ])
  log('hnd-scout-tidy-logs', done(envelope('Remove the debug logging from checkout'), 2, [{ command: 'npm test', exit_code: 0, summary: 'ok' }]))
  log('hnd-scout-fix-rounding', done(envelope('Fix the rounding in invoice totals'), 3, [{ command: 'npm test', exit_code: 1, summary: '2 failed' }]))
  return team
}

// A DashClaw that holds two requests: the waiting handoff's own, and one more.
async function stubDashclaw(now) {
  const row = (action_id, over) => ({ action_id, status: 'pending_approval', created_at: iso(now - 11 * MIN), approval_expires_at: iso(now + 49 * MIN), risk_score: 60, ...over })
  const actions = [
    row('act_demo_1', { agent_id: 'codex', action_type: 'agent.handoff', declared_goal: 'Retry failed webhooks with a backoff', idempotency_key: `handoff:hnd-scout-retry-webhooks:${sha('c')}` }),
    row('act_demo_9', { agent_id: 'claude-code', action_type: 'database.migrate', declared_goal: 'Add an index to the invoices table', approval_expires_at: iso(now + 14 * MIN), risk_score: 80 }),
  ]
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/api/actions')) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ actions, total: actions.length })) }
    res.writeHead(200, { 'Content-Type': 'text/plain' })
    return res.end('Demo data. This stands in for the DashClaw approvals page, where you would decide.\n')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, url: `http://127.0.0.1:${server.address().port}` }
}

function seedHealth(home, now) {
  const agnostic = join(home, 'demo', 'agnostic-ai')
  const at = (n) => iso(now - n * MIN)
  mkdirSync(join(agnostic, 'engine', 'doctor'), { recursive: true })
  json(join(agnostic, 'package.json'), { version: '2.0.0' })
  json(join(agnostic, 'storage', 'harness-report.json'), { appliedAt: at(300), bundle: { components: { rules: 1, hooks: 12, skills: 30, agents: 4 } }, targets: { a: { name: 'Claude Code', installed: true, status: 'source' }, b: { name: 'Codex', installed: true, status: 'synced' }, c: { name: 'Grok', installed: true, status: 'stale' } } })
  json(join(agnostic, 'storage', 'prune-report.json'), { status: 'OK' })
  json(join(agnostic, 'storage', 'distill-digest.json'), { date: at(200), stats: { activeCorePrinciples: 4, principlesCeiling: 5, candidatesTotal: 31, candidateRulesCount: 2 } })
  const digest = join(home, 'demo', 'harness-digest.json')
  json(digest, { ts: at(180), sources: { doctor: { ok: true, count: 41, failed: 1 }, canary: { ok: true, count: 24, guardFalse: 0 } }, red: [{ text: 'Grok has not been synced since the last change.' }] })
  const declick = join(home, 'demo', 'declick')
  for (const [name, verbs, bad] of [['github', ['issues', 'pulls', 'search']], ['docs', ['lookup'], 'lookup']]) {
    json(join(declick, name, 'manifest.json'), { manifestVersion: 1, name, engine: 'cli', verbs: verbs.map((v) => ({ name: v })) })
    if (bad) json(join(declick, name, 'last-error.json'), { verb: bad, exit: 1, at: at(30) })
  }
  return { agnostic: { path: agnostic, digest }, declick: { path: declick } }
}

// Two made-up terminals that changed the same file in different worktrees.
// This process stands in for their runner, so they read as live while it runs.
async function seedTerminals(repo) {
  const { createSession, newSessionId, updateSession } = await import('../src/sessions.mjs')
  const start = (agent, o, patch) => {
    const id = newSessionId(agent)
    createSession({ id, agent, cwd: repo, repo, branch: 'main', ...o })
    updateSession(id, { status: 'running', ...patch })
    return id
  }
  const side = join(dirname(repo), 'billing-api-totals')
  git(repo, 'worktree', 'add', '-q', '-b', 'leg/totals', side)
  return [
    start('claude', { model: 'opus' }, { task: 'Split the invoice module', turns: 6, files_touched: ['src/invoice.js', 'src/tax.js'], waiting: { type: 'permission_prompt', message: 'Bash(npm test)', since: iso(Date.now() - 4 * MIN) } }),
    start('codex', { model: 'gpt-5-codex', worktree: { path: side, branch: 'leg/totals' } }, { task: 'Round invoice totals to cents', turns: 3, files_touched: ['src/invoice.js'], ahead: 1 }),
  ]
}

// Runs the lifecycle and returns what happened, with the board still up.
export async function runLifecycle({ home = realpathSync(mkdtempSync(join(tmpdir(), 'leg-demo-'))), port = null, log = () => {} } = {}) {
  const now = Date.now()
  json(join(home, 'demo.json'), { demo: true, made_by: 'scripts/demo-lifecycle.mjs', at: iso(now) })
  process.env.LEG_HOME = home
  const check = { 'package.json': '{ "name": "demo", "private": true }\n', 'check.mjs': "import { existsSync, readFileSync } from 'node:fs'\nconst f = process.argv[2]\nif (!existsSync(f) || existsSync('test/broken.test.mjs')) { console.error('check failed: ' + f); process.exit(1) }\nconsole.log('ok: ' + readFileSync(f, 'utf8').trim())\n" }
  const shop = makeRepo(home, 'storefront', { 'README.md': '# Demo storefront\n', ...check })
  const billing = makeRepo(home, 'billing-api', { 'README.md': '# Demo billing\n', 'src/invoice.js': '// demo\n', 'src/tax.js': '// demo\n' })
  const dash = await stubDashclaw(now)
  json(join(home, 'hub.json'), { version: 1, sources: { dashclaw: { url: dash.url }, 'agent-comms': { path: seedHandoffs(home, now) }, ...seedHealth(home, now) } })
  const terminals = await seedTerminals(billing)

  port ??= await freePort()
  const url = `http://127.0.0.1:${port}`
  const board = spawn(process.execPath, [join(ROOT, 'src', 'server.mjs')], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], env: cleanEnv(home, { LEG_PORT: String(port), LEG_BIND: '127.0.0.1', LEG_HUB_DASHCLAW_KEY: 'demo' }) })
  let said = ''
  board.stderr.on('data', (d) => { said = (said + d).slice(-2000) })
  const stop = async () => { dash.server.closeAllConnections(); dash.server.close(); if (board.exitCode === null) { board.kill(); await new Promise((r) => board.on('exit', r)) } }
  const api = async (path, body) => {
    const r = await fetch(url + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
    return { status: r.status, body: await r.json() }
  }
  const until = async (what, fn, ms = 60000) => {
    for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(250)) { const v = await fn().catch(() => null); if (v) return v }
    throw new Error(`demo: timed out waiting for ${what}\n${said}`)
  }
  const inbox = async () => (await api('/api/inbox?fresh=1')).body
  const rowOf = async (id) => { const d = await inbox(); return [...d.needs, ...d.active, ...d.recent].find((e) => e.id === `leg:card:${id}`) }

  try {
    await until('the board', async () => (await api('/api/health')).status === 200)
    const add = async (o) => { const r = await api('/api/cards', { repo: shop, chain: 'fake-claude,fake-codex', queue: true, ...o }); if (r.status !== 201) throw new Error(JSON.stringify(r.body)); return r.body.card.card_id }
    const pipeline = [{ name: 'build', kind: 'agent' }, { name: 'test', kind: 'test' }]
    const limited = (file, title, slug) => ({ title, task: title, slug, pipeline, leases: file, testCommand: `node check.mjs ${file}`, fakeMode: { 'fake-claude': 'limit' }, fakeTarget: { 'fake-codex': file }, approve: 'fake-codex' })
    log('Five cards start. Three of their agents will hit a usage limit.')
    const ids = {
      verified: await add(limited('src/search.txt', 'Add search to the storefront', 'search')),
      failed: await add({ title: 'Speed up the product list', task: 'Speed up the product list', slug: 'speed', pipeline, chain: 'fake-codex', leases: 'src/list.txt,test/**', testCommand: 'node check.mjs src/list.txt', fakeMode: { 'fake-codex': 'break-test' }, fakeTarget: { 'fake-codex': 'src/list.txt' } }),
      unchecked: await add({ title: 'Rewrite the returns page', task: 'Rewrite the returns page', slug: 'returns', chain: 'fake-codex', leases: 'docs/returns.txt', fakeTarget: { 'fake-codex': 'docs/returns.txt' } }),
      waiting: await add(limited('src/wishlist.txt', 'Add a wishlist', 'wishlist')),
      // the limit comes while its release command is still out
      outside: await add({ title: 'Publish the 1.4 release', task: 'Publish the 1.4 release', slug: 'release', chain: 'fake-codex,fake-claude', leases: 'docs/release.txt', fakeMode: { 'fake-codex': 'calls' },
        fakeContent: { 'fake-codex': JSON.stringify({ items: [{ type: 'command_execution', command: 'node check.mjs docs/release.txt' }, { type: 'command_execution', command: 'gh release create v1.4.0', status: 'in_progress' }], then: 'limit' }) } }),
    }
    const asked = await until('the approval', async () => { const r = await rowOf(ids.verified); return r?.action ? r : null })
    log(`Claude hit its limit. Its work is bundled, and Codex waits for an approval: ${asked.action.what}`)

    // somebody else's view of the card is not what this one approves
    const refused = await api('/api/inbox/approve', { id: asked.id, revision: '0'.repeat(16) })
    log(`An approval for a different version of the card is refused (${refused.status}).`)
    const approved = await api('/api/inbox/approve', { id: asked.id, revision: asked.action.revision })
    if (approved.status !== 200) throw new Error(JSON.stringify(approved.body))
    log('You approve exactly what was on screen. Codex carries on from the bundle.')
    const verified = await until('the check', async () => { const r = await rowOf(ids.verified); return r?.status === 'verified' ? r : null })
    log(`Leg ran the tests itself after Codex stopped: ${verified.detail}`)
    const failed = await until('the failure', async () => { const r = await rowOf(ids.failed); return r?.status === 'failed' ? r : null })
    log(`The other card says done, and its tests say no: ${failed.detail}`)
    const unchecked = await until('the unchecked card', async () => { const r = await rowOf(ids.unchecked); return r?.status === 'completed' ? r : null })
    log(`A card with no test stays "completed, not checked": ${unchecked.detail}`)
    await until('the second approval', async () => { const r = await rowOf(ids.waiting); return r?.action ? r : null })
    const outside = await until('the question', async () => { const r = await rowOf(ids.outside); return r?.action?.type === 'found' ? r : null })
    log(`Codex hit its limit in the middle of a release, so nobody takes over until you say what is there: ${outside.detail}`)
    log('One approval and one question are left for you.')
    return { home, url, ids, terminals, asked, refused, rows: { verified, failed, unchecked, outside }, inbox, api, stop }
  } catch (err) { await stop(); throw err }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? null : process.argv[i + 1] ?? true }
  const say = (s) => process.stdout.write(`${s}\n`)
  let n = 0
  const r = await runLifecycle({ port: Number(arg('port')) || 4863, log: (s) => say(`${++n}. ${s}`) })
  let w = null
  const end = async () => {
    // its own window has the folder open, and nothing in it is worth keeping
    if (w?.pid) { try { process.kill(w.pid) } catch { /* closed already */ } }
    await r.stop()
    try { rmSync(r.home, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }) } catch { say(`Something still has the demo's folder open. Delete it yourself later: ${r.home}`) }
    process.exit(0)
  }
  if (process.argv.includes('--once')) await end()
  say(`\nDemo board: ${r.url}/inbox   (also /projects and /health). Ctrl-C stops it and deletes its folder.`)
  process.on('SIGINT', end)
  process.on('SIGTERM', end)
  if (process.argv.includes('--window')) {
    const { desktop } = await import('../src/desktop.mjs')
    w = await desktop({ page: 'inbox', out: say, board: async () => ({ url: r.url }) })
    if (!w.ok) say(w.error)
  }
}
