// project: what is left of a project, worked out from the card ledger alone.
//
// A process that has only the project id can answer four questions: what is
// finished and checked, what an agent says is finished, what is stuck and on
// whom, and what may start now. Nothing new is stored. The cards, their events,
// runs and claims are the record; this file reads them, and `resumeProject`
// hands the claimable ones to the same scheduler the board runs.
//
// It never approves, reruns or resumes a paused card, and it leaves alone
// anything that may already have acted outside this machine.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { canonPath, realPath } from './fsx.mjs'
import { treeIn, treeOf } from './artifact.mjs'
import { cardDir, listCards, readCard, readEvents, readRuns } from './store.mjs'
import { driverAlive, humanAction, recoveryHold, whyLeft } from './orchestrator.mjs'
import { ownershipProblem } from './ownership.mjs'
import { lookFirst, lookWhy } from './outside.mjs'
import { readPrAttempt } from './stations/pr.mjs'
import { createScheduler, heldByLiveTerminal, schedulerStatus } from './scheduler.mjs'

export const PROJECT_VERSION = 1
export class ProjectError extends Error {}

const baseOf = (p) => p.split(/[\\/]/).filter(Boolean).pop() ?? 'project'

// The same checkout always gets the same id, on every start and from any
// folder. The name is for people; the hash keeps two `api` folders apart.
export function projectId(repo) {
  const name = baseOf(realPath(repo)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project'
  return `${name}-${createHash('sha256').update(canonPath(repo)).digest('hex').slice(0, 8)}`
}

const safeId = (repo) => { try { return projectId(repo) } catch { return null } }
export const projectCards = (id, cards = listCards()) => cards.filter((c) => c.repo && safeId(c.repo) === id)

const isLeg = (e) => ['leg', 'baton'].includes(e.actor?.type)

// "C:\\...\\node.exe C:\\...\\npm-cli.js test" is how npm test starts on Windows
export const plainCommand = (c) => String(c ?? '').replace(`${process.execPath} `, 'node ').replace(/^node .*?[\\/]npm-cli\.js /i, 'npm ')

// The last check Leg itself ran on a finished card, and what it was run on.
// An agent's own claim is never one: only events Leg wrote count, and only
// those after the last leg started.
export function lastCheck(events) {
  let from = -1
  events.forEach((e, i) => { if (e.type === 'leg_started') from = i })
  let check = null
  for (const e of events.slice(from + 1)) {
    if (!isLeg(e)) continue
    if (e.type === 'landed') {
      let body = null
      try { body = JSON.parse(e.body ?? '') } catch { /* an older landing carries no body */ }
      if (body?.sha) check = { kind: 'landed', green: Boolean(body.tests), command: body.tests ? plainCommand(body.tests) : null, sha: body.sha, at: e.ts }
    }
    const m = e.type === 'status' ? /^test (green|red): (.*)$/.exec(e.summary ?? '') : null
    if (m) check = { kind: 'test', green: m[1] === 'green', command: plainCommand(m[2]), tree: treeIn(e.body), at: e.ts }
  }
  return check
}

// → { verified, why, check }. `verified` means: Leg ran the check after the
// agent stopped, it passed, and the files are still the ones it ran on.
export async function verification(card, { events = readEvents(card.card_id), tree = treeOf } = {}) {
  const check = lastCheck(events)
  if (!check) return { verified: false, changed: false, check, why: 'The agent says it is done. Leg ran no check on it.' }
  if (check.kind === 'landed') {
    return check.green
      ? { verified: true, changed: false, check, why: `"${check.command}" passed on ${check.sha.slice(0, 7)} before it landed.` }
      : { verified: false, changed: false, check, why: `It landed as ${check.sha.slice(0, 7)} with no test command, so nothing was checked.` }
  }
  if (!check.green) return { verified: false, changed: false, check, why: `The last check failed: "${check.command}".` }
  if (!check.tree) return { verified: false, changed: false, check, why: `"${check.command}" passed, and which files it passed on was not recorded.` }
  const now = await tree(card.worktree)
  if (!now) return { verified: false, changed: false, check, why: `"${check.command}" passed, but its checkout can no longer be read to compare.` }
  if (now !== check.tree) return { verified: false, changed: true, check, why: `"${check.command}" passed on earlier files. They have changed since, so that check no longer counts.` }
  return { verified: true, changed: false, check, why: `"${check.command}" passed, and the files are the ones it ran on.` }
}

const stationOf = (card) => (card.pipeline ?? []).find((s) => s.name === card.station)

// Could this card already have done something outside this machine, so that
// starting it again could do it twice? `look` names the runs a person can
// answer for; a pull request has none, because Leg looks that one up itself.
export function uncertainEffect(card, { runs = readRuns(card.card_id), attempt = readPrAttempt(join(cardDir(card.card_id), 'land')) } = {}) {
  if (attempt?.state === 'started' && !attempt.asked_again) return { why: 'Opening its pull request was cut off, so one may already exist.' }
  const first = lookFirst(card, { runs })
  return first.length ? { why: lookWhy(first), look: first } : null
}

// One card → where it stands. `state` is one word and never rounds up:
//   verified, unverified   finished, with and without a check that still holds
//   running                a live process has it
//   claimable              nobody has it and it may start or carry on now
//   approval, paused, failed, uncertain   stopped, waiting for a person
//   cancelled
export async function standing(card, opts = {}) {
  const base = { id: card.card_id, title: card.title ?? card.task, status: card.status }
  const driver = driverAlive(card.card_id)
  if (driver === 'unknown') return { ...base, state: 'uncertain', why: 'Leg cannot verify who owns this card.' }
  const runs = opts.runs ?? readRuns(card.card_id)
  const problem = runs.find((r) => r.unread || r.status === 'uncertain')
  if (problem) return { ...base, state: 'uncertain', why: ownershipProblem(problem) }
  const latest = runs.at(-1)
  const pending = latest && !driver && ownershipProblem(latest)
  if (pending) return { ...base, state: 'uncertain', why: pending }
  if (card.status === 'done') {
    const v = await verification(card, opts)
    return { ...base, state: v.verified ? 'verified' : 'unverified', changed: v.changed, why: v.why }
  }
  if (card.status === 'killed') return { ...base, state: 'cancelled', why: 'A person stopped it.' }
  if (driver) return { ...base, state: 'running', why: `Process ${driver} has it.` }
  const uncertain = uncertainEffect(card, { ...opts, runs })
  if (uncertain) return { ...base, ...uncertain, state: 'uncertain', why: `${uncertain.why} Look before running it again.` }
  if (card.status === 'needs_approval') return { ...base, state: 'approval', why: `The next agent, ${stationOf(card)?.chain?.[card.leg]?.adapter ?? 'unknown'}, needs your approval.` }
  if (card.status === 'waiting_human') return { ...base, state: 'approval', why: `It waits for you at ${card.station}.` }
  const holder = card.status === 'paused' && card.paused_for === 'outside' ? heldByLiveTerminal(card) : null
  if (holder) return { ...base, state: 'paused', why: `Nothing is left to ask. It carries on by itself when the terminal ${holder} ends.` }
  if (card.status === 'paused') return { ...base, state: 'paused', why: 'It is paused. Only a person resumes it.' }
  if (card.status === 'failed') return { ...base, state: 'failed', why: card.failure === 'test' ? 'Its tests failed.' : `It failed${card.failure ? `: ${card.failure}` : ''}.` }
  const terminal = heldByLiveTerminal(card)
  if (terminal) return { ...base, state: 'running', why: `Terminal ${terminal} is working in its checkout.` }
  if (card.status === 'backlog') return { ...base, state: 'claimable', why: 'Never started.' }
  if (card.status === 'queued') return { ...base, state: 'claimable', why: 'Queued, and nobody has it.' }
  return { ...base, state: 'claimable', why: 'It was cut off. Leg carries on from the run it left.' }
}

export const STATES = Object.freeze(['verified', 'unverified', 'running', 'claimable', 'approval', 'paused', 'failed', 'uncertain', 'cancelled'])
const FINISHED = ['verified', 'unverified', 'cancelled']

// Reading a checkout's tree spawns git, so only a few at a time.
export async function eachLimited(items, fn, width = 4) {
  const out = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i]) } }))
  return out
}

export function knownProjects(cards = listCards()) {
  const out = new Map()
  for (const c of cards) {
    const id = c.repo && safeId(c.repo)
    if (id) out.set(id, { id, name: baseOf(c.repo), repo: c.repo, cards: (out.get(id)?.cards ?? 0) + 1 })
  }
  return [...out.values()]
}

export async function recoverProject(id) {
  const all = listCards()
  const cards = projectCards(id, all)
  if (!cards.length) throw new ProjectError(`no cards belong to project "${id}" (${knownProjects(all).map((p) => p.id).join(', ') || 'this ledger has no projects'})`)
  const tasks = await eachLimited(cards, (c) => standing(c))
  return {
    version: PROJECT_VERSION, project: { id, name: baseOf(cards[0].repo) }, read_at: new Date().toISOString(), total: tasks.length,
    counts: Object.fromEntries(STATES.map((s) => [s, tasks.filter((t) => t.state === s).length])),
    missing: tasks.filter((t) => !FINISHED.includes(t.state)).map((t) => t.id),
    claimable: tasks.filter((t) => t.state === 'claimable').map((t) => t.id),
    tasks,
  }
}

// Start what may start, and nothing else. The set is fixed when the command
// begins: a card that becomes ready later is somebody's later decision.
export async function resumeProject(id, { max, intervalMs = 500, actor = { type: 'human', id: 'local' } } = {}) {
  const before = await recoverProject(id)
  const mine = new Set(before.claimable)
  const st = schedulerStatus()
  const other = st.running && st.pid !== process.pid ? st.pid : null
  for (const card of mine) {
    if (readCard(card)?.status !== 'backlog') continue
    // another process may queue it in the same moment; then it is queued
    try { humanAction(card, 'enqueue', {}, actor) } catch (err) { if (err.name !== 'IllegalTransition') throw err }
  }
  if (other || !mine.size) return { before, claimed: [...mine], left_to: other, after: before }
  const settled = (c) => {
    const card = readCard(c)
    return !['queued', 'running', 'handing_off'].includes(card?.status) || Boolean(whyLeft(c) ||
      heldByLiveTerminal(card) || driverAlive(c) || recoveryHold(card))
  }
  const scheduler = createScheduler({ ...(max ? { max } : {}), intervalMs, only: (c) => mine.has(c.card_id) })
  await scheduler.run({ until: (s) => s.inflight.size === 0 && [...mine].every(settled) })
  return { before, claimed: [...mine], left_to: null, after: await recoverProject(id) }
}

// `leg project ls | show <id> | resume <id>`
export async function projectCommand(cmd, args, { out, die }) {
  const list = (r) => STATES.filter((s) => r.counts[s]).map((s) => `${r.counts[s]} ${WORDS[s]}`).join(', ')
  if (!cmd || cmd === 'ls') {
    const rows = knownProjects()
    if (args.json) out(JSON.stringify(rows, null, 2))
    else if (!rows.length) out('No project has cards yet. Cards are what `leg project` tracks.')
    else for (const p of rows) out(`${p.id.padEnd(50)} ${p.cards} card${p.cards === 1 ? '' : 's'}`)
    return 0
  }
  if (!['show', 'resume'].includes(cmd)) die(2, `unknown project command "${cmd}" (ls|show|resume)`)
  const id = args._[0] || die(2, `usage: leg project ${cmd} <project-id> [--json]   (leg project ls prints the ids)`)
  try {
    if (cmd === 'show') {
      const r = await recoverProject(id)
      if (args.json) { out(JSON.stringify(r, null, 2)); return 0 }
      out(`${r.project.name}: ${r.total} cards. ${list(r)}.`)
      for (const s of STATES.filter((x) => x !== 'verified')) for (const t of r.tasks.filter((x) => x.state === s)) out(`  ${WORDS[s].padEnd(22)} ${t.id}  ${t.why}`)
      return 0
    }
    const r = await resumeProject(id, { max: args.max ? parseInt(args.max, 10) : undefined })
    if (args.json) { out(JSON.stringify({ claimed: r.claimed, left_to: r.left_to, counts: r.after.counts, missing: r.after.missing }, null, 2)); return 0 }
    if (!r.claimed.length) out('Nothing to start: no card in this project is claimable.')
    else if (r.left_to) out(`Queued ${r.claimed.length} cards. The scheduler already running (pid ${r.left_to}) starts them.`)
    else out(`Ran ${r.claimed.length} cards. Now: ${list(r.after)}.`)
    return 0
  } catch (err) {
    if (err instanceof ProjectError || /scheduler already running/.test(err.message)) die(3, err.message)
    throw err
  }
}

const WORDS = {
  verified: 'checked by Leg', unverified: 'finished, not checked', running: 'running', claimable: 'ready to start', approval: 'waiting on you',
  paused: 'paused', failed: 'failed', uncertain: 'uncertain, look first', cancelled: 'cancelled',
}
