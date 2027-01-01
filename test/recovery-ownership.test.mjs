// No agent or Git invocation. The impossible station is a tripwire for a bypass.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const root = mkdtempSync(join(tmpdir(), 'leg-owner-'))
process.env.LEG_HOME = root
const { birthOf } = await import('../src/ownership.mjs')
const { driverAlive, runCard, whyLeft } = await import('../src/orchestrator.mjs')
const { readRuns } = await import('../src/store.mjs')
const { standing } = await import('../src/project.mjs')
const { agentAlive, lookFirst } = await import('../src/outside.mjs')
const put = (path, value) => writeFileSync(path, JSON.stringify(value))
function fixture(fields = {}) {
  const id = 'card-' + randomUUID()
  const dir = join(root, 'cards', id)
  mkdirSync(dir, { recursive: true })
  const card = { card_id: id, title: 'owner probe', status: 'running', station: 'trap', leg: 0,
    repo: dir, worktree_adopted: true, worktree: dir, pipeline: [], ...fields }
  put(join(dir, 'card.json'), card)
  return { id, dir, card, lock: join(dir, 'driver.lock') }
}

test('a PID alone never proves ownership of a card', async () => {
  const { lock, card } = fixture()
  put(lock, { pid: process.ppid, token: randomUUID(), at: new Date().toISOString() })
  assert.equal((await standing(card)).state, 'uncertain')
})

test('an unreadable claim cannot become available by age', async () => {
  const { lock, card } = fixture()
  writeFileSync(lock, '{')
  assert.equal((await standing(card)).state, 'uncertain')
})

test('permission denied cannot authorize takeover or settling a child', async (t) => {
  const { lock, id, card } = fixture()
  const pid = process.pid
  const birth = birthOf(pid)
  assert.ok(birth)
  const claim = { card_id: id, pid, birth, token: randomUUID() }
  put(lock, claim)
  assert.equal(driverAlive(id), pid)
  const probe = t.mock.method(process, 'kill', () => {
    throw Object.assign(new Error('denied'), { code: 'EPERM' })
  })
  assert.equal(driverAlive(id), 'unknown')
  assert.equal(probe.mock.callCount(), 1)
  assert.equal(agentAlive({ status: 'orphaned', agent_pid: pid, agent_birth: birth }), true)
  assert.equal(probe.mock.callCount(), 2)
  assert.equal((await standing(card)).state, 'uncertain')
  await runCard(id)
  assert.deepEqual(JSON.parse(readFileSync(lock, 'utf8')), claim)
  assert.equal(readRuns(id).length, 0)
  for (const call of probe.mock.calls) assert.deepEqual(call.arguments, [pid, 0])
  t.diagnostic('Injected EPERM reached ' + probe.mock.callCount() + ' signal-zero probes, original claim retained')
})

test('a missing receipt after a write stays visible and blocks a restart', async () => {
  const { id, dir, card } = fixture()
  const destination = join(root, id + '.destination')
  mkdirSync(join(dir, 'runs', '1'), { recursive: true })
  writeFileSync(destination, 'accepted\n', { flag: 'wx' })
  assert.equal(readRuns(id)[0]?.unread, 'missing')
  assert.equal(lookFirst(card).length, 1)
  assert.equal((await standing(card)).state, 'uncertain')
  assert.equal(readFileSync(destination, 'utf8'), 'accepted\n')
})

test('a lost registration with no supervisor is uncertain', async () => {
  const { dir, card } = fixture()
  const run = join(dir, 'runs', '1')
  mkdirSync(run, { recursive: true })
  put(join(run, 'run.json'), { card_id: card.card_id, run: 1, status: 'launching', adapter: 'fake',
    started_at: new Date(0).toISOString(), supervisor_pid: null, agent_pid: null })
  assert.equal((await standing(card)).state, 'uncertain')
})

test('direct execution stops before any station while the adopted terminal is active', async () => {
  const sid = 's-' + randomUUID()
  const { id, dir, lock } = fixture({ lineage: { from: sid } })
  const session = join(root, 'sessions', sid)
  mkdirSync(session, { recursive: true })
  put(join(session, 'session.json'), { session_id: sid, status: 'running', cwd: dir, pid: process.pid })
  await runCard(id)
  assert.match(whyLeft(id), /terminal/i)
  assert.equal(existsSync(lock), false)
  assert.equal(readRuns(id).length, 0)
})
