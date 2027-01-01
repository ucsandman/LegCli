// Leg's own terminals, cards and landings, as hub events. This is the one
// source Leg owns, so it is the one source with an action: approving a card
// that waits for you. Everything else here is read.
import { baseName, event, revisionOf, text, time } from '../contract.mjs'
import { recentTree } from '../../artifact.mjs'
import { eachLimited, projectId, standing } from '../../project.mjs'
import { listCards } from '../../store.mjs'
import { isActive, listSessions, readLandings, readRequests, workRoot } from '../../sessions.mjs'
import { canonPath } from '../../fsx.mjs'
import { askWhy, carriesOn, terminalAsks } from '../../outside.mjs'

const DAY = 86400000
const WINDOW_MS = 7 * DAY
const shortId = (id) => String(id).split('-').pop()
const safeProject = (repo) => { try { return repo ? projectId(repo) : null } catch { return null } }
const login = (s) => (s.account && s.account !== 'default' ? `${s.agent}/${s.account}` : s.agent)

// Exactly what a person agrees to when they press Approve: the card, and the
// files it would let through. Any change to either in between makes a different
// one, and the click is refused.
export const cardRevision = (c, tree = null) => revisionOf(c.card_id, c.status, c.station, c.leg, c.updated_at, c.pipeline, c.pr_url ?? null, tree)

const canon = (p) => { try { return p ? canonPath(p) : null } catch { return null } }
export const filesOf = (s) => [...new Set([...(s.files_touched ?? []), ...(s.files_dirty ?? [])].map((f) => String(f).replace(/\\/g, '/')))]
const name = (s) => `${s.agent} ${shortId(s.session_id)}`

// Two live terminals that can undo each other's work. In one checkout that is
// certain; in two worktrees it is the same file changed on both sides, which
// git will only mention when the second one lands.
export function findConflicts(sessions, cards = []) {
  const out = []
  const owners = [
    ...sessions.map((s) => ({ id: s.session_id, name: name(s), root: canon(workRoot(s)), files: filesOf(s) })),
    ...cards.filter((c) => c.worktree && ['running', 'handing_off'].includes(c.status)).map((c) => ({ id: c.card_id, name: `card ${c.title ?? c.card_id}`, root: canon(c.worktree), files: [] })),
  ]
  owners.forEach((a, i) => {
    for (const b of owners.slice(i + 1)) {
      if (a.root && a.root === b.root) { out.push({ kind: 'checkout', between: [a.id, b.id], text: `${a.name} and ${b.name} are working in the same checkout.` }); continue }
      const both = a.files.filter((f) => b.files.includes(f))
      if (both.length) out.push({ kind: 'files', between: [a.id, b.id], files: both.slice(0, 20), text: `${a.name} and ${b.name} both changed ${both.slice(0, 3).join(', ')}${both.length > 3 ? ` and ${both.length - 3} more` : ''}.` })
    }
  })
  return out
}

function conflictEvents(sessions, cards) {
  const live = sessions.filter(isActive)
  const byRepo = new Map()
  for (const s of live) { const k = canon(s.repo); if (k) byRepo.set(k, [...(byRepo.get(k) ?? []), s]) }
  return [...byRepo].flatMap(([repo, group]) => findConflicts(group, cards.filter((c) => canon(c.repo) === repo)).map((c) => {
    const both = group.filter((s) => c.between.includes(s.session_id))
    return {
      ...event({
        id: `leg:conflict:${[...c.between].sort().join('+')}`, source: 'leg', kind: 'conflict', status: 'conflict', needs_you: true,
        title: c.text, project: baseName(group[0].repo), at: Math.max(...both.map((s) => time(s.last_activity ?? s.updated_at) ?? 0)) || null,
        detail: c.kind === 'checkout' ? 'One can overwrite the other. Move one to its own worktree, or end it.' : 'The second one to land may conflict. Land one first, or point them at different files.',
        evidence: c.files ? [{ label: 'Files', value: c.files.join(', ') }] : [],
        links: both.map((s) => ({ label: `Open ${name(s)}`, href: `/#session=${encodeURIComponent(s.session_id)}` })),
      }),
      project_id: safeProject(group[0].repo),
    }
  }))
}

// A permission prompt's message is the call itself, so it needs its sentence.
export const waitingText = (w) => (!w?.message ? 'It is waiting for your answer in its terminal.' : w.type === 'permission_prompt' ? `It asks to run ${w.message}` : w.message)

const callRows = (label, calls) => (calls?.length ? calls.slice(0, 5).map((c) => ({ label, value: `${c.what} (${c.state})` })) : [{ label, value: 'No record of its calls that Leg can read' }])
const lookAt = (calls) => `Look where ${calls?.length ? `"${calls[0].what}"` : 'it'} would show, then say what is there`
export const terminalRevision = (s) => revisionOf(s.session_id, s.outside.at, s.outside.ask)
const terminalFoundAction = (s) => ({ type: 'found', label: 'Save', revision: terminalRevision(s), carries_on: true, what: lookAt(s.outside.ask) })

function sessionEvents(s, now) {
  const base = { source: 'leg', who: login(s), project: s.repo_name ?? baseName(s.cwd), links: [{ label: 'Open terminal', href: `/#session=${encodeURIComponent(s.session_id)}` }] }
  const title = s.task ? text(s.task, 160) : `${login(s)} terminal ${shortId(s.session_id)}`
  const row = (o) => ({ ...event({ ...base, id: `leg:session:${s.session_id}`, kind: 'terminal', title, created_at: s.started_at, ...o }), project_id: safeProject(s.repo) })
  const out = []
  if (isActive(s)) {
    const w = s.waiting && typeof s.waiting === 'object' ? s.waiting : null
    if (w && w.type === 'reset') out.push(row({ status: 'blocked', detail: 'Every login is at its limit. It carries on by itself at the first reset.', at: w.since, expires_at: Number.isFinite(w.resets_at) ? w.resets_at * 1000 : null }))
    else if (terminalAsks(s)) out.push(row({ status: 'waiting', needs_you: true, detail: `${askWhy(s.outside)}. The next agent waits for your answer.`, at: w.since, evidence: callRows(s.agent, s.outside.ask), action: terminalFoundAction(s) }))
    else if (w?.type) out.push(row({ status: 'waiting', needs_you: true, detail: waitingText(w), at: w.since }))
    else out.push(row({ status: 'running', at: s.last_activity ?? s.updated_at }))
    for (const r of readRequests(s.session_id).filter((x) => x.state === 'pending')) {
      out.push({ ...event({ ...base, id: `leg:request:${s.session_id}:${r.by}:${r.at}`, kind: 'handoff', status: 'requested', needs_you: true, who: r.by, title: `${r.by} asks for a hand-off of ${title}`, detail: 'Answer it on the terminal.', at: r.at, created_at: r.at }), project_id: safeProject(s.repo) })
    }
  } else if (s.status === 'lost' && now - (time(s.ended_at) ?? 0) < WINDOW_MS) out.push(row({ status: 'lost', detail: 'The terminal closed or crashed. Its bundle is on disk.', at: s.ended_at }))
  return out
}

const CARD = {
  verified: ['verified', false], unverified: ['completed', false], running: ['running', false], claimable: ['approved', false],
  approval: ['requested', true], paused: ['waiting', true], failed: ['failed', true], uncertain: ['blocked', true], cancelled: ['cancelled', false],
}

// What the click starts, named in the button's own sentence.
function approveAction(card, tree) {
  const station = (card.pipeline ?? []).find((s) => s.name === card.station)
  const next = station?.chain?.[card.leg]
  const what = card.status === 'needs_approval' ? `Let ${next?.adapter ?? 'the next agent'} take over at ${card.station}`
    : card.pr_url ? 'Mark the pull request as handled' : `Mark ${card.station} as done`
  return { type: 'approve', label: 'Approve', what: `${what}.`, revision: cardRevision(card, tree) }
}

// The question a person answers by looking somewhere Leg cannot: did it happen?
export const foundRevision = (card, look) => revisionOf(cardRevision(card), look.map((r) => r.run))
const foundAction = (card, look) => ({
  type: 'found', label: 'Save', revision: foundRevision(card, look), carries_on: carriesOn(card),
  what: lookAt(look[0].calls), ...(look.every((q) => q.unjudged) ? { stays: true } : {}),
})

function cardEvent(card, st, tree) {
  const [status, needs] = CARD[st.state]
  const waits = st.state === 'approval'
  const unread = waits && card.worktree && !tree
  // a backlog card is nobody's approval yet; it is a card that was not started
  if (card.status === 'backlog') return null
  return {
    ...event({
      id: `leg:card:${card.card_id}`, source: 'leg', kind: 'card', status, needs_you: needs,
      title: card.title ?? card.task, who: (card.pipeline ?? []).flatMap((s) => s.chain ?? []).map((e) => e.adapter).slice(0, 3).join(', '),
      project: baseName(card.repo), detail: st.why, at: card.updated_at, created_at: card.created_at,
      problems: [st.changed ? 'Files changed after the check.' : null, unread ? 'Leg cannot read the files this approval covers, so approve it on the card itself.' : null].filter(Boolean),
      evidence: [
        { label: 'Card', value: card.card_id },
        st.state === 'verified' ? { label: 'Check', value: st.why, checked_by: 'Leg' } : null,
        st.state === 'unverified' ? { label: 'Check', value: st.why } : null,
        ...(st.look ?? []).flatMap((r) => callRows(`${r.name}, ${r.adapter}`, r.calls)),
      ],
      links: [
        { label: 'Open card', href: `/#card=${encodeURIComponent(card.card_id)}` },
        card.pr_url && /^https:\/\//.test(card.pr_url) ? { label: 'Open pull request', href: card.pr_url, external: true } : null,
      ],
      action: waits && !unread ? approveAction(card, tree) : st.look ? foundAction(card, st.look) : null,
    }),
    project_id: safeProject(card.repo),
  }
}

function landingEvent(l) {
  const status = { landed: l.tested ? 'verified' : 'completed', failed: 'failed', bounced: 'failed' }[l.status ?? (l.reason ? 'bounced' : 'landed')] ?? 'completed'
  const landed = status === 'verified' || status === 'completed'
  return {
    ...event({
      id: `leg:landing:${l.session_id}:${l.sha ?? l.ts}`, source: 'leg', kind: 'landing', status,
      title: l.what ?? `Landing from ${l.agent ?? 'a terminal'}`, who: l.agent, project: baseName(l.repo), at: l.ts,
      detail: landed ? (l.tested ? 'Its tests passed before it landed.' : 'It landed without a test.') : l.reason ?? 'It did not land.',
      evidence: [l.sha ? { label: 'Commit', value: String(l.sha).slice(0, 12), checked_by: 'Leg' } : null, l.tested ? { label: 'Tests', value: l.test_result ?? 'passed', checked_by: 'Leg' } : null],
    }),
    project_id: safeProject(l.repo),
  }
}

// Exported for the tests, which hand it records instead of a home.
export async function legEvents({ sessions, cards, landings, now }) {
  const recent = (c) => !['done', 'failed', 'killed'].includes(c.status) || now - (time(c.updated_at) ?? 0) < WINDOW_MS
  const shown = cards.filter(recent)
  const rows = await eachLimited(shown, async (c) => {
    const st = await standing(c, { tree: recentTree })
    return cardEvent(c, st, st.state === 'approval' && c.worktree ? await recentTree(c.worktree) : null)
  })
  return [
    ...sessions.flatMap((s) => sessionEvents(s, now)),
    ...conflictEvents(sessions, cards),
    ...rows,
    ...landings.filter((l) => now - (time(l.ts) ?? 0) < WINDOW_MS).map(landingEvent),
  ].filter(Boolean)
}

export default {
  id: 'leg', label: 'Leg', contract: 1, ttlMs: 3000, always: true,
  reads: 'its own terminals, cards and landings',
  capabilities: { inbox: 'read', approve: 'cards that wait for you' },
  where: () => 'this machine',
  async read(_cfg, { now = Date.now() } = {}) {
    const [sessions, cards, landings] = [listSessions(), listCards(), readLandings()]
    const n = sessions.length + cards.length + landings.length
    return { events: await legEvents({ sessions, cards, landings, now }), complete: true, volume: { read: n, total: n }, note: null }
  },
}
