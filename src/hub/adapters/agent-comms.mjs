// agent-comms: the scoped handoffs one agent sends another, read from the
// append-only log the team tools keep (team/tasks/hnd-*/handoff-log).
//
// The files are read, not the CLI: the CLI builds its DashClaw and Slack
// clients on every call, loading credentials Leg has no business near. Nothing
// here writes. A log with a gap, or an entry or envelope version Leg does not
// know, is reported as unreadable rather than guessed at.
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { SourceError, baseName, event, time } from '../contract.mjs'

const ENVELOPE_VERSION = 1
const TASK_RE = /^hnd-[a-z]+-[a-z0-9][a-z0-9-]{0,39}$/
const SHA_RE = /^[0-9a-f]{40}$/
const HISTORY_MS = 14 * 86400000
const MAX_TASKS = 200

// entry type → the phase it puts the handoff in; null leaves the phase alone
const PHASE = {
  requested: 'requested', submitted: 'submitted', approved: 'approved', dispatching: 'sent', delivered: 'sent',
  delivery_failed: 'undelivered', claimed: 'running', progress: 'running', renewed: null, blocked: 'blocked',
  completed: 'completed', failed: 'failed', lapsed: 'lapsed', denied: 'denied', expired: 'expired', cancelled: 'cancelled',
  notified: null, closed: null,
}

async function readLog(dir) {
  const names = (await readdir(dir)).filter((n) => /^\d{6}\.json$/.test(n)).sort()
  if (!names.length) throw new Error('its log is empty')
  names.forEach((n, i) => { if (Number(n.slice(0, 6)) !== i + 1) throw new Error(`its log has a gap before ${n}`) })
  return Promise.all(names.map(async (n) => JSON.parse(await readFile(join(dir, n), 'utf8'))))
}

export function foldHandoff(entries) {
  const s = { phase: null, envelope: null, envelope_sha: null, action_id: null, approval: null, evidence: null, reason: null, lease_until: null, at: null, created_at: null }
  for (const e of entries) {
    if (!Object.hasOwn(PHASE, e.type)) throw new Error(`its log has an entry Leg does not know: ${e.type}`)
    if (e.type === 'requested') {
      if (e.envelope?.version !== ENVELOPE_VERSION) throw new Error(`its envelope is version ${e.envelope?.version}; Leg reads version ${ENVELOPE_VERSION}`)
      Object.assign(s, { envelope: e.envelope, envelope_sha: e.envelope_sha, created_at: e.at })
    }
    if (e.type === 'submitted') s.action_id = e.action_id
    if (e.type === 'approved') s.approval = { by: e.approved_by ?? null, action_id: e.action_id ?? null, at: e.at }
    if (e.lease_until) s.lease_until = e.lease_until
    if (e.type === 'completed' || e.type === 'failed') s.evidence = e.evidence ?? null
    if (e.reason || ['blocked', 'completed', 'failed'].includes(e.type)) s.reason = e.reason ?? e.summary ?? null
    if (PHASE[e.type]) { s.phase = PHASE[e.type]; s.at = e.at }
  }
  if (!s.envelope) throw new Error('its log does not start with a request')
  return s
}

// What stops a recorded completion from being taken as one. An empty list is
// not a verification: it says the record agrees with what was approved.
export function completionProblems(s) {
  const out = []
  const { envelope: env, evidence: ev, approval } = s
  if (!approval) out.push('no approval is recorded before the completion')
  else {
    if (!s.action_id || approval.action_id !== s.action_id) out.push('the recorded approval is for a different action than the one this request submitted')
    if (!/^usr_/.test(approval.by ?? '')) out.push('the recorded approver is not a person')
  }
  if (!ev || typeof ev !== 'object') return [...out, 'the completion carries no evidence']
  const write = env.repo?.access === 'write'
  if (write && !SHA_RE.test(ev.commit ?? '')) out.push('it had write access and names no commit')
  if (!write && ev.commit) out.push('it was read only and names a commit')
  if (env.repo?.base && ev.baseline !== env.repo.base) out.push('its baseline is not the commit that was approved')
  if (ev.commit && !(ev.checked_by_ledger ?? []).includes('commit')) out.push('the ledger did not check the commit')
  const tests = Array.isArray(ev.tests) ? ev.tests : []
  for (const t of tests) if (t.exit_code !== 0) out.push(`it reports "${t.command}" exiting ${t.exit_code ?? 'without a code'}`)
  for (const c of env.verify ?? []) if (!tests.some((t) => t.command === c)) out.push(`the required check "${c}" has no result`)
  for (const k of ['ci', 'deployment']) if (env.requires?.[k] && ev[k]?.status !== 'success') out.push(`it needed ${k} evidence and has none that passed`)
  return out
}

const STATUS = {
  requested: 'requested', submitted: 'requested', approved: 'approved', sent: 'approved', undelivered: 'blocked', running: 'running',
  blocked: 'blocked', completed: 'completed', failed: 'failed', lapsed: 'blocked', denied: 'denied', expired: 'expired', cancelled: 'cancelled',
}
const NOTE = {
  requested: 'Recorded, and not sent for approval yet.', submitted: 'Waiting for your approval in DashClaw.', approved: 'Approved. It has not been sent yet.',
  sent: 'Approved and sent. Nobody has picked it up yet.', undelivered: 'Approved, but the delivery failed.', lapsed: 'The agent that took it stopped answering.',
}

export function handoffEvent(task, s, now = Date.now()) {
  const env = s.envelope
  const expires = time(env.expires_at)
  const pending = s.phase === 'requested' || s.phase === 'submitted'
  // the envelope carries its own deadline: an overdue request can no longer be
  // approved, whether or not the ledger has been swept since
  const overdue = pending && expires !== null && expires <= now
  const problems = s.phase === 'completed' ? completionProblems(s) : []
  const quiet = s.phase === 'running' && s.lease_until && time(s.lease_until) <= now
  const ev = s.evidence && typeof s.evidence === 'object' ? s.evidence : null
  const checked = ev?.checked_by_ledger ?? []
  const status = overdue ? 'expired' : problems.length ? 'claimed' : STATUS[s.phase]
  return {
    ...event({
      id: `agent-comms:${task}`, source: 'agent-comms', kind: 'handoff', status,
      needs_you: ['blocked', 'claimed', 'failed'].includes(status) || (s.phase === 'submitted' && !overdue),
      title: env.instruction, who: `${env.from} to ${env.to}`, project: baseName(env.repo?.path),
      detail: overdue ? 'Its deadline passed before anyone approved it.' : quiet ? 'It has not reported since its time slot ran out.' : NOTE[s.phase] ?? s.reason,
      at: s.at, created_at: s.created_at, expires_at: pending ? expires : null, problems,
      evidence: [
        { label: 'Handoff', value: task },
        { label: 'Access', value: `${env.repo?.access ?? 'unknown'}${env.repo?.paths?.length ? `: ${env.repo.paths.join(', ')}` : ''}` },
        s.approval ? { label: 'Approved by', value: s.approval.by, checked_by: 'the handoff ledger' } : null,
        ev?.commit ? { label: 'Commit', value: `${String(ev.commit).slice(0, 12)}, ${ev.changed_files_total ?? 0} files`, checked_by: checked.includes('commit') ? 'the handoff ledger' : null } : null,
        ...(Array.isArray(ev?.tests) ? ev.tests.map((t) => ({ label: 'Test', value: `${t.command} exited ${t.exit_code}`, checked_by: `nobody; reported by ${env.to}` })) : []),
        ev?.tests_not_applicable ? { label: 'No tests', value: ev.tests_not_applicable, checked_by: `nobody; reported by ${env.to}` } : null,
      ],
      refs: s.action_id ? [`dashclaw:${s.action_id}`] : [],
    }),
    binding: s.phase === 'submitted' && !overdue ? { action_id: s.action_id, key: `handoff:${task}:${s.envelope_sha}` } : null,
  }
}

export default {
  id: 'agent-comms', label: 'Agent handoffs', contract: 1, ttlMs: 5000,
  reads: 'team/tasks/hnd-*/handoff-log',
  capabilities: { inbox: 'read', approve: 'in DashClaw only', send: 'not from Leg' },
  where: (cfg) => cfg?.path ?? null,
  async read(cfg, { now = Date.now() } = {}) {
    let dirs
    try { dirs = (await readdir(join(cfg.path, 'tasks'), { withFileTypes: true })).filter((d) => d.isDirectory() && TASK_RE.test(d.name)).map((d) => d.name) } catch { throw new SourceError('its tasks folder is gone') }
    const events = []
    let unreadable = 0
    let tasks = dirs
    if (dirs.length > MAX_TASKS) {
      const at = new Map(await Promise.all(dirs.map(async (d) => [d, await stat(join(cfg.path, 'tasks', d, 'handoff-log')).then((s) => s.mtimeMs, () => 0)])))
      tasks = [...dirs].sort((a, b) => at.get(b) - at.get(a)).slice(0, MAX_TASKS)
    }
    for (const task of tasks) {
      try {
        const e = handoffEvent(task, foldHandoff(await readLog(join(cfg.path, 'tasks', task, 'handoff-log'))), now)
        if (e.needs_you || (time(e.at) ?? now) >= now - HISTORY_MS) events.push(e)
      } catch (err) {
        if (err.code === 'ENOENT') continue
        unreadable += 1
        events.push(event({ id: `agent-comms:${task}`, source: 'agent-comms', kind: 'handoff', status: 'unreadable', needs_you: true, title: `Handoff ${task}`, detail: err instanceof SyntaxError ? 'Its log holds a file that is not JSON.' : `Leg cannot read it: ${err.message}.` }))
      }
    }
    return {
      events, complete: tasks.length === dirs.length, volume: { read: tasks.length, total: dirs.length },
      note: [
        unreadable ? `${unreadable} of ${tasks.length} handoffs could not be read.` : null,
        tasks.length < dirs.length ? `Only the ${tasks.length} that changed last of ${dirs.length} handoffs were read; an older one may still be waiting.` : null,
      ].filter(Boolean).join(' ') || null,
    }
  },
}
