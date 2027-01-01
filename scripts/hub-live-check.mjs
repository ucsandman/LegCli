// Opens the inbox once against a live DashClaw and says what came back, in
// counts. It can only read: any other kind of request is refused in this
// process, before it is sent. No goal, agent, id or key is printed.
//
//   node scripts/hub-live-check.mjs <https://your-dashclaw> [--role member|admin]
//
// The key is read from LEG_HUB_DASHCLAW_KEY. A key that can do more than read is
// not used for the inbox unless you name its role, so that is your decision.
import http from 'node:http'
import https from 'node:https'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [url, flag, named] = process.argv.slice(2)
const allowed = flag === '--role' ? named : 'readonly'
const sent = []
for (const m of [http, https]) {
  const { get } = m
  m.get = (...a) => { sent.push(`GET ${new URL(a[0]).pathname}`); return get(...a) }
  m.request = () => { throw new Error('this check only reads') }
}
globalThis.fetch = () => { throw new Error('this check only reads') }

const home = mkdtempSync(join(tmpdir(), 'leg-live-check-'))
process.env.LEG_HOME = home
process.env.BATON_HOME = home
const done = (code, line) => { console.log(line); console.log(`requests sent: ${sent.join(', ') || 'none'}`); rmSync(home, { recursive: true, force: true }); process.exitCode = code }

const { dashclawUrl } = await import('../src/hub/config.mjs')
const { createHub } = await import('../src/hub/inbox.mjs')
const origin = dashclawUrl(url)
const key = process.env.LEG_HUB_DASHCLAW_KEY ?? ''
const answer = await new Promise((res, rej) => {
  (origin.startsWith('https:') ? https : http).get(`${origin}/api/keys`, { headers: { 'x-api-key': key }, timeout: 10000 }, (r) => {
    let body = ''
    r.on('data', (c) => { body += c })
    r.on('end', () => res({ status: r.statusCode, body }))
  }).on('error', rej)
})
const mine = answer.status === 200 ? JSON.parse(answer.body).keys.find((k) => !k.revoked_at && k.key_prefix && key.startsWith(k.key_prefix.replace(/[.…]+$/, ''))) : null
// a key the list does not name is the instance's own, and that one is always admin
const role = mine?.role ?? 'admin'
if (answer.status !== 200) done(1, `${new URL(origin).host} answered ${answer.status} to this key`)
else if (role !== allowed) done(3, `this key's role is ${role}, which can do more than read. Nothing was opened. To use it anyway, add: --role ${role}`)
else {
  writeFileSync(join(home, 'hub.json'), JSON.stringify({ v: 1, sources: { dashclaw: { url: origin } } }))
  const d = await createHub().inbox()
  const s = d.sources.find((x) => x.id === 'dashclaw')
  const rows = [...d.needs, ...d.active, ...d.recent].filter((e) => e.source === 'dashclaw')
  const count = (f) => rows.filter(f).length
  if (s.state !== 'ok') done(1, `DashClaw could not be read: ${s.error}`)
  else done(count((e) => !e.id || !e.title || !e.at) || rows.length !== s.events ? 1 : 0, [`${s.where}, key role ${role}`, `pending rows sent: ${s.volume.read} of ${s.volume.total}`,
    `shown in the inbox: ${rows.length} (${count((e) => e.needs_you)} need a person, ${count((e) => e.status === 'expired')} expired)`,
    `with a time limit: ${count((e) => e.expires_at)}, with a link to the review page: ${count((e) => e.links?.some((l) => l.href === `${origin}/approvals`))}, with no id, title or time: ${count((e) => !e.id || !e.title || !e.at)}`].join('\n'))
}
