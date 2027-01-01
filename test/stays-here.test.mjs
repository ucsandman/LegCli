// "Commands here stay on this machine" is one answer for a whole project, given
// while a person is at the board. It settles what Leg cannot judge and nothing
// else: a change Leg knows, a record it cannot read and a step that was given
// the network still wait. Fake agents and throwaway homes only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { initRepo, makeHome } from './helpers.mjs'

const HOME = makeHome()
process.env.LEG_HOME = HOME
process.env.BATON_HOME = HOME
process.env.LEG_QUIET = '1'
process.env.LEG_POLL_MS = '100'
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'claude-home-'))

const { lookFirst } = await import('../src/outside.mjs')
const { createCard } = await import('../src/cards.mjs')
const { humanAction, runCard } = await import('../src/orchestrator.mjs')
const { ledgerUpdate, readCard, readEvents, readRuns } = await import('../src/store.mjs')
const { createSession, newSessionId, updateSession } = await import('../src/sessions.mjs')
const { preferencesFile, readPreferences, staysHere, writePreferences } = await import('../src/preferences.mjs')
const { StaleApproval, answerStays } = await import('../src/hub/inbox.mjs')
const { legEvents } = await import('../src/hub/adapters/leg.mjs')
const { createScheduler } = await import('../src/scheduler.mjs')

const WES = { type: 'human', id: 'wes' }
const build = (...chain) => [{ name: 'build', kind: 'agent', chain }]
const cmd = (command, extra = {}) => ({ type: 'command_execution', command, status: 'completed', exit_code: 0, ...extra })
const ran = (commands, then = 'limit', extra = {}) => ({ adapter: 'fake-codex', fakeMode: 'calls', fakeContent: JSON.stringify({ items: commands.map((c) => cmd(c)), then }), ...extra })
const NEXT = { adapter: 'fake-claude' }
let n = 0
async function card(repo, pipeline, flags = {}) {
  const slug = `s${++n}`
  return (await createCard({ task: slug, repo, slug, chain: 'fake-claude', pipeline, leases: [`docs/${slug}.md`], queue: true, ...flags })).card_id
}
async function paused(repo, ...commands) {
  const id = await card(repo, build(ran(commands), NEXT))
  assert.equal((await runCard(id)).status, 'paused')
  return id
}
const launched = (id) => readRuns(id).length
const say = (repo, stays = true) => writePreferences({ stays_here: { repo, stays } })
const rowOf = async (id) => (await legEvents({ sessions: [], cards: [readCard(id)], landings: [], now: Date.now() }))[0]

test('a project whose commands stay here carries on by itself, after a usage limit and after a failed test', async () => {
  const repo = initRepo('stays-')
  const red = [...build(ran(['node sync.js'], 'success')), { name: 'test', kind: 'test' }]
  const fails = { test_command: 'node -e "process.exit(1)"' }
  const before = await card(repo, red, fails)
  assert.equal((await runCard(before)).status, 'paused', 'nobody has said so yet')
  assert.equal(launched(before), 1)
  await paused(repo, 'npm test', 'node sync.js')
  say(repo)
  const limit = await card(repo, build(ran(['npm test', 'node sync.js']), NEXT))
  assert.equal((await runCard(limit)).status, 'done')
  assert.equal(launched(limit), 2)
  const again = await card(repo, red, fails)
  assert.notEqual((await runCard(again)).status, 'paused')
  assert.ok(launched(again) > 1, 'an agent was sent back to fix the test')
})

test('it is one project\'s answer, and taking it back makes Leg ask again', async () => {
  const [repo, other] = [initRepo('stays-a-'), initRepo('stays-b-')]
  say(repo)
  assert.deepEqual([staysHere(repo), staysHere(other), staysHere(null)], [true, false, false])
  assert.equal(staysHere(join(repo, 'docs', '..')), true, 'the same folder, spelled another way')
  await paused(other, 'node sync.js')
  say(repo, false)
  assert.equal(staysHere(repo), false)
  await paused(repo, 'node sync.js')
})

test('it does not cover a change Leg knows, or a step that was given the network', async () => {
  const repo = initRepo('stays-')
  say(repo)
  for (const first of [ran(['gh pr create --title x']), ran(['node sync.js', 'gh pr create --title x']), ran(['node sync.js'], 'limit', { network: true })]) {
    const id = await card(repo, build(first, NEXT))
    assert.equal((await runCard(id)).status, 'paused')
    assert.equal(launched(id), 1)
  }
})

test('it does not stand in for a record Leg cannot read, or only read a part of', () => {
  const repo = initRepo('stays-')
  say(repo)
  const at = { card_id: 'card-x', station: 'build', leg: 0, repo, pipeline: build({ adapter: 'claude' }) }
  const run = (k) => ({ run: k, adapter: 'claude', session_id: `f0000000-0000-4000-8000-00000000000${k}`, outcome: 'limit', station: 'build' })
  const dir = join(process.env.CLAUDE_CONFIG_DIR, 'projects', 'C--somewhere')
  mkdirSync(dir, { recursive: true })
  const use = JSON.stringify({ type: 'assistant', timestamp: '2026-12-31T10:00:00Z', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'node sync.js' } }] } })
  writeFileSync(join(dir, `${run(2).session_id}.jsonl`), `${use}\n`)
  writeFileSync(join(dir, `${run(3).session_id}.jsonl`), `${use}\n{"type":"assistant","message":{"content":[{"type":"tool_use","id":"b","na`)
  assert.equal(lookFirst(at, { runs: [run(1)] }).length, 1, 'no record')
  assert.equal(lookFirst(at, { runs: [run(2)] }).length, 0, 'the whole record, with only a command of their own in it')
  assert.equal(lookFirst(at, { runs: [run(3)] }).length, 1, 'a line of it was cut off')
})

test('a card made from a terminal is settled by it too, and only for what Leg cannot judge', async () => {
  const repo = initRepo('stays-')
  const from = async (command) => {
    const file = join(HOME, `t${++n}.jsonl`)
    const at = new Date().toISOString()
    writeFileSync(file, [{ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command } }] } },
      { type: 'user', timestamp: at, message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'Exit code 1', is_error: true }] } }].map((l) => `${JSON.stringify(l)}\n`).join(''))
    const sid = newSessionId('claude')
    createSession({ id: sid, agent: 'claude', account: 'default', cwd: repo, repo, branch: 'main', argv: [], chain: [], worktree: null, owner: 'wes' })
    updateSession(sid, { transcript_path: file, status: 'ended', leg_started_at: new Date(Date.now() - 60000).toISOString() })
    const id = await card(repo, build(NEXT))
    ledgerUpdate(id, { patch: { lineage: { from: sid } } })
    return readCard(id)
  }
  const [own, known] = [await from('node sync.js'), await from('gh pr create')]
  assert.deepEqual([lookFirst(own).length, lookFirst(known).length], [1, 1])
  say(repo)
  assert.deepEqual([lookFirst(own).length, lookFirst(known).length], [0, 1])
})

test('the inbox offers it only for a question it would settle, and one answer carries on every card that waits for it', async () => {
  const [repo, other] = [initRepo('stays-'), initRepo('stays-')]
  const first = await paused(repo, 'node sync.js')
  const second = await paused(repo, 'node tools/gen.js')
  const writes = await paused(repo, 'gh pr create --title x')
  const elsewhere = await paused(other, 'node sync.js')
  const stopped = await paused(repo, 'node sync.js')
  ledgerUpdate(stopped, { status: 'running' })
  humanAction(stopped, 'pause', {}, WES)
  const theirs = initRepo('stays-')
  const quiet = await paused(theirs, 'node sync.js')
  say(theirs)
  const [row, known] = [await rowOf(first), await rowOf(writes)]
  assert.equal(row.action.stays, true)
  assert.ok(!known.action.stays)
  await assert.rejects(answerStays(known.id, known.action.revision, WES), StaleApproval, 'a pull request does not stay here')
  await assert.rejects(answerStays(row.id, 'another revision', WES), StaleApproval)
  await assert.rejects(answerStays('dashclaw:act_1', row.action.revision, WES), StaleApproval)
  assert.equal(staysHere(repo), false, 'a refusal changes nothing')
  await answerStays(row.id, row.action.revision, WES)
  assert.equal(staysHere(repo), true)
  assert.deepEqual([first, second, writes, elsewhere, stopped, quiet].map((id) => readCard(id).status), ['queued', 'queued', 'paused', 'paused', 'paused', 'paused'])
  assert.ok(readEvents(first).some((e) => e.actor?.id === 'wes' && /stay on this machine/.test(e.summary)), 'who said it is written down')
  await assert.rejects(answerStays(row.id, row.action.revision, WES), StaleApproval, 'a double click is not two answers')
  assert.equal((await runCard(first)).status, 'done')
})

test('what is saved is a folder and a yes or no, and a save about something else keeps it', () => {
  const repo = initRepo('stays-')
  for (const bad of [{ repo: '', stays: true }, { repo: 'relative/path', stays: true }, { repo, stays: 'yes' }, { repo }, [repo], 'x']) assert.throws(() => writePreferences({ stays_here: bad }), TypeError, JSON.stringify(bad))
  const before = readPreferences().stays_here.length
  say(repo)
  say(repo)
  writePreferences({ notify_board: true })
  assert.equal(readPreferences().stays_here.length, before + 1, 'once, however often it is said')
  assert.equal(staysHere(repo), true)
  const was = JSON.parse(readFileSync(preferencesFile(), 'utf8'))
  writeFileSync(preferencesFile(), JSON.stringify({ ...was, stays_here: 'everything' }))
  assert.deepEqual(readPreferences().stays_here, [])
  assert.equal(staysHere(repo), false, 'a file that says something else is not a yes')
})

async function terminal(repo, command, status) {
  const file = join(HOME, `live${++n}.jsonl`)
  writeFileSync(file, `${JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command } }] } })}\n`)
  const sid = newSessionId('claude')
  createSession({ id: sid, agent: 'claude', account: 'default', cwd: repo, repo, branch: 'main', argv: [], chain: [], worktree: null, owner: 'wes' })
  updateSession(sid, { transcript_path: file, status, pid: process.pid, leg_started_at: new Date(Date.now() - 60000).toISOString() })
  return sid
}

test('it does not start an agent while the terminal the card came from is still working', async () => {
  const repo = initRepo('stays-')
  const sid = await terminal(repo, 'node sync.js', 'running')
  const id = await card(repo, build(NEXT))
  ledgerUpdate(id, { patch: { lineage: { from: sid } } })
  say(repo)
  assert.equal((await runCard(id)).status, 'paused')
  assert.equal(launched(id), 0)
  assert.ok(!(await rowOf(id)).action?.stays, 'the answer is not offered where it would not settle it')
  const scheduler = createScheduler()
  for (let i = 0; i < 12; i++) await scheduler.tick()
  assert.equal(readCard(id).status, 'paused')
  updateSession(sid, { status: 'ended' })
  for (let i = 0; i < 20 && readCard(id).status === 'paused'; i++) await scheduler.tick()
  assert.notEqual(readCard(id).status, 'paused', 'the terminal ended, and nothing is left to ask')
})

test('a card that a terminal held back when the answer came carries on once that terminal ends', async () => {
  const repo = initRepo('stays-')
  const [first, held, stopped] = [await paused(repo, 'node sync.js'), await paused(repo, 'node sync.js'), await paused(repo, 'node sync.js')]
  const sid = await terminal(repo, 'ls', 'running')
  ledgerUpdate(held, { patch: { terminals: { [sid]: { clear: true, looked: 1, ask: [], done: [], answers: [], unread: [] } } } })
  ledgerUpdate(stopped, { status: 'running' })
  humanAction(stopped, 'pause', {}, WES)
  const row = await rowOf(first)
  await answerStays(row.id, row.action.revision, WES)
  humanAction(first, 'kill', {}, WES)
  assert.equal(readCard(held).status, 'paused')
  assert.match((await rowOf(held)).detail, /carries on .*when .*terminal/i, 'the inbox says what it waits for')
  const scheduler = createScheduler()
  for (let i = 0; i < 12; i++) await scheduler.tick()
  assert.equal(readCard(held).status, 'paused')
  updateSession(sid, { status: 'ended' })
  for (let i = 0; i < 20 && readCard(held).status === 'paused'; i++) await scheduler.tick()
  assert.notEqual(readCard(held).status, 'paused')
  assert.equal(readCard(stopped).status, 'paused', 'a card a person paused stays where they left it')
})
