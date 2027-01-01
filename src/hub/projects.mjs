// Projects: one entry per checkout, from Leg's own terminals, cards, landings
// and git's worktree list. Nothing is stored; the id is src/project.mjs's, so
// what the page names is what `leg project show` takes.
import { recentTree } from '../artifact.mjs'
import { canonPath } from '../fsx.mjs'
import { listWorktreesAsync } from '../history/worktrees.mjs'
import { eachLimited, projectId, standing, STATES } from '../project.mjs'
import { isActive, listSessions, readLandings } from '../sessions.mjs'
import { listCards } from '../store.mjs'
import { baseName, text, time } from './contract.mjs'
import { filesOf, findConflicts, waitingText } from './adapters/leg.mjs'

const canon = (p) => { try { return p ? canonPath(p) : null } catch { return null } }
const shortId = (id) => String(id).split('-').pop()
const sessionRow = (s) => ({
  id: s.session_id, short: shortId(s.session_id), agent: s.agent, account: s.account ?? 'default', model: s.model ?? null, status: s.status,
  task: text(s.task, 160), branch: s.worktree?.branch ?? s.branch ?? null, own_worktree: Boolean(s.worktree), started_at: s.started_at, last_activity: s.last_activity ?? null,
  files: filesOf(s).length, ahead: Number.isFinite(s.ahead) ? s.ahead : null,
  waiting: s.waiting?.type ? { on_you: s.waiting.type !== 'reset', message: text(waitingText(s.waiting), 200), resets_at: s.waiting.resets_at ?? null } : null,
})

export async function buildProjects({ sessions = listSessions(), cards = listCards(), landings = readLandings(), now = Date.now(), worktrees = null } = {}) {
  const groups = new Map()
  const group = (repo) => {
    let id
    try { id = projectId(repo) } catch { return null }
    if (!groups.has(id)) groups.set(id, { id, name: baseName(repo), repo, sessions: [], cards: [], landings: [] })
    return groups.get(id)
  }
  for (const s of sessions) if (s.repo) group(s.repo)?.sessions.push(s)
  for (const c of cards) if (c.repo) group(c.repo)?.cards.push(c)
  for (const l of landings) if (l.repo) group(l.repo)?.landings.push(l)
  // conversation history is left out of this read: it is the slow part, and the
  // board's History section is where it is shown
  const wt = worktrees ?? (await listWorktreesAsync({ records: [], sessions, cards, now })).worktrees
  const projects = await eachLimited([...groups.values()], async (g) => {
    const live = g.sessions.filter(isActive)
    const standings = await eachLimited(g.cards, (c) => standing(c, { tree: recentTree }))
    const own = wt.filter((w) => canon(w.repo) === canon(g.repo))
    const landed = g.landings.filter((l) => (l.status ?? (l.reason ? 'bounced' : 'landed')) === 'landed').sort((a, b) => String(b.ts).localeCompare(String(a.ts)))[0] ?? null
    const moved = [...g.sessions.map((s) => s.updated_at), ...g.cards.map((c) => c.updated_at), landed?.ts].map(time).filter((t) => t !== null)
    return {
      id: g.id, name: g.name, repo: g.repo, last_at: moved.length ? new Date(Math.max(...moved)).toISOString() : null,
      sessions: live.map(sessionRow), sessions_ended: g.sessions.length - live.length,
      cards: Object.fromEntries(STATES.map((s) => [s, standings.filter((t) => t.state === s).length])), cards_total: g.cards.length,
      worktrees: own.map((w) => ({ path: w.path, branch: w.branch, main: w.main, exists: w.exists, dirty: w.dirty, owner: w.owner.kind, live: Boolean(w.owner.live), stale: w.stale })),
      landed: landed ? { at: landed.ts, what: text(landed.what, 160), sha: landed.sha ? String(landed.sha).slice(0, 7) : null, tested: Boolean(landed.tested) } : null,
      conflicts: findConflicts(live, g.cards),
    }
  }, 2)
  projects.sort((a, b) => b.sessions.length - a.sessions.length || String(b.last_at).localeCompare(String(a.last_at)))
  return { version: 1, ts: new Date(now).toISOString(), projects, volume: { terminals: sessions.length, cards: cards.length, landings: landings.length, worktrees: wt.length } }
}
