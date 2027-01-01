// The preload pauses real subprocesses at two boundaries. It never changes a receipt.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { makeHome, testEnv, initRepo, baton, batonSpawn, readCard, sleep } from './helpers.mjs'
import { birthOf, processState } from '../src/ownership.mjs'

const barrier = `
import { basename, join } from 'node:path'
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
const home = process.env.LEG_HOME
const file = basename(process.argv[1] || '')
if (file === 'fake-agent.mjs') writeFileSync(join(home, 'child-started'), String(process.pid))
const supervisor = file === 'runner.mjs' && process.argv[2] === 'supervise'
const ledger = file === 'ledger.mjs' && process.argv[2] === 'append' && process.argv.includes('leg_started')
if (process.env.TEST_STAGE === 'unregistered' ? supervisor : ledger) {
  const pid = supervisor ? process.pid : process.ppid
  writeFileSync(join(home, 'ready.tmp'), String(pid), { flag: 'wx' })
  renameSync(join(home, 'ready.tmp'), join(home, 'ready'))
  const end = Date.now() + 9000
  while (!existsSync(join(home, 'release'))) {
    if (Date.now() > end) throw new Error('barrier expired')
    await delay(20)
  }
  writeFileSync(join(home, 'released'), String(pid))
}
`
async function until(ok, ms, label) {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() >= end) assert.fail(label)
    await sleep(50)
  }
}
for (const stage of ['unregistered', 'registered']) {
  test('cancel before child startup: ' + stage, { timeout: 60000 }, async (t) => {
    const home = makeHome()
    const env = testEnv(home)
    const repo = initRepo('leg-cancel-')
    const id = baton(['card', 'add', '--repo', repo, '--task', 'cancel before spawn', '--chain', 'fake', '--slug', 'cancel'], env).trim()
    const dir = join(home, 'cards', id)
    const receipt = () => JSON.parse(readFileSync(join(dir, 'runs', '1', 'run.json'), 'utf8'))
    const preload = join(home, 'barrier.mjs')
    writeFileSync(preload, barrier)
    const driver = batonSpawn(['card', 'run', id], { ...env, TEST_STAGE: stage, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href })
    const exit = once(driver, 'exit')
    driver.stdout.resume()
    driver.stderr.resume()
    let pid, initial, birth
    try {
      await until(() => existsSync(join(home, 'ready')), 20000, 'startup barrier missing')
      pid = Number(readFileSync(join(home, 'ready'), 'utf8'))
      birth = birthOf(pid)
      assert.ok(birth)
      initial = receipt()
      assert.ok(initial.run_id)
      assert.equal(initial.status, 'launching')
      assert.equal(initial.driver_pid, driver.pid)
      assert.equal(initial.supervisor_pid, stage === 'registered' ? pid : null)
      if (stage === 'registered') assert.equal(initial.supervisor_birth, birth)
      assert.equal(initial.agent_pid, null)
      assert.ok(!initial.spawn_started)
      baton(['card', 'kill', id], env)
      assert.equal(receipt().kill_requested, true)
      assert.equal(readCard(home, id).status, 'killed')
    } finally {
      writeFileSync(join(home, 'release'), '')
    }
    await until(() => processState(pid, null) === 'gone', 10000, 'supervisor still present')
    const final = receipt()
    t.diagnostic(stage + ' supervisor ' + pid + ' gone, status ' + final.status + ', outcome ' + final.outcome)
    assert.ok(existsSync(join(home, 'released')))
    assert.equal(final.run_id, initial.run_id)
    assert.equal(final.agent_pid, null)
    assert.ok(!final.spawn_started)
    assert.equal(existsSync(join(home, 'child-started')), false)
    assert.equal(final.status, 'killed')
    assert.equal(final.supervisor_pid, pid)
    assert.equal(final.supervisor_birth, birth)
    assert.equal(final.kill_requested, true)
    assert.equal(final.outcome, 'killed')
    await exit
    assert.deepEqual(readdirSync(join(dir, 'runs')), ['1'])
    for (const name of ['driver.lock', 'driver.lock.guard', 'runs/1/run.json.lock']) assert.equal(existsSync(join(dir, name)), false)
    t.diagnostic('No fake child started, driver exited, single run and no residual claims')
  })
}
