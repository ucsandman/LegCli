// Review only. Each mode uses its own temporary home and the fake adapter.
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { birthOf, processState } from '../src/ownership.mjs'
import { redact } from '../src/redact.mjs'

async function identity() {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
  const ended = once(child, 'exit')
  try {
    await once(child, 'spawn')
    const mine = birthOf(process.pid)
    const theirs = birthOf(child.pid)
    const ticks = (birth) => birth?.split(':').at(-1)
    console.log('parent', process.pid, ticks(mine), 'fixture child', child.pid, ticks(theirs))
    assert.ok(mine && theirs && mine !== theirs)
    assert.equal(processState(child.pid, theirs), 'live')
    assert.equal(processState(child.pid, mine), 'reused')
    console.log('Live child matched, synthetic mismatch rejected')
  } finally {
    child.kill()
    await ended
  }
  assert.equal(processState(child.pid, null), 'gone')
  console.log('Fixture child exit observed')
}

async function detached(mode) {
  const temp = mkdtempSync(join(tmpdir(), 'leg-ci-'))
  const root = mode === 'canonical' ? realpathSync.native(temp) : temp
  console.log('mode', mode, 'path already canonical', root === realpathSync.native(root))
  const env = { ...process.env, BATON_HOME: root, LEG_HOME: root, FAKE_MODE: 'success', FAKE_DELAY_MS: '2500' }
  function call(file, ...args) {
    const p = spawnSync(process.execPath, [file, ...args], { env, timeout: 15000, encoding: 'utf8' })
    console.log(file, args[0], 'exit', p.status, 'signal', p.signal)
    assert.ifError(p.error)
    assert.equal(p.status, 0, redact(p.stderr))
    return p.stdout.trim()
  }
  const id = call('src/ledger.mjs', 'create', '--slug', 'probe', '--task', 'offline fixture', '--repo', root, '--chain', '[{"adapter":"fake"}]')
  const prompt = join(root, 'prompt.txt')
  writeFileSync(prompt, 'Write .leg/DONE when finished.\n')
  const start = JSON.parse(call('src/runner.mjs', 'launch', '--card', id, '--adapter', 'fake', '--prompt-file', prompt, '--cwd', root))
  assert.equal(start.ok, true)
  const dir = join(root, 'cards', id, 'runs', '1')
  const began = Date.now()
  let run, last
  try {
    do {
      run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
      const state = JSON.stringify({ status: run.status, sameRun: run.run_id === start.run_id,
        supervisor: run.supervisor_pid, registered: Boolean(run.supervisor_birth), spawnStarted: Boolean(run.spawn_started),
        agent: run.agent_pid, agentRegistered: Boolean(run.agent_birth), outcome: run.outcome, exit: run.exit_code })
      if (last !== state) console.log(Date.now() - began, 'ms', state)
      last = state
      if (run.ended_at || (!run.supervisor_pid && Date.now() - began > 5000 && processState(start.supervisor_pid, null) === 'gone')) break
      await delay(100)
    } while (Date.now() - began < 35000)
    assert.equal(run.status, 'exited')
    assert.equal(run.outcome, 'completed')
    assert.equal(run.exit_code, 0)
    assert.equal(run.supervisor_pid, start.supervisor_pid)
    assert.ok(run.agent_pid > 0 && run.agent_pid !== run.supervisor_pid)
    assert.ok(start.run_id && run.run_id === start.run_id)
    assert.ok(run.supervisor_birth && run.agent_birth)
  } finally {
    console.log('launch PID', start.supervisor_pid, 'last probe', processState(start.supervisor_pid, run?.supervisor_birth))
    const log = readFileSync(join(dir, 'supervisor.log'), 'utf8')
    for (const line of redact(log).replaceAll(root, '<fixture>').slice(-3000).split(/\r?\n/)) {
      if (line) console.log('supervisor.log', line)
    }
    if (!log) console.log('supervisor.log empty')
  }
}
const mode = process.argv[2]
assert.ok(['identity', 'original', 'canonical'].includes(mode))
if (mode === 'identity') await identity()
else await detached(mode)
