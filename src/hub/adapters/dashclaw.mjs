// DashClaw: the approvals waiting for a person, read from GET /api/actions.
//
// Read only. Leg never posts a decision: DashClaw checks who may approve and
// that the approver is not the requester, and only its own page can. So a row
// links there and carries the action id to match.
//
// One thing the reader should know: that GET lets DashClaw expire overdue
// requests, as opening its own Approvals page does. Leg asks only while
// somebody has a board page open, at most once a minute.
import http from 'node:http'
import https from 'node:https'
import { SourceError, event, time } from '../contract.mjs'
import { DASHCLAW_KEY_ENV, dashclawUrl } from '../config.mjs'

const LIMIT = 50
const MAX_BYTES = 4 * 1024 * 1024

function get(url, key, timeoutMs) {
  const client = url.startsWith('https:') ? https : http
  return new Promise((res, rej) => {
    // native http follows no redirect, so the key never leaves this origin
    const req = client.get(url, { headers: { 'x-api-key': key, Accept: 'application/json', Connection: 'close' }, timeout: timeoutMs }, (r) => {
      let body = ''
      r.setEncoding('utf8')
      r.on('data', (c) => { body += c; if (body.length > MAX_BYTES) req.destroy(new Error('the answer is too large')) })
      r.on('end', () => res({ status: r.statusCode, body }))
      r.on('error', rej)
    })
    req.on('timeout', () => req.destroy(new Error(`no answer in ${Math.round(timeoutMs / 1000)} s`)))
    req.on('error', rej)
  })
}

export function rowsToEvents(actions, { origin, now }) {
  const out = []
  for (const a of actions) {
    if (!a || typeof a.action_id !== 'string' || a.status !== 'pending_approval') continue
    const expires = time(a.approval_expires_at)
    const expired = expires !== null && expires <= now
    out.push({
      ...event({
        id: `dashclaw:${a.action_id}`, source: 'dashclaw', kind: 'approval',
        status: expired ? 'expired' : 'requested', needs_you: !expired,
        title: a.declared_goal ?? a.action_type ?? 'An action asks for approval',
        detail: typeof a.gating_reason === 'string' ? a.gating_reason : null, who: a.agent_id,
        at: a.created_at, created_at: a.created_at, expires_at: expires,
        evidence: [
          { label: 'Action', value: a.action_id },
          a.action_type ? { label: 'Type', value: a.action_type } : null,
          Number.isFinite(a.risk_score) ? { label: 'Risk score', value: String(a.risk_score) } : null,
        ],
        links: expired ? [] : [{ label: 'Review in DashClaw', href: `${origin}/approvals`, external: true }],
        refs: [`dashclaw:${a.action_id}`],
      }),
      // which exact request this approval is for, when the source says
      binding: typeof a.idempotency_key === 'string' ? a.idempotency_key : null,
    })
  }
  return out
}

export default {
  id: 'dashclaw', label: 'DashClaw approvals', contract: 1, ttlMs: 60_000,
  reads: 'GET /api/actions?status=pending_approval',
  capabilities: { inbox: 'read', approve: 'in DashClaw only' },
  where: (cfg) => (cfg?.url ? new URL(cfg.url).host : null),
  async read(cfg, { now = Date.now(), timeoutMs = 6000 } = {}) {
    const origin = dashclawUrl(cfg.url) // hub.json can be edited by hand, and the key goes there
    const { host } = new URL(origin)
    const key = process.env[DASHCLAW_KEY_ENV]
    if (!key) throw new SourceError(`${DASHCLAW_KEY_ENV} is not set here. Set it where you start the board`)
    let r
    try { r = await get(`${origin}/api/actions?status=pending_approval&limit=${LIMIT}`, key, timeoutMs) } catch (err) { throw new SourceError(`could not reach ${host}: ${err.message}`) }
    if (r.status === 401 || r.status === 403) throw new SourceError(`${host} refused the key (${r.status}). Check that the key belongs to this DashClaw`)
    if (r.status !== 200) throw new SourceError(`${host} answered ${r.status}`)
    let body = null
    try { body = JSON.parse(r.body) } catch { /* judged on the next line */ }
    if (!Array.isArray(body?.actions)) throw new SourceError(`${host} did not send the actions list Leg knows how to read`)
    const read = body.actions.length
    const total = Number.isFinite(Number(body.total)) ? Math.max(read, Number(body.total)) : read
    return {
      events: rowsToEvents(body.actions, { origin, now }),
      complete: total <= read, volume: { read, total },
      note: total > read ? `Showing ${read} of ${total} pending approvals.` : null,
    }
  },
}
