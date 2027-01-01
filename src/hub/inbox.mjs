// The inbox: every source's events in one list, each thing once.
//
// A source that cannot be read never looks like a quiet one. Its state, its
// last good read and how much that read covered travel with the list, and rows
// kept from an earlier read say so.
import { ADAPTER_CONTRACT, SourceError, revisionOf, time } from './contract.mjs'
import { readHubConfig } from './config.mjs'
import { humanAction } from '../orchestrator.mjs'
import { contentHash } from '../fsx.mjs'
import { ledgerAppend, listCards, readCard } from '../store.mjs'
import { sameFolder, writePreferences } from '../preferences.mjs'
import { treeOf } from '../artifact.mjs'
import { readSession } from '../sessions.mjs'
import { carriesOn, lookFirst, recordFound, recordTerminalFound, terminalAsks } from '../outside.mjs'
import { standing } from '../project.mjs'
import leg, { cardRevision, foundRevision, terminalRevision } from './adapters/leg.mjs'
import dashclaw from './adapters/dashclaw.mjs'
import agentComms from './adapters/agent-comms.mjs'
import agnostic from './adapters/agnostic.mjs'
import declick from './adapters/declick.mjs'

export const ADAPTERS = [leg, dashclaw, agentComms, agnostic, declick]
const RECENT_LIMIT = 60

const newer = (a, b) => (time(a.at) ?? 0) >= (time(b.at) ?? 0)

// One row per id, whatever order and however often a source repeats it.
export function dedupe(events) {
  const out = new Map()
  for (const e of events) {
    const prev = out.get(e.id)
    const keep = !prev || newer(e, prev) ? e : prev
    out.set(e.id, prev ? { ...keep, seen_in: [...new Set([...prev.seen_in, ...e.seen_in])] } : keep)
  }
  return [...out.values()]
}

// A handoff waiting for approval and the DashClaw request that carries it are
// one thing to decide. When DashClaw names the envelope its request is for, the
// two become one row only if that is exactly the envelope the handoff log
// recorded; if it names another one, both rows stay and neither offers the
// other's review link. When DashClaw names none, they are matched by action id
// and the row says that is all it was matched by.
export function joinApprovals(events, dash) {
  const byId = new Map(events.map((e) => [e.id, e]))
  const gone = new Set()
  const rows = events.map((h) => {
    if (h.source !== 'agent-comms') return h
    const d = h.refs.map((r) => byId.get(r)).find((e) => e?.source === 'dashclaw') ?? null
    if (!h.binding) {
      // the log has moved past the approval since DashClaw was last read
      if (d && h.status !== 'expired' && (time(h.at) ?? 0) > (time(dash?.read_at) ?? 0)) gone.add(d.id)
      return h
    }
    if (d && d.binding && d.binding !== h.binding.key) {
      return { ...h, needs_you: true, problems: [...h.problems, 'DashClaw lists this action id for a different request. Do not approve either until you know why.'] }
    }
    if (d) {
      gone.add(d.id)
      return {
        ...h, status: d.status, needs_you: d.needs_you, expires_at: h.expires_at && d.expires_at ? [h.expires_at, d.expires_at].sort()[0] : h.expires_at ?? d.expires_at,
        detail: d.status === 'expired' ? 'Its approval window in DashClaw has closed.' : h.detail,
        evidence: [...h.evidence, ...d.evidence], links: [...d.links, ...h.links], seen_in: [...new Set([...h.seen_in, ...d.seen_in])],
        problems: d.binding ? h.problems : [...h.problems, 'Matched by action id only: DashClaw did not say which request it is for. Compare the two before approving.'],
      }
    }
    if (dash?.state === 'ok' && dash.complete) return { ...h, needs_you: false, detail: `It is not among the pending approvals at ${dash.where}. The decision has not reached the handoff log yet.` }
    return { ...h, detail: 'Waiting for approval in DashClaw, which Leg cannot check right now.' }
  })
  return rows.filter((e) => !gone.has(e.id))
}

const RANK = { waiting: 0, requested: 1, blocked: 2, conflict: 2, claimed: 2, failed: 3, unreadable: 4 }
export function arrange(events) {
  const at = (e) => time(e.at) ?? 0
  const needs = events.filter((e) => e.needs_you).sort((a, b) => (time(a.expires_at) ?? Infinity) - (time(b.expires_at) ?? Infinity) || (RANK[a.status] ?? 5) - (RANK[b.status] ?? 5) || at(a) - at(b))
  const active = events.filter((e) => !e.needs_you && ['requested', 'approved', 'running', 'blocked', 'waiting'].includes(e.status)).sort((a, b) => at(b) - at(a))
  const recent = events.filter((e) => !needs.includes(e) && !active.includes(e)).sort((a, b) => at(b) - at(a))
  return { needs, active, recent: recent.slice(0, RECENT_LIMIT), recent_total: recent.length }
}

export function createHub({ adapters = ADAPTERS, config = readHubConfig, now = Date.now } = {}) {
  const cache = new Map() // adapter id -> { key, tried, good, good_at, error, inflight }

  async function readOne(a, sources, { force = false } = {}) {
    const cfg = a.always ? {} : sources[a.id]
    const base = { id: a.id, label: a.label, reads: a.reads, capabilities: a.capabilities, where: null, read_at: null, error: null, note: null, volume: null, complete: false }
    if (!cfg) return { ...base, state: 'unconfigured', events: [], health: null }
    if (a.contract !== ADAPTER_CONTRACT) return { ...base, state: 'unavailable', error: `its adapter speaks version ${a.contract}; this Leg reads version ${ADAPTER_CONTRACT}`, events: [], health: null }
    let where = null
    try { where = a.where(cfg) } catch { /* a hand-edited config: the read says what is wrong */ }
    const key = revisionOf(cfg)
    let c = cache.get(a.id)
    // a source pointed somewhere else starts over: its old rows are not stale, they are another system's
    if (!c || c.key !== key) cache.set(a.id, c = { key, tried: 0, good: null, good_at: null, error: null, inflight: null })
    if (force || now() - c.tried >= a.ttlMs) {
      c.inflight ??= (async () => {
        try { c.good = await a.read(cfg, { now: now() }); c.good_at = now(); c.error = null } catch (err) {
          c.error = err instanceof SourceError ? err.message : `it could not be read (${err.code ?? err.name})`
        } finally { c.tried = now(); c.inflight = null }
      })()
      await c.inflight
    }
    const state = c.error ? (c.good ? 'stale' : 'unavailable') : c.good?.stale ? 'stale' : 'ok'
    const kept = Boolean(c.error)
    return {
      ...base, where, state, error: c.error, note: c.good?.note ?? null, volume: c.good?.volume ?? null, complete: Boolean(c.good?.complete) && !kept,
      read_at: c.good_at ? new Date(c.good_at).toISOString() : null, health: c.good?.health ?? null,
      events: (c.good?.events ?? []).map((e) => (kept ? { ...e, stale_since: new Date(c.good_at).toISOString() } : e)),
    }
  }

  const publicSource = (s) => { const out = { ...s, events: s.events.length }; delete out.health; return out }
  const readAll = async (opts) => { const sources = config(); return Promise.all(adapters.map((a) => readOne(a, sources, opts))) }

  async function inbox(opts) {
    const read = await readAll(opts)
    const dash = read.find((s) => s.id === 'dashclaw')
    const events = joinApprovals(dedupe(read.flatMap((s) => s.events)), dash).map((e) => { const out = { ...e }; delete out.binding; return out })
    return { version: 1, ts: new Date(now()).toISOString(), ...arrange(events), total: events.length, sources: read.map(publicSource) }
  }
  async function health(opts) {
    const read = await readAll(opts)
    return { version: 1, ts: new Date(now()).toISOString(), sources: read.map((s) => ({ ...publicSource(s), health: s.health })) }
  }
  return { inbox, health, forget: (id) => cache.delete(id) }
}

export class StaleApproval extends Error {}

// The inbox writes three things, all about Leg's own work: an approval of a card,
// what a person found when they looked at a destination, and that the commands of
// a project stay on this machine. An approval is only the exact
// request that was on screen: the card, and the files it would let through. The
// write itself names the card that was checked, so a change another process
// makes after the check is refused by the ledger and not written over.
const cardOf = (eventId) => { const id = /^leg:card:(card-[a-z0-9._-]+)$/i.exec(String(eventId))?.[1]; return { id, card: id ? readCard(id) : null } }

export async function approveCard(eventId, revision, actor) {
  const { id, card } = cardOf(eventId)
  if (!card) throw new StaleApproval('Leg can only approve its own cards, and this is not one it has.')
  if ((await standing(card)).state !== 'approval') throw new StaleApproval('This card is no longer waiting for an approval. Nothing was approved.')
  const tree = card.worktree ? await treeOf(card.worktree) : null
  if (card.worktree && !tree) throw new StaleApproval('Leg cannot read the files this approval covers. Nothing was approved; approve it on the card itself.')
  const now = readCard(id)
  const changed = (what) => new StaleApproval(`${what} changed after the page showed it. Nothing was approved; read it again first.`)
  if (!now || now.worktree !== card.worktree || typeof revision !== 'string' || cardRevision(now, tree) !== revision) throw changed(tree ? 'This card or its files' : 'This card')
  try { return humanAction(id, 'approve', {}, actor, { expect: contentHash(now) }) } catch (err) { throw err.code === 'CARD_CHANGED' ? changed('This card') : err }
}

// What is at the destination, from the person who looked. It answers the
// question that was on screen and no other, and a card that was paused on that
// question carries on, with the answer in front of its next agent.
export async function answerFound(eventId, revision, answer, actor) {
  const sid = /^leg:session:([a-z0-9._-]+)$/i.exec(String(eventId))?.[1]
  if (sid) {
    const s = readSession(sid)
    if (!s || !terminalAsks(s)) throw new StaleApproval('This terminal has no open question any more. Nothing was recorded.')
    if (terminalRevision(s) !== revision) throw new StaleApproval('This terminal changed after the page showed it. Nothing was recorded; read it again first.')
    if (!recordTerminalFound(sid, answer, actor)) throw new StaleApproval('Somebody else answered this a moment ago. Nothing was recorded.')
    return null
  }
  const { id, card } = cardOf(eventId)
  if (!card) throw new StaleApproval('Leg can only record this on its own cards, and this is not one it has.')
  const { look } = await standing(card)
  if (!look) throw new StaleApproval('This card has no open question any more. Nothing was recorded.')
  if (typeof revision !== 'string' || foundRevision(card, look) !== revision) throw new StaleApproval('This card changed after the page showed it. Nothing was recorded; read it again first.')
  if (!recordFound(id, answer, actor).length) throw new StaleApproval('Somebody else answered this a moment ago. Nothing was recorded.')
  const now = readCard(id)
  return carriesOn(now) ? humanAction(id, 'resume', {}, actor) : now
}

// "Commands here stay on this machine": one answer for the whole project, so
// nobody is asked about the same script again while they are away. Only for a
// question it settles whole, and a change Leg knows is never one of those.
export async function answerStays(eventId, revision, actor) {
  const { id, card } = cardOf(eventId)
  if (!card) throw new StaleApproval('Leg can only record this on its own cards, and this is not one it has.')
  const { look } = await standing(card)
  if (!look) throw new StaleApproval('This card has no open question any more. Nothing was recorded.')
  if (typeof revision !== 'string' || foundRevision(card, look) !== revision) throw new StaleApproval('This card changed after the page showed it. Nothing was recorded; read it again first.')
  if (!look.every((q) => q.unjudged)) throw new StaleApproval('This question is about more than a command Leg does not know, so it needs its own answer. Nothing was recorded.')
  // the ledger first: what lets agents carry on is never saved without who said it
  ledgerAppend(id, { actor, type: 'status', station: card.station, leg: card.leg, summary: 'said that the commands Leg does not know stay on this machine, for every card in this project' })
  writePreferences({ stays_here: { repo: card.repo, stays: true } })
  carryOn(card.repo, actor)
  return readCard(id)
}

// Every card of a project that stopped for a question nobody has to answer any
// more. Without this it would stay paused with nothing in the inbox to say so.
export function carryOn(repo, actor) {
  const mine = sameFolder(repo)
  for (const c of listCards()) {
    if (!c.repo || !mine(c.repo) || !carriesOn(c) || lookFirst(c).length) continue
    // somebody else moved it in the meantime, and then it is not waiting for this
    try { humanAction(c.card_id, 'resume', {}, actor, { expect: contentHash(c) }) } catch (err) { if (err.code !== 'CARD_CHANGED' && err.name !== 'IllegalTransition') throw err }
  }
}
