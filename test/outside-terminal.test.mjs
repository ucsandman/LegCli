// The same rule in a terminal: `leg claude` reaches its limit, or somebody
// presses Hand off now, while a command that changes something outside has no
// confirmed result. The next agent is not started until a person says what is
// there. Stub agents that leave the record a real one leaves; no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT, asUser, batonSpawn, initRepo, makeHome, sleep, testEnv } from './helpers.mjs'

const HOME = makeHome()
process.env.LEG_HOME = HOME
process.env.BATON_HOME = HOME
process.env.LEG_QUIET = '1'
process.env.LEG_POLL_MS = '100'
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'claude-home-'))

const { canonPath } = await import('../src/fsx.mjs')
const { createSession, listSessions, newSessionId, readSession, requestControl, updateSession } = await import('../src/sessions.mjs')
const { legEvents } = await import('../src/hub/adapters/leg.mjs')
const { StaleApproval, answerFound } = await import('../src/hub/inbox.mjs')
const { createCard } = await import('../src/cards.mjs')
const { runCard, humanAction } = await import('../src/orchestrator.mjs')
const { cardDir, ledgerUpdate, readCard, readRuns } = await import('../src/store.mjs')
const { lookFirst, recordFound, terminalOutside } = await import('../src/outside.mjs')
const { clearLimited } = await import('../src/usage.mjs')

const WES = { type: 'human', id: 'wes' }
const SEEN = { happened: 'yes', evidence: 'https://example.invalid/pull/7 is open' }
const STUBS = mkdtempSync(join(tmpdir(), 'outside-stubs-'))
const HOOK = join(ROOT, 'src', 'hook.mjs')
writeFileSync(join(STUBS, 'claude.mjs'), `import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
const S = await import(${JSON.stringify(`file:///${join(ROOT, 'src', 'sessions.mjs').replace(/\\/g, '/')}`)})
const sid = process.env.LEG_SESSION
const dir = process.env.STUB_DIR
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const hook = (o) => spawnSync(process.execPath, [${JSON.stringify(HOOK)}, 'claude-hook', '--session', sid], { input: JSON.stringify({ session_id: 'stub-cs', ...o }), encoding: 'utf8', env: process.env })
const transcript = join(dir, 'transcript.jsonl')
if (process.env.STUB_RECORD) { writeFileSync(transcript, process.env.STUB_RECORD); hook({ hook_event_name: 'SessionStart', transcript_path: transcript, source: 'startup' }) }
for (let i = 0; i < 200 && !(S.readSession(sid)?.agent === 'claude' && S.readSession(sid)?.pid); i++) await sleep(50)
S.updateSession(sid, { turns: 3 })
writeFileSync(join(dir, 'claude-ready'), '')
if (process.env.STUB_MODE === 'limit') hook({ hook_event_name: 'StopFailure', error: 'rate_limit', last_assistant_message: 'API Error: Rate limit reached' })
setTimeout(() => {}, 120000)
`)
writeFileSync(join(STUBS, 'codex.mjs'), `import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
writeFileSync(join(process.env.STUB_DIR, 'codex-' + Date.now() + '.json'), JSON.stringify(process.argv.slice(2)))
`)

const now = () => new Date().toISOString()
const use = (id, command) => JSON.stringify({ type: 'assistant', timestamp: now(), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } })
const result = (id, content = 'ok') => JSON.stringify({ type: 'user', timestamp: now(), message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } })
async function until(check, what, ms = 25000) {
  const t0 = Date.now()
  for (;;) { const v = check(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await sleep(50) }
}
// `leg claude` in a repository of its own. `record` is what the agent leaves;
// it is stamped a little ahead, because it is written before the leg has begun.
async function terminal(mode, record, extra = {}) {
  for (const a of ['claude', 'codex']) clearLimited(a, 'default')
  const repo = initRepo('outside-term-')
  const dir = mkdtempSync(join(tmpdir(), 'outside-stub-'))
  const env = testEnv(HOME, {
    LEG_CLAUDE_BIN: join(STUBS, 'claude.mjs'), LEG_CODEX_BIN: join(STUBS, 'codex.mjs'), BATON_CLAUDE_BIN: join(STUBS, 'claude.mjs'), BATON_CODEX_BIN: join(STUBS, 'codex.mjs'),
    LEG_NO_BOARD: '1', BATON_NO_BOARD: '1', BATON_NO_OPEN: '1', BATON_ATTACH_POLL_MS: '200', LEG_ATTACH_POLL_MS: '200', CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    STUB_DIR: dir, STUB_MODE: mode, ...(record ? { STUB_RECORD: record.join('\n').replaceAll(/"timestamp":"[^"]+"/g, `"timestamp":"${new Date(Date.now() + 60000).toISOString()}"`) } : {}), ...extra,
  })
  const child = batonSpawn(['claude'], env, { cwd: repo })
  const t = { child, said: '' }
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { t.said += d })
  t.exit = new Promise((r) => child.on('exit', r))
  t.codex = () => readdirSync(dir).filter((n) => n.startsWith('codex-')).map((n) => JSON.parse(readFileSync(join(dir, n), 'utf8')).join('\n'))
  t.id = (await until(() => listSessions().find((s) => s.repo && canonPath(s.repo) === canonPath(repo)), 'the terminal to start')).session_id
  t.ready = () => until(() => existsSync(join(dir, 'claude-ready')), 'the agent to work')
  t.asked = () => until(() => { const s = readSession(t.id); return s.status === 'waiting' && s.waiting?.type === 'outside' ? s : null }, `the question; it said:\n${t.said}`)
  t.row = async () => (await legEvents({ sessions: [readSession(t.id)], cards: [], landings: [], now: Date.now() })).find((e) => e.id === `leg:session:${t.id}`)
  t.end = async () => { requestControl(t.id, { end: true }); return Promise.race([t.exit, sleep(15000).then(() => { child.kill(); return 'killed' })]) }
  return t
}

test('local work, and a step whose result came back, hand off at the limit by themselves', async () => {
  const quiet = await terminal('limit', [use('a', 'npm test'), result('a')])
  await quiet.exit
  assert.equal(quiet.codex().length, 1)
  assert.ok(!/already ran outside/i.test(quiet.codex()[0]))
  const told = await terminal('limit', [use('a', 'gh pr create --title x'), result('a', 'https://example.invalid/pull/7')])
  await told.exit
  assert.equal(told.codex().length, 1)
  assert.match(told.codex()[0], /already ran outside[^]*gh pr create[^]*do not run (it|them) again/i)
})

test('a limit in the middle of an outside step asks first, in the inbox, and the answer reaches the next agent', async () => {
  const t = await terminal('limit', [use('a', 'npm test'), result('a'), use('b', 'gh pr create --title x')])
  const s = await t.asked()
  await sleep(1000)
  assert.equal(t.codex().length, 0, 'the next agent is not started')
  assert.match(s.waiting.message, /gh pr create/)
  assert.match(t.said, /gh pr create[^]*leg sessions found/)
  const e = await t.row()
  assert.equal(e.needs_you, true)
  assert.equal(e.action.type, 'found')
  await assert.rejects(answerFound(e.id, 'an older question', SEEN, WES), StaleApproval)
  await assert.rejects(answerFound(e.id, e.action.revision, { happened: 'yes' }, WES), /what shows/i)
  assert.equal(t.codex().length, 0)
  await answerFound(e.id, e.action.revision, SEEN, WES)
  await assert.rejects(answerFound(e.id, e.action.revision, { happened: 'no', evidence: 'a second answer' }, WES), StaleApproval)
  await t.exit
  assert.equal(t.codex().length, 1)
  assert.ok(t.codex()[0].includes(SEEN.evidence))
  assert.match(t.codex()[0], /it happened\. Do not do it again/i)
})

test('Hand off now in the middle of an outside step asks too, and End there starts nobody', async () => {
  const t = await terminal('idle', [use('b', 'npm publish')])
  await t.ready()
  requestControl(t.id, { handoff: true })
  await t.asked()
  requestControl(t.id, { handoff: true }) // pressing it again is not an answer
  await sleep(1000)
  assert.equal(readSession(t.id).status, 'waiting')
  assert.equal(await t.end(), 3)
  assert.equal(t.codex().length, 0)
  assert.equal(readSession(t.id).status, 'ended')
})

test('with no record to read, the hand-off says so, and waits when nobody would be asked before the next command', async () => {
  const asks = await terminal('limit', null)
  await asks.exit
  assert.equal(asks.codex().length, 1)
  assert.match(asks.codex()[0], /could not read what claude did[^]*ask the person/i)
  assert.match(asks.said, /cannot read/)
  const auto = await terminal('limit', null, { LEG_AUTO_APPROVE: '1' })
  await auto.asked()
  assert.equal(auto.codex().length, 0)
  await auto.end()
  assert.equal(auto.codex().length, 0)
})

test('an agent nobody asked anything has nothing to look up; one that kept a conversation does', () => {
  const claude = mkdtempSync(join(tmpdir(), 'claude-store-'))
  const was = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = claude
  try {
    const s = { agent: 'claude', account: 'default', cwd: claude, turns: 0, leg_turns: 0, leg_started_at: now(), transcript_path: null, limit: null }
    assert.equal(terminalOutside(s).looked, 0, 'no conversation since it started')
    for (const sign of [{ turns: 1 }, { limit: { reason: 'rate_limit' } }, { leg_started_at: null }]) assert.equal(terminalOutside({ ...s, ...sign }).looked, null, JSON.stringify(sign))
    mkdirSync(join(claude, 'projects', 'x'), { recursive: true })
    writeFileSync(join(claude, 'projects', 'x', 'c.jsonl'), '{}')
    assert.equal(terminalOutside(s).looked, null, 'it kept one Leg was not told about')
  } finally { process.env.CLAUDE_CONFIG_DIR = was }
})

test('an agy terminal is read from the conversations it typed in, and only when they are all there', async () => {
  const user = mkdtempSync(join(tmpdir(), 'agy-term-'))
  const home = join(user, '.gemini', 'antigravity-cli')
  const line = (step_index, type, extra = {}) => JSON.stringify({ step_index, source: 'MODEL', type, status: 'DONE', created_at: now(), ...extra })
  const keep = (id, ...lines) => { const d = join(home, 'brain', id, '.system_generated', 'logs'); mkdirSync(d, { recursive: true }); writeFileSync(join(d, 'transcript_full.jsonl'), lines.join('\n')) }
  const typed = (conversationId, workspace) => appendFileSync(join(home, 'history.jsonl'), `${JSON.stringify({ display: 'go', timestamp: Date.now(), workspace, conversationId })}\n`)
  const ran = (command) => line(1, 'PLANNER_RESPONSE', { tool_calls: [{ name: 'run_command', args: { CommandLine: command } }] })
  const hello = line(0, 'USER_INPUT', { content: 'go' })
  const s = { agent: 'agy', account: 'default', cwd: join(user, 'repo'), turns: 1, leg_turns: 0, leg_started_at: new Date(Date.now() - 1000).toISOString(), transcript_path: null, limit: null }
  await asUser(user, () => {
    assert.equal(terminalOutside(s).looked, null, 'it took a turn and left nothing')
    mkdirSync(home, { recursive: true })
    typed('a1', s.cwd)
    keep('a1', hello, ran('npm test'), line(2, 'GENERIC', { content: 'The command exited with code 0.' }), line(3, 'PLANNER_RESPONSE'))
    typed('b1', join(user, 'other'))
    keep('b1', hello, ran('npm publish'))
    assert.deepEqual([terminalOutside(s).looked, terminalOutside(s).ask], [1, []], 'another folder is not this terminal')
    keep('c1', hello, ran('npm test'))
    assert.equal(terminalOutside(s).looked, null, 'a conversation nobody can place may be one of its own')
    typed('c1', join(user, 'other'))
    assert.equal(terminalOutside(s).looked, 1)
    typed('d1', s.cwd)
    assert.equal(terminalOutside(s).looked, null, 'it typed in one that left no record')
    keep('d1', hello, ran('gh pr create --title x'))
    assert.match(terminalOutside(s).ask[0]?.what ?? '', /gh pr create/, 'what can be seen is still asked about')
  })
})

test('a card that carries on from a terminal inherits its open question', async () => {
  const repo = initRepo('outside-card-')
  const transcript = join(mkdtempSync(join(tmpdir(), 'tr-')), 't.jsonl')
  writeFileSync(transcript, `${use('a', 'gh release create v1')}\n`)
  const sid = newSessionId('claude')
  createSession({ id: sid, agent: 'claude', account: 'default', cwd: repo, repo, branch: 'main', argv: [], chain: [], worktree: null, owner: 'wes' })
  updateSession(sid, { turns: 2, transcript_path: transcript, status: 'ended' })
  const { card_id: id } = await createCard({ task: 'carry on', repo, slug: 'carry', chain: 'fake-claude', leases: ['docs/a.md'], queue: true })
  ledgerUpdate(id, { patch: { lineage: { from: sid } } })
  assert.equal((await runCard(id)).status, 'paused')
  assert.equal(readRuns(id).length, 0)
  assert.match(lookFirst(readCard(id))[0].why, /gh release create v1/)
  // and the command Take over prints opens nothing either
  const dir = mkdtempSync(join(tmpdir(), 'outside-take-'))
  const over = batonSpawn(['claude', '--resume-card', id], testEnv(HOME, { LEG_CLAUDE_BIN: join(STUBS, 'claude.mjs'), BATON_CLAUDE_BIN: join(STUBS, 'claude.mjs'), LEG_NO_BOARD: '1', BATON_NO_BOARD: '1', STUB_DIR: dir, STUB_MODE: 'idle' }), { cwd: repo })
  let said = ''
  over.stderr.on('data', (d) => { said += d })
  assert.equal(await Promise.race([new Promise((r) => over.on('exit', r)), sleep(15000).then(() => { over.kill(); return 'started' })]), 3, said)
  assert.match(said, /Look first/)
  recordFound(id, SEEN, WES)
  assert.deepEqual(lookFirst(readCard(id)), [])
  humanAction(id, 'resume', {}, WES)
  assert.equal((await runCard(id)).status, 'done')
  assert.ok(readFileSync(join(cardDir(id), 'runs', '1', 'prompt.txt'), 'utf8').includes(SEEN.evidence))
  mkdirSync(dir, { recursive: true })
})
