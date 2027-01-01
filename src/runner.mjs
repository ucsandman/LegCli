#!/usr/bin/env node
// Ported 2026-09-10 from private ucsandman team tooling; see NOTICE and docs/REUSE.md.
// runner — detached, supervised execution of one agent leg on a card.
// Subcommands: launch | supervise | sweep.
// State: $BATON_HOME/cards/<id>/runs/<n>/ (run.json, prompt.txt, out.log, err.log,
// supervisor.log). Ledger writes go through src/ledger.mjs. Exports sanitizeEnv.
import {
  mkdirSync, readFileSync, existsSync, openSync, copyFileSync, readdirSync, rmSync, statSync,
} from 'node:fs'
import { canonPath, contentHash, writeJsonAtomic, withFileLock } from './fsx.mjs'
import { spawn, spawnSync, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { get as getAdapter, isFake } from './adapters/index.mjs'
import { classify } from './limits.mjs'
import { birthOf, claimOwner, readClaim, runOwner, startupExpired } from './ownership.mjs'
import { heldByLiveTerminal } from './sessions.mjs'
import { readCard } from './store.mjs'
import { lookFirst } from './outside.mjs'

const SELF = fileURLToPath(import.meta.url)
const LEDGER = join(dirname(SELF), 'ledger.mjs')
const ROOT = process.env.LEG_HOME || process.env.BATON_HOME || (existsSync(join(homedir(), '.leg')) ? join(homedir(), '.leg') : existsSync(join(homedir(), '.baton')) ? join(homedir(), '.baton') : join(homedir(), '.leg'))
const [NOTIFY_MS, KILL_MS, KILL_VERIFY_RAW] = ((process.env.LEG_TIMERS_MS || process.env.BATON_TIMERS_MS) || '1800000,5400000')
  .split(',').map(Number)
const KILL_VERIFY_MS = Number.isFinite(KILL_VERIFY_RAW) ? KILL_VERIFY_RAW : 30000
const BATON_ACTOR = JSON.stringify({ type: 'baton' })
const ACTIVE = ['launching', 'running']

// Every adapter's env() calls sanitizeEnv; it lives in src/env.mjs (see there)
// and is re-exported here so callers have one import.
export { sanitizeEnv } from './env.mjs'

function die(code, msg) {
  process.stderr.write(msg + '\n')
  process.exit(code)
}

function parseArgs(argv) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--') || argv[i + 1] === undefined) {
      die(2, `bad argument pair near "${argv[i]}"`)
    }
    args[argv[i].slice(2)] = argv[i + 1]
  }
  return args
}

function need(args, key) {
  const v = args[key]
  if (!v) die(2, `missing --${key}`)
  return v
}

const now = () => new Date().toISOString()

function cardDir(id) { return join(ROOT, 'cards', id) }
function runsDir(id) { return join(cardDir(id), 'runs') }
function runDir(id, n) { return join(runsDir(id), String(n)) }

function listRuns(id) {
  const dir = runsDir(id)
  if (!existsSync(dir)) return []
  return readdirSync(dir).map(Number).filter((n) => Number.isInteger(n) && n > 0).sort((a, b) => a - b)
}

function readRun(id, n) {
  const f = join(runDir(id, n), 'run.json')
  if (!existsSync(f)) return null
  try { return JSON.parse(readFileSync(f, 'utf8')) } catch { return null }
}

function writeRun(id, n, r) {
  // atomic: the orchestrator and the board poll this file (src/fsx.mjs)
  writeJsonAtomic(join(runDir(id, n), 'run.json'), { ...r, updated_at: now() }, { strict: true })
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

// Read-modify-write of run.json under its lock. The supervisor (status,
// agent_pid, the verdict), the driving orchestrator (driver_pid, settled_at)
// and a human Kill (kill_requested) all patch this file from different
// processes; without the lock the last writer silently dropped the others'
// fields. A read that finds the file torn (the atomic write's direct-write
// fallback on Windows) is retried before fn sees a null.
export function updateRun(id, n, fn) {
  // a longer budget than the hook default: nobody's turn is waiting on this,
  // and a patch that runs unlocked is a patch that can be lost
  return withFileLock(join(runDir(id, n), 'run.json.lock'), () => {
    let cur = readRun(id, n)
    for (let i = 0; cur === null && i < 5 && existsSync(join(runDir(id, n), 'run.json')); i++) { pause(20); cur = readRun(id, n) }
    const next = fn(cur)
    if (next) writeRun(id, n, next)
    return next
  }, { retries: 250, waitMs: 20, staleMs: Infinity, mustHold: true })
}

// Ledger writes must never crash the supervisor; failures go to its log.
function ledgerSafe(argsArr, log) {
  try {
    execFileSync(process.execPath, [LEDGER, ...argsArr],
      { windowsHide: true, encoding: 'utf8', env: process.env, timeout: 10000 })
    return true
  } catch (err) {
    log(`ledger write failed: ${String(err.message).slice(0, 300)}`)
    return false
  }
}

function ledgerAppend(id, type, summary, body, log) {
  const argsArr = ['append', '--card', id, '--actor', BATON_ACTOR, '--type', type, '--summary', summary]
  if (body) argsArr.push('--body', body)
  return ledgerSafe(argsArr, log)
}

// The ledger's assertNoSecrets dies on matches; scrub BEFORE logging.
// One pattern list for the whole project lives in src/redact.mjs.
import { scrub } from './redact.mjs'
export { scrub }

function errTail(path, lines = 10) {
  if (!existsSync(path)) return '(no stderr)'
  const all = readFileSync(path, 'utf8').trim().split('\n')
  return scrub(all.slice(-lines).join(' | ')).slice(0, 1500)
}

// Work evidence for the classifier: did the leg change anything in its cwd?
// Cheap and worktree-agnostic: porcelain status plus HEAD movement. Not a git
// repo → null (the classifier then trusts only the DONE marker).
function gitHead(cwd) {
  const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, timeout: 10000, windowsHide: true, encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
  return r.status === 0 ? r.stdout.trim() : null
}

function gitDiff(cwd, headAtStart) {
  const r = spawnSync('git', ['status', '--porcelain'], { cwd, timeout: 10000, windowsHide: true, encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
  if (r.status !== 0) return null
  const files = r.stdout.split(/\r?\n/).filter(Boolean).filter((l) => !/\.(baton|leg)[\\/]/.test(l)).length
  const head = gitHead(cwd)
  return { changed: files > 0 || (headAtStart !== null && head !== headAtStart), files, head_at_start: headAtStart, head }
}

// Fallback when the cwd is not a git repo (tests, ad-hoc dirs): a shallow
// mtime snapshot, so "wrote a file but no DONE" still reads as incomplete.
const SNAP_SKIP = new Set(['.git', 'node_modules', '.baton', '.baton-worktrees', '.leg', '.leg-worktrees'])
function fsSnapshot(cwd, depth = 3) {
  const out = new Map()
  const walk = (dir, rel, d) => {
    let names
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      if (SNAP_SKIP.has(name) || out.size > 5000) continue
      const full = join(dir, name)
      let st
      try { st = statSync(full) } catch { continue }
      if (st.isDirectory()) { if (d > 0) walk(full, `${rel}${name}/`, d - 1) } else out.set(`${rel}${name}`, st.mtimeMs)
    }
  }
  walk(cwd, '', depth)
  return out
}

function fsDiff(cwd, before) {
  const after = fsSnapshot(cwd)
  let files = 0
  for (const [k, v] of after) if (!before.has(k) || before.get(k) !== v) files += 1
  for (const k of before.keys()) if (!after.has(k)) files += 1
  return { changed: files > 0, files, head_at_start: null, head: null, source: 'fs' }
}

function legOpts(args) {
  const opts = {}
  if (args.mode) opts.mode = args.mode
  if (args['env-json']) {
    // Extra child variables (e.g. FAKE_MODE for the fake adapter); the adapter's
    // env() still sanitizes the result, so auth keys cannot be smuggled in.
    try { opts.extraEnv = JSON.parse(args['env-json']) } catch { die(2, 'invalid --env-json') }
    if (!opts.extraEnv || typeof opts.extraEnv !== 'object') die(2, 'invalid --env-json')
  }
  if (args['max-turns']) {
    opts.maxTurns = parseInt(args['max-turns'], 10)
    if (!Number.isInteger(opts.maxTurns) || opts.maxTurns < 1) die(2, `invalid --max-turns "${args['max-turns']}"`)
  }
  if (args.resume) opts.resume = args.resume
  if (args['session-id']) opts.sessionId = args['session-id']
  if (args.model) opts.model = args.model
  if (args.network === '1' || args.network === 'true') opts.network = true
  if (args.network === '0' || args.network === 'false') opts.network = false
  return opts
}

function legArgv(opts) {
  const out = []
  if (opts.mode) out.push('--mode', opts.mode)
  if (opts.maxTurns) out.push('--max-turns', String(opts.maxTurns))
  if (opts.resume) out.push('--resume', opts.resume)
  if (opts.sessionId) out.push('--session-id', opts.sessionId)
  if (opts.model) out.push('--model', opts.model)
  if (opts.network !== undefined) out.push('--network', opts.network ? '1' : '0')
  if (opts.extraEnv) out.push('--env-json', JSON.stringify(opts.extraEnv))
  return out
}

// The low-level runner also serves standalone fixtures. A pipeline already
// under way always needs its current driver's claim and its exact station.
function authorized(id, r, { cancelOnly = false } = {}) {
  const card = readCard(id)
  if (!card || heldByLiveTerminal(card)) return false
  const claim = readClaim(cardDir(id))
  if (!r.driver_fence) return !cancelOnly && isFake(r.adapter) && !r.network && claim === null && card.status === 'backlog' &&
    !card.worktree && card.repo && canonPath(card.repo) === canonPath(r.cwd)
  const station = card.pipeline?.find((s) => s.name === card.station)
  const entry = station?.chain?.[card.leg]
  // A human kill changes the card before the supervisor may have registered.
  // Require the same live driver even when acknowledging cancellation.
  const expected = cancelOnly ? card.status === 'killed' && card.kill_requested === true : card.status === 'running'
  return expected && card.station === r.station && card.leg === r.leg &&
    entry?.adapter === r.adapter && card.worktree && canonPath(card.worktree) === canonPath(r.cwd) &&
    (entry.mode ?? null) === (r.mode ?? null) && (entry.model ?? null) === (r.model ?? null) &&
    (entry.maxTurns ?? null) === (r.max_turns ?? null) && Boolean(entry.network) === Boolean(r.network) &&
    Boolean(claim?.token) && contentHash(claim.token) === r.driver_fence &&
    claim.pid === r.driver_pid && claim.birth === r.driver_birth &&
    claimOwner(id, claim) === r.driver_pid
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const args = parseArgs(rest)

  if (cmd === 'launch') {
    const id = need(args, 'card')
    if (!existsSync(join(cardDir(id), 'card.json'))) die(3, `card not found: ${id}`)
    const adapterName = need(args, 'adapter')
    let adapter
    try { adapter = await getAdapter(adapterName) } catch (err) { die(2, err.message) }
    const promptFile = need(args, 'prompt-file')
    if (!existsSync(promptFile)) die(2, `prompt file not found: ${promptFile}`)
    const cwd = resolve(args.cwd || process.cwd())
    const opts = legOpts(args)
    // named before it starts, so its record can be found even if it never reports back
    if (adapter.takesSessionId && !opts.resume) opts.sessionId = randomUUID()
    mkdirSync(runsDir(id), { recursive: true })
    let last = 0
    for (const n of listRuns(id)) {
      last = n
      const r = readRun(id, n)
      if (!r || r.run !== n || r.card_id !== id || !r.status || r.status === 'uncertain') die(11, 'run receipt unavailable')
      if (!ACTIVE.includes(r.status)) {
        if (!r.settled_at && !r.found) die(11, 'unsettled run cannot be repeated')
        continue
      }
      if (r.run_id || !isFake(r.adapter) || r.status !== 'running' || r.agent_pid || r.network ||
          runOwner(r, 'supervisor') !== 'gone' || !authorized(id, r)) {
        process.stdout.write(JSON.stringify({
          ok: false, error: 'run_already_active', run: n, supervisor_pid: r.supervisor_pid,
        }) + '\n')
        process.exit(11)
      }
      if (!updateRun(id, n, (cur) => JSON.stringify(cur) === JSON.stringify(r)
        ? { ...cur, status: 'orphaned', settled_at: now() } : null)) die(11, 'owner changed')
    }
    const n = last + 1
    const dir = runDir(id, n)
    const driver = readClaim(cardDir(id))
    const token = args['driver-token']
    const owner = { driver_pid: Number(args['driver-pid']) || null, driver_birth: driver?.birth,
      driver_fence: token ? contentHash(token) : null }
    const runId = randomUUID()
    const candidate = { ...owner, mode: opts.mode, model: opts.model, max_turns: opts.maxTurns, network: opts.network,
      station: args.station, leg: Number(args.leg), adapter: adapterName, cwd }
    if ((token && owner.driver_pid !== process.ppid) || !authorized(id, candidate)) die(11, 'driver or checkout is not available')
    if (lookFirst(readCard(id)).length) die(11, 'external effect requires reconciliation')
    mkdirSync(dir) // atomic reservation. Never share a directory with a competing launcher.
    copyFileSync(promptFile, join(dir, 'prompt.txt'))
    const logFd = openSync(join(dir, 'supervisor.log'), 'a')
    // run.json exists, naming its driver, before the supervisor is spawned: a
    // second driver or a scheduler tick landing here sees a claimed run, never
    // an empty directory it could launch into.
    const leg = parseInt(args.leg ?? '', 10)
    writeRun(id, n, {
      card_id: id, run: n, station: args.station ?? null, leg: Number.isInteger(leg) ? leg : null, session_id: opts.sessionId ?? null, adapter: adapterName, mode: opts.mode ?? null,
      max_turns: opts.maxTurns ?? null, model: opts.model ?? null, resume: opts.resume ?? null, network: Boolean(opts.network), ...(opts.network === false ? { stays_here: true } : {}), cwd,
      status: 'launching', supervisor_pid: null, agent_pid: null,
      ...owner, run_id: runId, launch_hash: contentHash([legArgv(opts), readFileSync(join(dir, 'prompt.txt'), 'utf8')]),
      started_at: now(), outcome: null,
    })
    const child = spawn(process.execPath,
      [SELF, 'supervise', '--card', id, '--adapter', adapterName, '--run', String(n),
       '--cwd', cwd, '--run-id', runId, ...legArgv(opts)],
      { detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd], env: process.env })
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    child.unref()
    process.stdout.write(JSON.stringify({
      ok: true, run: n, run_id: runId, supervisor_pid: child.pid, run_dir: dir,
    }) + '\n')
    process.exit(0)
  } else if (cmd === 'supervise') {
    const id = need(args, 'card')
    const adapterName = need(args, 'adapter')
    const n = parseInt(need(args, 'run'), 10)
    if (!Number.isInteger(n) || n < 1) die(2, `invalid --run "${args.run}"`)
    const cwd = resolve(args.cwd || process.cwd())
    const opts = legOpts(args)
    if (!Number.isFinite(NOTIFY_MS) || !Number.isFinite(KILL_MS)) {
      die(2, `bad BATON_TIMERS_MS "${process.env.BATON_TIMERS_MS}"`)
    }
    const dir = runDir(id, n)
    const birth = birthOf(process.pid)
    if (!birth) die(11, 'cannot verify supervisor identity')
    const initial = readRun(id, n)
    if (!initial) die(11, 'missing run before registration')
    const cancelOnly = !authorized(id, initial)
    if (cancelOnly && !authorized(id, initial, { cancelOnly: true })) die(11, 'claim changed before registration')
    const cancelled = () => ({ status: 'killed', ended_at: now(), outcome: 'killed', reason: 'cancelled before child startup' })
    const registration = updateRun(id, n, (cur) => {
      if (!cur || cur.run !== n || cur.card_id !== id || cur.adapter !== adapterName || cur.cwd !== cwd ||
          cur.status !== 'launching' || cur.agent_pid || cur.supervisor_birth || cur.spawn_started ||
          cur.run_id !== args['run-id'] || cur.driver_fence !== initial.driver_fence || startupExpired(cur)) return null
      return { ...cur, run_id: cur.run_id ?? randomUUID(), supervisor_pid: process.pid, supervisor_birth: birth,
        ...(cancelOnly || cur.kill_requested ? { kill_requested: true, ...cancelled() } : {}) }
    })
    if (!registration) die(11, 'supervisor registration expired or already taken')
    if (registration.status === 'killed') process.exit(12)
    const owns = (cur) => cur?.run_id === registration.run_id && cur.supervisor_pid === process.pid &&
      cur.supervisor_birth === birth && ACTIVE.includes(cur.status)
    const record = (patch) => updateRun(id, n, (cur) => owns(cur) ? { ...cur, ...patch } : null)
    // stdout IS supervisor.log when launched detached; timestamps make it a log.
    const log = (msg) => process.stdout.write(`${now()} ${msg}\n`)
    const prompt = readFileSync(join(dir, 'prompt.txt'), 'utf8')
    if (initial.run_id && initial.launch_hash !== contentHash([legArgv(opts), prompt])) die(11, 'launch arguments changed')
    if (!initial.run_id && (!isFake(adapterName) || opts.network || initial.driver_fence)) die(11, 'missing launch identity')
    const outPath = join(dir, 'out.log')
    const errPath = join(dir, 'err.log')
    const outFd = openSync(outPath, 'w')
    const errFd = openSync(errPath, 'w')
    let adapter
    try { adapter = await getAdapter(adapterName) } catch (err) { die(2, err.message) }
    let spec
    try {
      spec = adapter.argv({ ...opts, cwd, prompt, promptFile: join(dir, 'prompt.txt'), runDir: dir, killMs: KILL_MS })
    } catch (err) {
      // A forbidden mode/flag never spawns: record it and fail the leg.
      log(`refusing to launch: ${err.message}`)
      ledgerAppend(id, 'error', `[supervisor] refused to launch: ${scrub(err.message).slice(0, 200)}`, null, log)
      record({ status: 'failed', exit_code: null, ended_at: now(), refusal: err.message, outcome: 'launch_failed' })
      process.exit(13)
    }
    const childEnv = adapter.env({ ...process.env, ...(opts.extraEnv ?? {}) })
    // A stale DONE marker from an earlier leg must not count for this one.
    rmSync(join(cwd, '.leg', 'DONE'), { force: true })
    rmSync(join(cwd, '.baton', 'DONE'), { force: true })
    const headAtStart = gitHead(cwd)
    const fsAtStart = headAtStart === null ? fsSnapshot(cwd) : null
    log(`spawning leg: adapter=${adapterName} run=${n} mode=${opts.mode ?? 'default'} cwd=${cwd}`)
    ledgerAppend(id, 'leg_started', `leg started: adapter=${adapterName} run=${n} mode=${opts.mode ?? 'default'}`, null, log)
    // Reserve the only spawn under the same lock used by cancellation.
    const permit = authorized(id, registration) && !lookFirst(readCard(id)).length && updateRun(id, n, (cur) =>
      owns(cur) && cur.driver_fence === registration.driver_fence && !cur.kill_requested && !cur.spawn_started && !startupExpired(cur)
        ? { ...cur, spawn_started: now() } : null)
    if (!permit) {
      const stopped = updateRun(id, n, (cur) => {
        if (!owns(cur) || cur.driver_fence !== registration.driver_fence || cur.spawn_started || cur.agent_pid) return null
        if (cur.kill_requested) return { ...cur, ...cancelled() }
        return { ...cur, status: 'failed', ended_at: now(), outcome: 'launch_failed', reason: 'startup authorization lost' }
      })
      if (stopped?.status === 'killed') process.exit(12)
      die(11, 'child launch refused')
    }
    const child = spawn(spec.bin, spec.args, {
      cwd, windowsHide: true, stdio: [adapter.stdin === 'pipe' ? 'pipe' : 'ignore', outFd, errFd], env: childEnv,
    })
    if (adapter.stdin === 'pipe') {
      child.stdin.on('error', () => {})
      child.stdin.write(prompt)
      child.stdin.end()
    }

    child.on('error', (err) => {
      if (child.pid) { log(`child control error: ${err.message}`); return }
      log(`agent spawn error: ${err.message}`)
      ledgerAppend(id, 'error', `[supervisor] agent spawn failed: ${scrub(err.message).slice(0, 200)}`, null, log)
      // A run that never started still needs a verdict, or the orchestrator
      // has nothing to transition on and the card sits in `running` forever.
      const verdict = classify({
        adapter: adapter.emulates ?? adapterName, exitCode: null, stdout: '', stderr: '', result: null,
        doneMarker: false, diff: null, killedByTimer: false, killedByHuman: false, spawnError: err.message,
      })
      record({
        status: 'failed', exit_code: null, ended_at: now(),
        outcome: verdict.outcome, signal: verdict.signal, handoff: verdict.handoff, reason: verdict.reason,
      })
      process.exit(13)
    })

    const agentBirth = birthOf(child.pid)
    if (!record({ status: 'running', agent_pid: child.pid, agent_birth: agentBirth })) {
      child.kill()
      die(11, 'run ownership lost at child registration')
    }
    let killedByTimer = false
    const notifyTimer = setTimeout(() => {
      ledgerAppend(id, 'status',
        `[supervisor] leg still running after ${Math.round(NOTIFY_MS / 60000)}m`,
        `log: ${errPath}`, log)
    }, NOTIFY_MS)
    let stopping = false
    const exited = () => child.exitCode !== null || child.signalCode !== null
    function requestStop(timeout) {
      if (stopping || exited()) return
      stopping = true
      killedByTimer = timeout
      function signalChild() {
        if ((process.env.LEG_SKIP_KILL || process.env.BATON_SKIP_KILL) === '1') return
        try { child.kill() } catch (err) { log('child stop failed: ' + err.code) }
      }
      signalChild()
      setTimeout(() => {
        if (exited()) return
        log('child survived kill; retrying once')
        signalChild()
        setTimeout(() => {
          if (exited()) return
          record({ status: 'uncertain', exit_code: null, reason: 'child termination unconfirmed' })
          ledgerAppend(id, 'error', '[supervisor] agent UNKILLABLE; reconcile before continuing', null, log)
          process.exit(12)
        }, KILL_VERIFY_MS)
      }, KILL_VERIFY_MS)
    }
    const killTimer = setTimeout(() => requestStop(true), KILL_MS)
    const watch = setInterval(() => {
      const cur = readRun(id, n)
      if (!owns(cur) || cur.kill_requested) requestStop(false)
    }, 250)

    child.on('exit', (code) => {
      clearInterval(watch)
      clearTimeout(notifyTimer)
      clearTimeout(killTimer)
      // JSON-only-at-end: the result file is read here, after the exit event,
      // and nowhere else (LESSONS 07-10).
      let stdout = ''
      let stderr = ''
      try { stdout = readFileSync(outPath, 'utf8') } catch {}
      try { stderr = readFileSync(errPath, 'utf8') } catch {}
      let parsed = null
      try { parsed = adapter.parseResult(stdout) } catch {}
      const sessionId = parsed?.session_id ?? null
      if (sessionId) {
        ledgerSafe(['update', '--card', id, '--session-id', sessionId], log)
      }
      const current = readRun(id, n)
      if (!owns(current)) die(11, 'run ownership lost before verdict')
      const doneMarker = existsSync(join(cwd, '.leg', 'DONE')) || existsSync(join(cwd, '.baton', 'DONE'))
      const diff = fsAtStart ? fsDiff(cwd, fsAtStart) : gitDiff(cwd, headAtStart)
      const verdict = classify({
        adapter: adapter.emulates ?? adapterName, exitCode: code, stdout, stderr, result: parsed?.raw ?? null,
        doneMarker, diff, killedByTimer, killedByHuman: current?.kill_requested === true, spawnError: null,
      })
      const final = {
        exit_code: code, session_id: sessionId ?? current?.session_id ?? null, ended_at: now(),
        outcome: verdict.outcome, signal: verdict.signal, handoff: verdict.handoff, reason: verdict.reason,
        done_marker: doneMarker, diff,
      }
      const summary = `[supervisor] leg ${verdict.outcome} (exit ${code}${sessionId ? `, session ${sessionId}` : ''}${verdict.signal !== 'none' ? `, signal ${verdict.signal}` : ''})`
      if (killedByTimer || verdict.outcome === 'killed') {
        ledgerAppend(id, 'killed', summary, verdict.reason, log)
        record({ ...final, status: 'killed' })
        process.exit(12)
      }
      const eventType = verdict.outcome === 'limit' ? 'limit_detected'
        : (verdict.outcome === 'auth_failed' || verdict.outcome === 'launch_failed') ? 'error'
          : 'leg_exited'
      ledgerAppend(id, eventType, summary,
        verdict.outcome === 'completed' ? null : `${verdict.reason}${code === 0 ? '' : ` | stderr: ${errTail(errPath)}`}`, log)
      record({ ...final, status: 'exited' })
      log(`leg exited code ${code}: ${verdict.outcome} (${verdict.reason})`)
      process.exit(verdict.outcome === 'completed' ? 0 : 13)
    })
  } else if (cmd === 'sweep') {
    const log = (msg) => process.stdout.write(`${msg}\n`)
    const cardsRoot = join(ROOT, 'cards')
    const ids = existsSync(cardsRoot) ? readdirSync(cardsRoot).sort() : []
    let active = 0
    const orphanLines = []
    for (const id of ids) {
      for (const n of listRuns(id)) {
        const r = readRun(id, n)
        if (!r || r.run !== n || r.card_id !== id || r.status === 'uncertain') {
          orphanLines.push(`UNCERTAIN ${id} run ${n}: receipt unavailable or unresolved`)
          continue
        }
        if (!ACTIVE.includes(r.status)) continue
        const supervisor = runOwner(r, 'supervisor')
        if (supervisor === 'live' && !(r.status === 'launching' && startupExpired(r))) { active += 1; continue }
        if (r.status !== 'running' || !['gone', 'reused'].includes(supervisor) ||
            !r.agent_pid || !['gone', 'reused'].includes(runOwner(r, 'agent'))) {
          orphanLines.push(`UNCERTAIN ${id} run ${n}: ownership or termination unconfirmed`)
          continue
        }
        const stopped = updateRun(id, n, (cur) => JSON.stringify(r) === JSON.stringify(cur)
          ? { ...cur, status: 'orphaned' } : null)
        if (!stopped) { active += 1; continue }
        const reason = `supervisor ${r.supervisor_pid} dead or replaced`
        ledgerAppend(id, 'error', `[sweep] supervisor pid ${r.supervisor_pid} dead or replaced; run ${n} orphaned`, null, log)
        orphanLines.push(`ORPHANED ${id} run ${n}: ${reason}`)
      }
    }
    for (const line of orphanLines) log(line)
    if (!orphanLines.length) {
      log(active ? `OK: ${active} active run(s), no orphans` : 'OK: no active runs')
    }
    process.exit(0)
  } else {
    die(2, `unknown command "${cmd ?? ''}" (expected launch|supervise|sweep)`)
  }
}

const isMain = process.argv[1]
  && resolve(process.argv[1]).toLowerCase() === SELF.toLowerCase()
if (isMain) await main()
