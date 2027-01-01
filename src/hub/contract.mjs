// The hub's one shape. Every system Leg shows but does not own answers through
// an adapter with this contract, and every inbox row is one of these events.
//
// The status words are the point of the file. An agent saying it finished, a
// ledger checking the commit it named, and Leg running the tests itself are
// three different facts, and the board may never print one as another. An
// adapter reports the word its source recorded; it never moves an event along.
import { createHash } from 'node:crypto'
import { scrub } from '../redact.mjs'

export const ADAPTER_CONTRACT = 1

// status → what the board prints. `claimed` is a completion whose own evidence
// does not hold: it is neither done nor failed, and it is a person's to settle.
export const STATUS_LABELS = Object.freeze({
  requested: 'asks for approval',
  waiting: 'waiting on you',
  approved: 'approved, not started',
  running: 'running',
  blocked: 'blocked',
  conflict: 'two agents overlap',
  claimed: 'says done, evidence does not hold',
  completed: 'completed',
  verified: 'completed, checked by Leg',
  failed: 'failed',
  denied: 'denied',
  expired: 'expired',
  cancelled: 'cancelled',
  lost: 'lost',
  unreadable: 'cannot be read',
})
export const STATUSES = Object.freeze(Object.keys(STATUS_LABELS))

// ok: read just now. stale: the last good answer, because this read failed or
// the source stopped updating. unavailable: connected, and nothing to show.
// unconfigured: nobody asked Leg to read it.
export const SOURCE_STATES = Object.freeze(['ok', 'stale', 'unavailable', 'unconfigured'])

// A failure with a sentence a person can act on; anything else is a bug.
export class SourceError extends Error {}

export const text = (v, max = 300) => (v === null || v === undefined ? null : scrub(String(v)).replace(/\s+/g, ' ').trim().slice(0, max) || null)
export const time = (v) => { const n = typeof v === 'number' ? v : Date.parse(v ?? ''); return Number.isFinite(n) ? n : null }
export const iso = (v) => { const n = time(v); return n === null ? null : new Date(n).toISOString() }
export const baseName = (p) => (p ? String(p).split(/[\\/]/).filter(Boolean).pop() ?? null : null)

// What an approval is bound to. The board sends this back with the click, and
// a request that changed in between has a different one.
export const revisionOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)

export function event(e) {
  if (!e.id || !e.source) throw new TypeError('a hub event needs an id and a source')
  if (!STATUSES.includes(e.status)) throw new TypeError(`unknown hub status "${e.status}"`)
  return {
    id: e.id,
    source: e.source,
    kind: e.kind ?? 'note',
    status: e.status,
    needs_you: Boolean(e.needs_you),
    title: text(e.title, 200) ?? '(no title)',
    detail: text(e.detail, 400),
    who: text(e.who, 80),
    project: text(e.project, 120),
    at: iso(e.at),
    created_at: iso(e.created_at),
    expires_at: iso(e.expires_at),
    evidence: (e.evidence ?? []).filter(Boolean).map((x) => ({ label: text(x.label, 80), value: text(x.value, 300), checked_by: x.checked_by ?? null })),
    problems: (e.problems ?? []).filter(Boolean).map((p) => text(p, 300)),
    links: (e.links ?? []).filter((l) => l && l.href),
    action: e.action ?? null,
    refs: [...new Set(e.refs ?? [])],
    seen_in: [e.source],
  }
}
