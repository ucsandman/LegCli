// Review only. Run from the repository root with Node 24, using only the fake adapter.
import assert from 'node:assert/strict'
import { spawnSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = mkdtempSync(join(tmpdir(), 'leg-ci-'))
const env = { ...process.env, BATON_HOME: root, LEG_HOME: root, FAKE_MODE: 'success', FAKE_DELAY_MS: '2500' }
function call(file, ...args) {
  const p = spawnSync(process.execPath, [file, ...args], { env, timeout: 15000, encoding: 'utf8' })
  console.log(file, args[0], 'exit', p.status, 'signal', p.signal)
  assert.ifError(p.error)
  assert.equal(p.status, 0, p.stderr)
  return p.stdout.trim()
}
const id = call('src/ledger.mjs', 'create', '--slug', 'probe', '--task', 'offline fixture', '--repo', root, '--chain', '[{"adapter":"fake"}]')
const prompt = join(root, 'prompt.txt')
writeFileSync(prompt, 'Write .leg/DONE when finished.\n')
const start = JSON.parse(call('src/runner.mjs', 'launch', '--card', id, '--adapter', 'fake', '--prompt-file', prompt, '--cwd', root))
assert.equal(start.ok, true)
const deadline = Date.now() + 20000
let run
do {
  run = JSON.parse(readFileSync(join(root, 'cards', id, 'runs', '1', 'run.json'), 'utf8'))
  if (run.ended_at) break
  await delay(100)
} while (Date.now() < deadline)
console.log('terminal receipt', run.status, run.outcome, run.exit_code)
assert.equal(run.status, 'exited')
assert.equal(run.outcome, 'completed')
assert.equal(run.exit_code, 0)
assert.equal(run.supervisor_pid, start.supervisor_pid)
assert.ok(run.agent_pid > 0 && run.agent_pid !== run.supervisor_pid)
if (existsSync('src/ownership.mjs')) {
  assert.ok(start.run_id && run.run_id === start.run_id)
  assert.ok(run.supervisor_birth && run.agent_birth)
  const { birthOf, processState } = await import(pathToFileURL(resolve('src/ownership.mjs')))
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' })
  const ended = once(child, 'exit')
  try {
    await once(child, 'spawn')
    const mine = birthOf(process.pid)
    const theirs = birthOf(child.pid)
    assert.ok(mine && theirs && mine !== theirs)
    assert.equal(processState(child.pid, theirs), 'live')
    assert.equal(processState(child.pid, mine), 'reused')
    console.log('Distinct live child identity confirmed, mismatched birth rejected')
  } finally {
    child.kill()
    await ended
  }
  assert.equal(processState(child.pid, null), 'gone')
  console.log('Fixture child exit observed')
}
