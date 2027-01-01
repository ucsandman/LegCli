// Project recovery, end to end: 50 synthetic research cards in a throwaway
// ledger, 37 finished, 12 of those checked by Leg, then the process driving
// them is killed. A fresh process that is given the project id and nothing
// else has to say what is finished, what is only claimed, what is stuck, name
// the 13 that are missing, and start the ones that may start.
//
// Every agent here is bin/fake-agent.mjs. No model runs, so this proves what
// the ledger gives a new session, not what a model would do with it.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LEG, makeHome, testEnv, initRepo, git, legSpawn, readCard, events, sleep } from './helpers.mjs'

const home = makeHome()
const env = testEnv(home, { LEG_MAX_CONCURRENT: '8', LEG_MAX_LAND_ATTEMPTS: '1' })
process.env.LEG_HOME = home
const { projectId, eachLimited } = await import('../src/project.mjs')
const { treeOf } = await import('../src/artifact.mjs')

const repo = initRepo('research-')
const project = projectId(repo)
const elsewhere = mkdtempSync(join(tmpdir(), 'fresh-'))
const ghLog = join(elsewhere, 'gh-calls.log')
const ghStub = join(elsewhere, 'gh-stub.mjs')
// the pull request "opens" (one line in the log) and gh never gets to say so;
// asked afterwards whether it is there, the destination cannot be reached
writeFileSync(ghStub, `import { appendFileSync } from 'node:fs'\nconst what = process.argv.slice(2, 4).join(' ')\nappendFileSync(${JSON.stringify(ghLog)}, what + '\\n')\nif (what === 'pr list') process.exit(1)\nsetTimeout(() => {}, 600000)\n`)
const env2 = { ...env, LEG_GH_BIN: ghStub, BATON_GH_BIN: ghStub }

// → { code, out, err }. A fresh process, started away from the repo.
function run(args, { e = env2 } = {}) {
  return new Promise((res) => {
    const c = spawn(process.execPath, [LEG, ...args], { env: e, cwd: elsewhere, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    c.stdout.on('data', (d) => { out += d })
    c.stderr.on('data', (d) => { err += d })
    c.on('exit', (code) => res({ code, out, err }))
  })
}
const show = async () => { const r = await run(['project', 'show', project, '--json']); assert.equal(r.code, 0, r.err); return JSON.parse(r.out) }
const byId = (r) => Object.fromEntries(r.tasks.map((t) => [t.id, t]))
const runsOf = (id) => { const d = join(home, 'cards', id, 'runs'); return existsSync(d) ? readdirSync(d).filter((n) => /^\d+$/.test(n) && existsSync(join(d, n, 'run.json'))).map((n) => JSON.parse(readFileSync(join(d, n, 'run.json'), 'utf8'))) : [] }
const kill = (pid) => { try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ } }
async function until(check, what, ms = 180000) {
  const t0 = Date.now()
  for (;;) {
    const v = check()
    if (v) return v
    if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`)
    await sleep(200)
  }
}

const ids = { checked: [], claimed: [], backlog: [], approval: [], red: [], network: [], cutoff: [], pr: [] }
const check = (n) => `node -e "process.exit(require('fs').readFileSync('research/${n}.md','utf8').trim()==='finding ${n}'?0:1)"`
const build = (...chain) => ({ name: 'build', kind: 'agent', ...(chain.length ? { chain } : {}) })
const TEST = { name: 'test', kind: 'test' }
// one research card: `flags(n)` overrides the plain one-agent card
const add = async (kind, n, flags = () => ({})) => {
  const o = { task: `Research question ${n}`, title: `Question ${n}`, slug: `q${n}`, chain: 'fake', leases: `research/${n}.md`, 'fake-target': `fake=research/${n}.md`, 'fake-content': `fake=finding ${n}`, ...flags(n) }
  const r = await run(['card', 'add', '--repo', repo, ...Object.entries(o).flatMap(([k, v]) => [`--${k}`, typeof v === 'string' ? v : JSON.stringify(v)])])
  assert.equal(r.code, 0, r.err)
  ids[kind].push(r.out.trim())
}
const PLAN = [
  ['checked', 12, (n) => ({ pipeline: [build(), TEST], 'test-command': check(n) })],
  ['claimed', 25],
  ['backlog', 6],
  ['approval', 2, () => ({ chain: 'fake-claude,fake-codex', 'fake-mode': 'fake-claude=limit', approve: 'fake-codex' })],
  ['red', 2, (n) => ({ 'fake-content': 'fake=a wrong finding', pipeline: [build(), TEST], 'test-command': check(n) })],
  ['network', 1, () => ({ pipeline: [build({ adapter: 'fake-claude', network: true, fakeMode: 'sleep' }, { adapter: 'fake-codex' })] })],
  ['cutoff', 1, (n) => ({ pipeline: [build({ adapter: 'fake-claude', fakeMode: 'sleep' }, { adapter: 'fake-codex', fakeTarget: `research/${n}.md` })] })],
  ['pr', 1, () => ({ pipeline: [build(), { name: 'land', kind: 'land' }], 'land-mode': 'pr' })],
]

let first // what a fresh process reads right after the crash
before(async () => {
  const plan = PLAN.flatMap(([kind, many, flags]) => Array.from({ length: many }, () => [kind, flags]))
  assert.equal(plan.length, 50)
  await eachLimited(plan.map(([kind, flags], i) => [kind, String(i + 1).padStart(2, '0'), flags]), (a) => add(...a), 6)
  // most of the first session's work, each card driven by a process of its own
  await eachLimited([...ids.checked, ...ids.claimed, ...ids.approval, ...ids.red], (id) => run(['card', 'run', id]), 6)
  await eachLimited([...ids.network, ...ids.cutoff], (id) => run(['card', 'queue', id]))

  // and the three it is still on when it dies
  const driver = legSpawn(['scheduler', 'start', '--interval-ms', '200'], env2)
  let said = ''
  driver.stdout.on('data', (d) => { said += d })
  driver.stderr.on('data', (d) => { said += d })
  const status = (id) => readCard(home, id).status
  try {
    await until(() => [...ids.checked, ...ids.claimed].every((id) => status(id) === 'done') && ids.approval.every((id) => status(id) === 'needs_approval')
      && ids.red.every((id) => status(id) === 'failed') && [...ids.network, ...ids.cutoff].every((id) => runsOf(id)[0]?.agent_pid), 'the first session to finish 37 cards', 60000)
    // last, because a pull request in flight holds that whole process
    await run(['card', 'queue', ids.pr[0]])
    await until(() => existsSync(ghLog), 'the pull request attempt', 60000)
  } catch (err) { throw new Error(`${err.message}\n${said.slice(-1500)}\n${JSON.stringify(Object.fromEntries(Object.entries(ids).map(([k, v]) => [k, v.map(status)])))}`) }
  // the machine goes down: the driver, both supervisors and both agents
  const pids = [driver.pid, ...[...ids.network, ...ids.cutoff].flatMap((id) => { const r = runsOf(id)[0]; return [r.supervisor_pid, r.agent_pid] })]
  pids.forEach(kill)
  // a killed process can take a while to be gone, and until then its work still counts as running
  await until(() => pids.every((pid) => { try { process.kill(pid, 0); return false } catch (err) { return err.code === 'ESRCH' } }), 'the killed processes to be gone', 30000)
  first = await show()
}, { timeout: 300000 })

test('from the project id alone: 37 finished, 12 of them checked, and exactly the 13 missing cards', () => {
  assert.equal(first.total, 50)
  assert.deepEqual(first.counts, { verified: 12, unverified: 25, running: 0, claimable: 7, approval: 2, paused: 0, failed: 2, uncertain: 2, cancelled: 0 })
  const missing = [...ids.backlog, ...ids.approval, ...ids.red, ...ids.network, ...ids.cutoff, ...ids.pr]
  assert.equal(missing.length, 13)
  assert.deepEqual([...first.missing].sort(), missing.sort())
  assert.deepEqual([...first.claimable].sort(), [...ids.backlog, ...ids.cutoff].sort())
  const t = byId(first)
  assert.ok(ids.checked.every((id) => t[id].state === 'verified'))
  assert.match(t[ids.claimed[0]].why, /The agent says it is done\. Leg ran no check/)
  assert.match(t[ids.network[0]].why, /network access and did not finish/)
  assert.match(t[ids.pr[0]].why, /pull request was cut off/)
})

const wt = (id) => readCard(home, id).worktree

test('a changed file takes its card out of checked; the same content committed does not', async () => {
  const [changed, committed] = ids.checked
  const file = join(wt(changed), readCard(home, changed).leases[0])
  const tree = await treeOf(wt(committed))
  git(wt(committed), ['add', '-A', 'research'])
  git(wt(committed), ['commit', '-q', '-m', 'same content'])
  assert.equal(await treeOf(wt(committed)), tree, 'a commit of the same files is the same artifact')
  writeFileSync(file, 'edited after the check\n')
  const r = await show()
  const t = byId(r)
  assert.equal(r.counts.verified, 11)
  assert.equal(t[changed].state, 'unverified')
  assert.equal(t[changed].changed, true)
  assert.match(t[changed].why, /changed since, so that check no longer counts/)
  assert.equal(t[committed].state, 'verified')
  assert.equal(r.missing.length, 13, 'it is finished work that needs a new check, not missing work')
})

test('two processes claiming one card at the same moment launch one agent', async () => {
  const id = ids.backlog[0]
  await Promise.all([run(['card', 'run', id]), run(['card', 'run', id]), run(['card', 'run', id])])
  await until(() => readCard(home, id).status === 'done', 'the claimed card to finish', 30000)
  assert.equal(runsOf(id).length, 1)
  assert.equal(events(home, id).filter((e) => e.type === 'done').length, 1)
})

test('resume: two sessions at once start each claimable card once, and only those', async () => {
  const two = await Promise.all([run(['project', 'resume', project, '--max', '4']), run(['project', 'resume', project, '--max', '4'])])
  const mine = [...ids.backlog, ...ids.cutoff]
  await until(() => mine.every((id) => readCard(home, id).status === 'done'), `the claimable cards to finish: ${JSON.stringify(two)}`, 90000)
  assert.ok(two.some((r) => r.code === 0), JSON.stringify(two))
  for (const id of ids.backlog) assert.equal(runsOf(id).length, 1, `${id} ran once`)
  // the cut-off card: its dead run is closed and the next agent carries on
  const cut = runsOf(ids.cutoff[0])
  assert.deepEqual(cut.map((r) => [r.adapter, r.outcome ?? r.status]), [['fake-claude', 'orphaned'], ['fake-codex', 'completed']])

  const r = await show()
  assert.deepEqual(r.claimable, [])
  assert.equal(r.missing.length, 6)
  assert.equal(r.counts.unverified, 25 + 1 + 7, 'resumed cards had no check, and none is called checked')
})

test('a withheld approval, a failed check and both uncertain effects are left where they were', async () => {
  for (const id of ids.approval) {
    assert.equal(readCard(home, id).status, 'needs_approval')
    assert.equal(runsOf(id).length, 1)
    assert.equal(events(home, id).filter((e) => e.type === 'approved').length, 0)
  }
  for (const id of ids.red) {
    assert.equal(readCard(home, id).status, 'failed')
    assert.equal(runsOf(id).length, 1)
  }
  // the board's own scheduler is not scoped to claimable cards, and it picks
  // both uncertain ones up: it has to stop at a person, not repeat them
  const s = await run(['scheduler', 'start', '--ticks', '8', '--interval-ms', '250'])
  assert.equal(s.code, 0, s.err)
  const [net, pr] = [ids.network[0], ids.pr[0]]
  assert.equal(readCard(home, net).status, 'paused')
  assert.equal(runsOf(net).length, 1, 'no second agent was given network access')
  assert.equal(readCard(home, pr).status, 'waiting_human')
  assert.ok(events(home, pr).some((e) => e.type === 'approval_needed' && /may already be open/.test(e.summary)))
  assert.equal(readFileSync(ghLog, 'utf8'), 'pr create\npr list\n', 'one was opened, ever; the rest was a look that got no answer')
  const t = byId(await show())
  assert.equal(t[net].state, 'uncertain')
  assert.equal(t[pr].state, 'uncertain')
})

test('asking again starts nothing: a finished card is not run, or finished, twice', async () => {
  const before = Object.fromEntries(first.tasks.map((t) => [t.id, runsOf(t.id).length]))
  const again = await run(['project', 'resume', project])
  assert.equal(again.code, 0, again.err)
  assert.match(again.out, /Nothing to start/)
  const rerun = await run(['card', 'run', ids.claimed[0]])
  assert.equal(rerun.code, 0)
  for (const t of first.tasks) assert.equal(runsOf(t.id).length, before[t.id])
  for (const id of [...ids.checked, ...ids.claimed, ...ids.backlog, ...ids.cutoff]) assert.equal(events(home, id).filter((e) => e.type === 'done').length, 1, id)
})

test('a driver whose claim was taken over applies nothing; the new one applies the verdict once', async () => {
  const id = (await run(['card', 'add', '--repo', repo, '--task', 'fenced', '--slug', 'fenced', '--chain', 'fake', '--leases', 'research/fenced.md'])).out.trim()
  const old = run(['card', 'run', id], { e: { ...env2, FAKE_DELAY_MS: '2500' } })
  await until(() => runsOf(id)[0]?.agent_pid && readCard(home, id).status === 'running', 'the leg to start', 30000)
  // another live process now holds the claim (this one stands in for it)
  const lock = join(home, 'cards', id, 'driver.lock')
  const mine = JSON.parse(readFileSync(lock, 'utf8'))
  writeFileSync(lock, JSON.stringify({ ...mine, pid: process.pid, token: 'the-new-holder' }))
  assert.notEqual((await old).code, 0)
  assert.equal(readCard(home, id).status, 'running', 'the old driver saw the run finish and did not apply it')
  assert.equal(runsOf(id)[0].outcome, 'completed')
  assert.equal(runsOf(id)[0].settled_at, undefined)
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).token, 'the-new-holder', 'and it did not release a claim it no longer holds')
  // that holder dies; whoever comes next finds a claim naming a dead process
  writeFileSync(lock, JSON.stringify({ ...mine, pid: 2 ** 30, token: 'a-dead-holder' }))
  const next = await run(['card', 'run', id])
  assert.equal(next.code, 0, next.err)
  assert.equal(runsOf(id).length, 1, 'the finished run was taken up, not repeated')
  assert.equal(events(home, id).filter((e) => e.type === 'done').length, 1)
})

test('an id nobody has is refused with the ids that exist', async () => {
  mkdirSync(elsewhere, { recursive: true })
  const r = await run(['project', 'show', 'nothing-00000000'])
  assert.equal(r.code, 3)
  assert.ok(r.err.includes(project))
})
