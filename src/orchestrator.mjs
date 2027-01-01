// orchestrator — moves one card through its pipeline: worktree, contract,
// runner legs, classification (from run.json), chain transitions, handoff
// bundles, test and (stub) land stations. Every state change goes through the
// ledger with an actor; the chain machine (src/chain.mjs) decides, this file
// only executes.
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { contentHash, readJsonOr, withFileLock, writeJsonAtomic } from './fsx.mjs'
import { birthOf, claimOwner, readClaim, runOwner, ownershipProblem, startupExpired, STARTUP_MS } from './ownership.mjs'
import { heldByLiveTerminal } from './sessions.mjs'
import { IllegalTransition, transition } from './chain.mjs'
import { stationIndex } from './pipeline.mjs'
import { ensure as ensureWorktree } from './worktree.mjs'
import { renderContract, writeContract, legPrompt } from './contract.mjs'
import { writeHandoff, loadResume } from './handoff.mjs'
import { runCommandAsync } from './commands.mjs'
import { landCard } from './land.mjs'
import { clearPrAttempt } from './stations/pr.mjs'
import { resolveTestCommand } from './mergequeue.mjs'
import {
  RUNNER, BATON_ACTOR, readCard, readRuns, ledgerAppend, ledgerUpdate, cardDir, sleep,
} from './store.mjs'
import { scrub, updateRun } from './runner.mjs'
import { agentAlive, carriesOn, foundLines, lookFirst, lookHow, lookWhy, outsideOf, RULES } from './outside.mjs'
import { prepareHarnessForHandoff, harnessLine } from './harness/index.mjs'
import * as agentStation from './stations/agent.mjs'
import * as testStation from './stations/test.mjs'
import * as humanStation from './stations/human.mjs'

// Station kinds that run inside runCard; land stays inline below (it drives
// the merge queue). Each handler gets the orchestrator's helpers as `ops`.
const KIND_HANDLERS = { agent: agentStation, test: testStation, human: humanStation }

const POLL_MS = Number(process.env.LEG_POLL_MS || process.env.BATON_POLL_MS || 2000)
const WAITING = ['done', 'failed', 'killed', 'paused', 'waiting_human', 'needs_approval']
// Patchable card keys the chain machine may change; everything else is a
// named ledger flag.
const PATCH_KEYS = ['pipeline', 'leases', 'land_attempts', 'bounce_reason', 'kill_requested', 'next_leg', 'handoff_outcome', 'resume_from_bundle', 'failure', 'pr_url', 'applied_run', 'paused_for']

const log = (msg) => {
  const quiet = (process.env.LEG_QUIET === '0' || process.env.BATON_QUIET === '0') ? false : (process.env.LEG_QUIET === '1' || process.env.BATON_QUIET === '1')
  if (!quiet) process.stderr.write(`[leg] ${msg}\n`)
}

// Persist a chain transition: card fields via ledger update, events via append.
// `expect` (a contentHash of the card) makes the write conditional: if another
// process wrote the card since, nothing is written and CARD_CHANGED is thrown.
export function apply(id, before, result, actor = BATON_ACTOR, { expect = null } = {}) {
  const next = result.card
  const patch = {}
  for (const k of PATCH_KEYS) {
    if (JSON.stringify(next[k]) !== JSON.stringify(before[k])) patch[k] = next[k] ?? null
  }
  ledgerUpdate(id, {
    status: next.status !== before.status ? next.status : undefined,
    station: next.station !== before.station ? next.station : undefined,
    leg: next.leg !== before.leg ? next.leg : undefined,
    patch, expect,
  })
  for (const e of result.events) {
    ledgerAppend(id, { actor, type: e.type, summary: e.summary, body: e.body, station: next.station, leg: next.leg })
  }
  return readCard(id)
}

export function step(id, action, payload, actor = BATON_ACTOR) {
  const card = readCard(id)
  if (!card) throw new Error(`card not found: ${id}`)
  return apply(id, card, transition(card, action, payload), actor)
}

function runJsonPath(id, n) { return join(cardDir(id), 'runs', String(n), 'run.json') }

const latestRun = (id) => readRuns(id).at(-1) ?? null

// Only the supervising process has the original child handle. A durable request
// must target the exact run observed by the caller, including during startup.
export function killActiveRun(id, run = latestRun(id)) {
  if (!run?.run_id || run.card_id !== id || !['launching', 'running'].includes(run.status)) return false
  return Boolean(updateRun(id, run.run, (cur) =>
    cur?.run_id === run.run_id && cur.card_id === id && cur.run === run.run && ['launching', 'running'].includes(cur.status)
      ? { ...cur, kill_requested: true } : null))
}

// A run whose verdict no orchestrator has consumed: the latest run has no
// settled_at. Happens after `leg down` (agents killed, the supervisor wrote
// its verdict, the server that would apply it was already gone) or a crashed
// server. runCard re-attaches to it instead of launching a fresh leg.
export function unsettledRun(id) {
  const r = latestRun(id)
  return r && !r.unread && !r.settled_at ? r : null // one that cannot be read is asked about, not attached to
}

// A finished run whose verdict never reached the card: Leg died after writing
// the verdict down and before moving the card. The card names the run it last
// took a verdict from (`applied_run`) in the same write that moves it, so this
// is exact. That verdict is applied; running the leg again could repeat
// whatever it did outside this machine.
export function unappliedRun(id, card, adapter) {
  const r = latestRun(id)
  const v = r?.settled_at ? r.verdict : null
  return v && card.applied_run !== r.run && v.station === card.station && v.leg === card.leg && r.adapter === adapter ? { ...r, ...v } : null
}

// A run nobody alive is driving: unsettled and its driver (the orchestrator
// process that launched or re-attached to it) is gone. The scheduler picks
// these up; a live driver is left alone so two processes never apply one verdict.
export function orphanedRun(id) {
  const r = unsettledRun(id)
  return r && (!r.driver_pid || ['gone', 'reused'].includes(runOwner(r, 'driver'))) ? r : null
}

// The claim on a card: one file per card, created atomically ('wx') at the top
// of runCard and removed when it returns. run.json's driver_pid only exists
// once a leg has launched; before that (worktree add, the start step, the
// contract) a card had no owner, and a `card run` beside a scheduler tick, or
// two schedulers, could both launch a leg into one worktree.
//
// Taking over a dead driver's claim happens under a guard lock: two processes
// that both saw the dead holder could delete each other's fresh claim and both
// go on. Each claim carries a token, and a driver whose token is no longer in
// the file applies nothing (stillDriving).
const held = new Map() // card id -> the token this process wrote
function driverLockPath(id) { return join(cardDir(id), 'driver.lock') }

// A timeout is not evidence the other writer has died. Never steal a guard.
const guarded = (id, fn) => withFileLock(driverLockPath(id) + '.guard', fn, { mustHold: true, staleMs: Infinity })
const readDriver = (id) => readClaim(cardDir(id))

// Why this process did not go on with a card, for whoever asked it to.
const leftAlone = new Map()
export const whyLeft = (id) => leftAlone.get(id) ?? null
function leave(id, why) { leftAlone.set(id, why); log(`card ${id}${why}`) }

// null means no current owner. Unknown blocks all automatic takeovers.
export function driverAlive(id) {
  return claimOwner(id, readDriver(id))
}

function claimDriver(id) {
  const f = driverLockPath(id)
  const birth = birthOf(process.pid)
  if (!birth) return { ok: false, pid: 'unknown' }
  return guarded(id, () => {
    const owner = driverAlive(id)
    if (owner || held.has(id)) return { ok: false, pid: owner || process.pid }
    const token = randomUUID()
    writeJsonAtomic(f, { card_id: id, pid: process.pid, birth, token, at: new Date().toISOString() }, { strict: true })
    held.set(id, token)
    return { ok: true }
  })
}

// Is the claim on this card still the one this process wrote?
export function stillDriving(id) {
  const d = readDriver(id)
  return held.has(id) && d?.card_id === id && d.pid === process.pid && d.birth === birthOf(process.pid) && d.token === held.get(id)
}

function releaseDriver(id) {
  try { guarded(id, () => { if (stillDriving(id)) unlinkSync(driverLockPath(id)) }) }
  finally { held.delete(id) }
}

function patchRun(id, n, fields, runId) {
  if (!n || !stillDriving(id)) return null
  return updateRun(id, n, (cur) => {
    if (!cur || cur.run_id !== runId || !stillDriving(id)) return null
    return { ...cur, ...fields }
  })
}

function attachDriver(id, run) {
  return patchRun(id, run.run, { driver_pid: process.pid, driver_birth: birthOf(process.pid), driver_fence: contentHash(held.get(id)) }, run.run_id)
}

function settleRun(id, run, card) {
  const { outcome, handoff, signal, reason } = run
  if (!run.run) return
  // read now, while the agent's own record of its calls is certain to be there,
  // unless the agent outlived its supervisor and may still add to it
  if (!patchRun(id, run.run, { settled_at: new Date().toISOString(), outside: agentAlive(run) ? undefined : { ...outsideOf(card, run), rules: RULES }, verdict: { station: card.station, leg: card.leg, outcome, handoff, signal, reason } }, run.run_id)) {
    throw new Error('Lost run ownership while settling the verdict')
  }
}

const FINAL_RUN = ['exited', 'killed', 'failed', 'orphaned']
const hold = (reason) => ({ held: true, reason })

async function waitForRun(id, n, runId) {
  const deadline = Date.now() + STARTUP_MS
  let nextProbe = 0
  let cancelledAt = null
  for (;;) {
    if (!stillDriving(id)) return hold('driver claim changed')
    const run = readJsonOr(runJsonPath(id, n))
    if (!run || run.unread || run.run !== n || run.card_id !== id || run.run_id !== runId) return hold('missing or changed run receipt')
    if (FINAL_RUN.includes(run.status)) {
      if (run.status === 'orphaned' && !run.outcome) return { ...run, outcome: 'failed', handoff: true, signal: 'none', reason: 'supervisor died before the leg finished' }
      if (!run.outcome && !run.refusal) return hold('supervisor did not record a verdict')
      return run
    }
    const card = readCard(id)
    if (!card || card.status !== 'running' || run.kill_requested) cancelledAt ??= Date.now()
    if (cancelledAt && Date.now() - cancelledAt >= STARTUP_MS) return hold('cancellation is not confirmed')
    if (run.status === 'launching') {
      if (startupExpired(run) || Date.now() >= deadline) return hold('supervisor or child startup was not confirmed')
    } else if (run.status === 'running') {
      // Poll receipts cheaply. A deferred probe only allows waiting, never takeover.
      if (Date.now() < nextProbe) { await sleep(Math.min(POLL_MS, 2000)); continue }
      const owner = runOwner(run, 'supervisor')
      nextProbe = Date.now() + 5000
      if (owner === 'unknown') return hold('cannot verify supervisor identity')
      if (owner !== 'live') {
        const problem = ownershipProblem(run)
        if (problem) return hold(problem)
        const stopped = updateRun(id, n, (cur) => cur?.status === 'running' && contentHash(cur) === contentHash(run) && stillDriving(id)
          ? { ...cur, status: 'orphaned' } : null)
        if (stopped) return { ...stopped, outcome: 'failed', handoff: true, signal: 'none', reason: 'supervisor exited without a verdict' }
      }
    } else return hold('unknown run state')
    await sleep(Math.min(POLL_MS, 2000))
  }
}

function changedFiles(worktree) {
  const r = spawnSync('git', ['status', '--porcelain'], { cwd: worktree, windowsHide: true, encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
  if (r.status !== 0) return []
  return r.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.slice(3).trim()).filter((f) => f && !f.startsWith('.baton') && !f.startsWith('.leg'))
}

function diffStat(worktree) {
  const r = spawnSync('git', ['diff', '--stat'], { cwd: worktree, windowsHide: true, encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } })
  return r.status === 0 ? r.stdout : ''
}

async function runLeg(card, station, worktree) {
  const entry = station.chain[card.leg]
  if (!entry) throw new Error(`no chain entry for leg ${card.leg} at ${station.name}`)
  const resumed = card.leg > 0 || card.resume_from_bundle === true
  const contractText = await renderContract({ card, station, leg: card.leg, entry, worktree, resumed, bounceReason: card.bounce_reason, outside: foundLines(card.card_id) })
  const current = readCard(card.card_id)
  if (!current || contentHash(current) !== contentHash(card) || !stillDriving(card.card_id) ||
      heldByLiveTerminal(current) || recoveryHold(current)) return hold('checkout ownership or card changed')
  writeContract(worktree, contractText)
  let resumeText = null
  if (resumed) {
    try { resumeText = loadResume(worktree) } catch (err) { log(`no bundle to resume from: ${err.message}`) }
  }
  const prompt = legPrompt({ contractText, resumeText })
  const promptFile = join(cardDir(card.card_id), `prompt-${station.name}-leg${card.leg}.txt`)
  writeFileSync(promptFile, prompt)
  // The portable harness for the adapter about to run (src/harness/index.mjs):
  // nothing when the feature is off; otherwise the card keeps the outcome and
  // the ledger says what transferred. Under the strict policy a destination
  // that cannot be made safe is not launched: the leg fails as launch_failed,
  // which never advances the chain, and a human fixes it and reruns.
  const previous = card.leg > 0 ? station.chain[card.leg - 1]?.adapter ?? null : null
  let harness
  try { harness = prepareHarnessForHandoff({ from: previous, to: entry.adapter, sessionId: card.card_id }) } catch (err) { harness = { state: 'error', proceed: true, to: entry.adapter, reason: String(err.message).slice(0, 200), summary: `harness error: ${String(err.message).slice(0, 120)}` } }
  if (harness.state !== 'off') {
    // the card keeps the verdict; the full record (components, dropped items,
    // files, backups) is in $LEG_HOME/harness/history.jsonl, and the ledger's
    // argv is not the place for it
    const { state, target, source = null, policy, fingerprint = null, captured_at = null, synced_at = null, summary = null, proceed, reason = null } = harness
    ledgerUpdate(card.card_id, { patch: { harness: { state, target, source, policy, fingerprint, captured_at, synced_at, summary, proceed, reason, dropped: harness.dropped?.length ?? 0, attention: harness.attention?.length ?? 0 } } })
    const line = harnessLine(harness)
    // the ledger refuses a line that looks like a secret by exiting; evidence
    // about the harness must never be what fails a leg
    if (line) { try { ledgerAppend(card.card_id, { type: harness.proceed ? 'harness' : 'harness_blocked', station: station.name, leg: card.leg, summary: line, body: [...(harness.attention ?? []).map((a) => `attention ${a.component}: ${a.reason}`), ...(harness.dropped ?? []).map((d) => `dropped ${d.component}: ${d.item}: ${d.reason}`)].join('\n') || undefined }) } catch (err) { log(`harness event not recorded: ${scrub(String(err.message)).slice(0, 160)}`) } }
    if (!harness.proceed) return { status: 'failed', outcome: 'launch_failed', handoff: true, signal: 'none', reason: `strict harness policy refused ${entry.adapter}: ${harness.reason ?? harness.state}`, run: null, exit_code: null }
  }
  if (!stillDriving(card.card_id) || heldByLiveTerminal(readCard(card.card_id))) return hold('checkout ownership changed')
  const args = ['launch', '--card', card.card_id, '--adapter', entry.adapter, '--prompt-file', promptFile, '--cwd', worktree, '--driver-pid', String(process.pid), '--driver-token', held.get(card.card_id), '--station', station.name, '--leg', String(card.leg)]
  if (entry.mode) args.push('--mode', entry.mode)
  if (entry.maxTurns) args.push('--max-turns', String(entry.maxTurns))
  if (entry.model) args.push('--model', String(entry.model))
  if (entry.network !== undefined) args.push('--network', entry.network ? '1' : '0')
  const extraEnv = {}
  if (entry.fakeMode) {
    // "a;b;c" = one mode per landing attempt (demo: break-test on the first run, fix-test after the bounce)
    const modes = String(entry.fakeMode).split(';').map((m) => m.trim()).filter(Boolean)
    extraEnv.FAKE_MODE = modes[Math.min(card.land_attempts ?? 0, modes.length - 1)]
  }
  if (entry.fakeFixture) extraEnv.FAKE_LIMIT_FIXTURE = entry.fakeFixture
  if (entry.fakeTarget) extraEnv.FAKE_TARGET = entry.fakeTarget
  if (entry.fakeContent) extraEnv.FAKE_CONTENT = entry.fakeContent
  extraEnv.FAKE_TRUNK = card.trunk || 'main'
  if (Object.keys(extraEnv).length) args.push('--env-json', JSON.stringify(extraEnv))
  let launch
  try {
    launch = JSON.parse(execFileSync(process.execPath, [RUNNER, ...args], { windowsHide: true, timeout: STARTUP_MS, encoding: 'utf8', env: process.env }))
    if (!launch.ok || !launch.run_id) return hold('launcher did not acknowledge ownership')
  } catch (err) {
    return hold('launch outcome unknown: ' + scrub(String(err.stderr || err.code || 'no launcher response')).slice(0, 200))
  }
  if (card.resume_from_bundle) ledgerUpdate(card.card_id, { patch: { resume_from_bundle: false } })
  const run = await waitForRun(card.card_id, launch.run, launch.run_id)
  return run
}

export { resolveCommand } from './commands.mjs'
// async: the test station runs inside the board server's scheduler, and a
// long suite must not freeze the board (src/commands.mjs)
const runTestCommand = (cmd, cwd) => runCommandAsync(cmd, cwd, { tailLines: 20 })

function handoffOn(card, station, run, worktree, extra = []) {
  const entry = station.chain[card.leg]
  const runDir = run?.run ? join(cardDir(card.card_id), 'runs', String(run.run)) : null
  try {
    const h = writeHandoff({ card, station, leg: card.leg, entry, run, worktree, runDir, extra, changedFiles: changedFiles(worktree), diffStat: diffStat(worktree) })
    ledgerUpdate(card.card_id, { patch: { last_bundle: h.bundle_id } })
    ledgerAppend(card.card_id, {
      type: 'handoff_written', station: station.name, leg: card.leg,
      summary: `handoff bundle ${h.bundle_id} (${h.quality ?? 'unscored'}) after ${run?.outcome ?? 'handoff'}; next: ${station.chain[card.leg + 1]?.adapter ?? 'none'}`,
      body: `notes: ${h.notes_path}`,
    })
    return h
  } catch (err) {
    ledgerAppend(card.card_id, { type: 'error', station: station.name, leg: card.leg, summary: `handoff bundle failed: ${scrub(err.message).slice(0, 200)}` })
    return null
  }
}

// Run a card until it reaches a waiting or terminal state. Returns the card.
export async function runCard(id, { actor = BATON_ACTOR } = {}) {
  let card = readCard(id)
  if (!card) throw new Error(`card not found: ${id}`)
  leftAlone.delete(id)
  const terminal = heldByLiveTerminal(card)
  if (terminal) { leave(id, `: terminal ${terminal} holds the checkout`); return card }
  const problem = recoveryHold(card)
  if (problem) { leave(id, ': ' + problem); return card }
  const claim = claimDriver(id)
  if (!claim.ok) {
    leave(id, ` is driven by pid ${claim.pid}; not attaching`)
    return card
  }
  try {
    // the card moved on while another process held it: start from what it is now
    return await driveCard(id, readCard(id) ?? card, actor)
  } finally { releaseDriver(id) }
}

export function recoveryHold(card) {
  const runs = readRuns(card.card_id)
  for (const run of runs) {
    if (run.unread || run.status === 'uncertain') return ownershipProblem(run)
    if (['running', 'launching'].includes(run.status)) {
      if (run !== runs.at(-1) || card.status !== 'running' || run.station !== card.station || run.leg !== card.leg) return 'A prior run is still unresolved.'
      const issue = ownershipProblem(run)
      if (issue) return issue
    }
  }
  return null
}

async function driveCard(id, card, actor) {
  const problem = recoveryHold(card)
  if (problem) { leave(id, ': ' + problem); return card }
  if (!stillDriving(id) || heldByLiveTerminal(card) || WAITING.includes(card.status)) return card
  if (card.status === 'backlog') card = step(id, 'enqueue', {}, actor)
  // A card born from "End, and keep going as a card" continues in the
  // terminal's own worktree, exactly where the terminal stopped (redesign G4).
  // Cutting a second worktree on that branch is the conflict machine the
  // roadmap already rejects, so an adopted checkout is used as it is.
  const wt = card.worktree_adopted && card.worktree && existsSync(card.worktree)
    ? { path: card.worktree, branch: null, created: false }
    : ensureWorktree(card.repo, card.card_id, { trunk: card.trunk || 'main' })
  // the branch that checkout is on is recorded with it: the board's row prints
  // it, and for an adopted checkout it is the TERMINAL's branch, which no
  // reader can derive from the card id (redesign C.3)
  if (card.worktree !== wt.path || (wt.branch && card.worktree_branch !== wt.branch)) {
    ledgerUpdate(id, { patch: { worktree: wt.path, ...(wt.branch ? { worktree_branch: wt.branch } : {}) } })
    card = readCard(id)
  }
  for (;;) {
    card = readCard(id)
    if (WAITING.includes(card.status) || !stillDriving(id) || heldByLiveTerminal(card)) return card
    if (card.status === 'handing_off') {
      // Recovering a crash mid-handoff: finish the handoff step.
      const st = card.pipeline[stationIndex(card.pipeline, card.station)]
      card = step(id, 'bundle_written', {}, actor)
      void st
      continue
    }
    if (card.status === 'queued') {
      card = step(id, 'start', {}, actor)
      if (card.status !== 'running') return card
    }
    if (card.status !== 'running') return card
    const st = card.pipeline[stationIndex(card.pipeline, card.station)]
    if (!st) throw new Error(`card ${id}: unknown station ${card.station}`)
    const handler = KIND_HANDLERS[st.kind]
    if (handler) {
      const r = await handler.run({ id, card, station: st, worktree: wt.path, actor, ops: OPS })
      card = r.card
      if (r.done) return card
      continue
    }
    if (st.kind === 'land') {
      const r = await landCard(card, wt.path)
      const fresh = readCard(id)
      if (fresh.status !== 'running') {
        // a human acted while the land ran; trunk may have moved anyway, and
        // the ledger must say so even though the card no longer advances
        if (r.landed) ledgerAppend(id, { type: 'landed', station: st.name, leg: 0, summary: `landed on trunk after the card was ${fresh.status}` })
        return fresh
      }
      if (r.bounced) {
        // the failure travels with the card: Open findings of the bounce bundle
        handoffOn(card, { name: st.name, chain: [] }, { outcome: `land-${r.reason}`, reason: r.detail ?? r.reason, exit_code: null, adapter: 'land' }, wt.path,
          [`land failure: ${r.reason}`, r.detail ?? '', ...(r.files?.length ? [`conflicting files: ${r.files.join(', ')}`] : [])].filter(Boolean))
      }
      if (!r.landed && !r.bounced && !r.pr) {
        ledgerAppend(id, { type: 'error', station: st.name, leg: 0, summary: `land failed: ${scrub(r.reason ?? 'unknown').slice(0, 200)}` })
        card = step(id, 'land_result', { bounced: true, reason: r.reason }, actor)
        continue
      }
      card = step(id, 'land_result', { ...r, reason: r.detail ? `${r.reason}: ${r.detail}` : r.reason }, actor)
      continue
    }
    throw new Error(`unknown station kind ${st.kind}`)
  }
}

// Human actions from the CLI or the board. Returns the updated card.
export function humanAction(id, action, payload = {}, actor = { type: 'human', id: 'local' }, opts = {}) {
  const card = readCard(id)
  if (!card) throw new Error(`card not found: ${id}`)
  const result = transition(card, action, payload)
  if (action === 'resume') {
    const first = lookFirst(card)
    if (first.length) throw new IllegalTransition(card.status, action, null, `Look first. ${lookWhy(first)} ${lookHow(id)}`)
  }
  // asking for the leg again outranks a verdict a crash kept from the card
  const last = ['rerun', 'reassign'].includes(action) ? latestRun(id) : null
  if (last?.settled_at) result.card.applied_run = last.run
  const stopping = card.status === 'running' && ['kill', 'pause', 'reassign', 'handoff_now', 'take_over'].includes(action)
  const target = stopping ? latestRun(id) : null
  const next = apply(id, card, result, actor, opts)
  // a person asking for the whole card again is the decision the PR record waits for
  if (action === 'rerun') clearPrAttempt(join(cardDir(id), 'land'))
  if (target) killActiveRun(id, target)
  return next
}

// A card that stopped for a question nobody has to answer any more: the answer
// came for its whole project, or while a terminal still held it. Without this it
// would stay paused with nothing in the inbox to say so.
export function carryOnSettled(card, actor) {
  if (!carriesOn(card) || lookFirst(card).length) return false
  // somebody else moved it in the meantime, and then it is not waiting for this
  try { humanAction(card.card_id, 'resume', {}, actor, { expect: contentHash(card) }); return true } catch (err) { if (err.code !== 'CARD_CHANGED' && err.name !== 'IllegalTransition') throw err; return false }
}

// Helpers handed to the station-kind modules (see src/stations/*.mjs).
const OPS = {
  readCard, ledgerAppend, step, apply, transition, handoffOn, runLeg, waitForRun,
  unsettledRun, unappliedRun, settleRun, ledgerUpdate, attachDriver, log, leave, resolveTestCommand, runTestCommand, stillDriving,
}
