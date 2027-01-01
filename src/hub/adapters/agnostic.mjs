// Agnostic AI: harness version, what it installed where, the last doctor
// verdict, guard coverage and the learning loop, read from the files its own
// jobs leave behind.
//
// Leg does not run the doctor. A full run reaches the network and its port
// check can re-capture files inside that checkout, so it is the owner's to
// start there. The verdict shown here is the one the harness's own digest
// recorded, with its age.
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { SourceError, iso, text, time } from '../contract.mjs'

const HOUR = 3600000
const DIGEST_MAX_AGE = 26 * HOUR // its job runs daily
const LEARNING_MAX_AGE = 49 * HOUR

async function json(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null }
}
const num = (v) => (Number.isFinite(v) ? v : null)
const old = (at, max, now) => { const t = time(at); return t === null || now - t > max }

// A check that looked at nothing has not passed, whatever it says.
function verdict(source, failed) {
  if (!source) return 'unknown'
  if (source.ok !== true || !num(source.count) || failed === null) return 'unknown'
  return failed > 0 ? 'failing' : 'passing'
}

export function healthFrom({ pkg, report, distill, prune, digest }, now) {
  const targets = Object.values(report?.targets ?? {}).filter((t) => t && t.installed)
  const doctor = digest?.sources?.doctor ?? null
  const canary = digest?.sources?.canary ?? null
  const guardFail = canary ? num(canary.guardFalse) : null
  const s = distill?.stats ?? null
  return {
    version: text(pkg?.version, 40),
    installed: report ? {
      at: iso(report.appliedAt), clients: targets.length,
      in_step: targets.filter((t) => ['synced', 'source'].includes(t.status)).length,
      behind: targets.filter((t) => t.status === 'stale').map((t) => text(t.name ?? t.id, 60)),
      partial: targets.filter((t) => t.status === 'skipped').map((t) => text(t.name ?? t.id, 60)),
    } : null,
    resources: report?.bundle?.components ? Object.fromEntries(Object.entries(report.bundle.components).filter(([, n]) => Number.isFinite(n))) : null,
    doctor: { state: verdict(doctor, num(doctor?.failed)), checks: num(doctor?.count), failed: num(doctor?.failed), at: iso(digest?.ts), stale: old(digest?.ts, DIGEST_MAX_AGE, now) },
    guards: { state: verdict(canary, guardFail), probes: num(canary?.count), not_denying: guardFail, at: iso(digest?.ts), stale: old(digest?.ts, DIGEST_MAX_AGE, now) },
    learning: s ? {
      at: text(distill.date, 40), stale: old(distill.date, LEARNING_MAX_AGE, now),
      principles: num(s.activeCorePrinciples), ceiling: num(s.principlesCeiling), candidates: num(s.candidatesTotal),
      proposed: num(s.candidateRulesCount), over_ceiling: prune?.status === 'OVER_CEILING',
    } : null,
    red: (Array.isArray(digest?.red) ? digest.red : []).slice(0, 5).map((r) => text(r.text, 200)).filter(Boolean),
  }
}

export default {
  id: 'agnostic', label: 'Agnostic AI harness', contract: 1, ttlMs: 30_000,
  reads: 'package.json, storage/*.json and the harness digest',
  capabilities: { health: 'read', doctor: 'last result only', sync: 'not from Leg' },
  where: (cfg) => cfg?.path ?? null,
  async read(cfg, { now = Date.now() } = {}) {
    const store = join(cfg.path, 'storage')
    const digestFile = cfg.digest ?? join(homedir(), '.claude', 'state', 'opening-move', 'digest.json')
    const [pkg, report, distill, prune, digest] = await Promise.all([
      json(join(cfg.path, 'package.json')), json(join(store, 'harness-report.json')), json(join(store, 'distill-digest.json')),
      json(join(store, 'prune-report.json')), json(digestFile),
    ])
    const found = [report, distill, prune, digest].filter(Boolean).length
    if (!found) throw new SourceError('none of its state files could be read')
    const health = healthFrom({ pkg, report, distill, prune, digest }, now)
    const stale = [health.doctor.at && health.doctor.stale ? 'the doctor result' : null, health.learning?.stale ? 'the learning run' : null].filter(Boolean)
    return {
      events: [], complete: true, health, volume: { read: found, total: 4 },
      stale: stale.length > 0, note: stale.length ? `Out of date: ${stale.join(' and ')}.` : found < 4 ? `${found} of its 4 state files could be read.` : null,
    }
  },
}
