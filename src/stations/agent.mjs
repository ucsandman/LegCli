// Station kind: agent. One chain leg runs here (or, after `leg down` or a
// crashed server, the orchestrator re-attaches to the run it left behind),
// the run is settled, and its verdict is applied to the card. `ops` are the
// orchestrator's helpers; this module never imports the orchestrator.
import { keepTerminals, lookFirst, lookHow, lookWhy } from '../outside.mjs'
import { runOwner } from '../ownership.mjs'

export async function run({ id, card, station, worktree, actor, ops }) {
  const { unsettledRun, unappliedRun, ledgerUpdate, ledgerAppend, attachDriver, waitForRun, runLeg, settleRun, readCard, handoffOn, transition, apply, step, leave, stillDriving } = ops
  const pending = unsettledRun(id)
  if (pending?.driver_pid && pending.driver_pid !== process.pid && !['gone', 'reused'].includes(runOwner(pending, 'driver'))) {
    leave(id, `: run ${pending.run} is driven by pid ${pending.driver_pid}; not attaching`)
    return { card, done: true }
  }
  if (pending) {
    ledgerAppend(id, { type: 'status', station: station.name, leg: card.leg, summary: `re-attached to run ${pending.run} (${pending.status}); no new leg launched` })
    if (!attachDriver(id, pending)) return { card, done: true }
  }
  const finished = pending ? null : unappliedRun(id, card, station.chain[card.leg]?.adapter)
  if (finished) ledgerAppend(id, { type: 'status', station: station.name, leg: card.leg, summary: `run ${finished.run} had already finished (${finished.outcome}) when Leg stopped; its verdict is applied now, no new leg launched` })
  // Every way a card comes back to an agent ends here: a limit, an early stop, a
  // crash, a failed test, and each button. So this is where nothing outside is repeated.
  const first = pending || finished ? [] : lookFirst(card)
  if (first.length) return { card: step(id, 'look_first', { why: lookWhy(first), how: lookHow(id) }, actor), done: true }
  const terminals = pending || finished ? null : keepTerminals(card)
  if (terminals) { ledgerUpdate(id, { patch: { terminals } }); card = readCard(id) }
  const runRecord = pending ? await waitForRun(id, pending.run, pending.run_id) : finished ?? await runLeg(card, station, worktree)
  if (runRecord.held) {
    leave(id, ': ' + runRecord.reason)
    return { card: readCard(id), done: true }
  }
  // fenced: another process holds this card's claim now, so the verdict is its to apply
  if (!stillDriving(id)) {
    leave(id, `: the claim moved to another process; run ${runRecord.run} is left to it`)
    return { card: readCard(id), done: true }
  }
  const fresh = readCard(id)
  // a person acted first, so this verdict is used up without being applied
  if (fresh.status !== 'running' && runRecord.run) ledgerUpdate(id, { patch: { applied_run: runRecord.run } })
  settleRun(id, runRecord, card)
  if (fresh.status !== 'running') {
    // A human acted while the leg ran; the machine already moved the card.
    // paused: keep the context for Resume. handing_off: the human asked for
    // the bundle, so write it and queue the next leg. queued: reassigned, and
    // the loop starts the new adapter. killed: nothing more to do.
    if (fresh.status === 'paused') handoffOn(fresh, station, runRecord, worktree, ['paused by a human; resume continues from this bundle'])
    if (fresh.status === 'handing_off') {
      handoffOn(fresh, station, runRecord, worktree, ['hand-off requested by a human; the running leg was stopped'])
      return { card: step(id, 'bundle_written', {}, actor) }
    }
    return { card: fresh, done: fresh.status !== 'queued' }
  }
  const before = fresh
  const result = transition(before, 'leg_result', {
    outcome: runRecord.outcome, handoff: runRecord.handoff, signal: runRecord.signal,
    adapter: station.chain[before.leg]?.adapter, run: runRecord.run,
  })
  if (runRecord.run) result.card.applied_run = runRecord.run
  let next = apply(id, before, result, actor)
  if (next.status === 'handing_off') {
    handoffOn(next, station, runRecord, worktree)
    next = step(id, 'bundle_written', {}, actor)
  }
  return { card: next }
}
