// declick: which tool adapters this machine has, and which last failed. Read
// from its state folder, not its CLI, which needs a newer Node than Leg does.
//
// Only names, engines and counts leave here. A manifest's source can hold a
// private address and a failure's text can hold anything, so neither is shown.
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SourceError, text } from '../contract.mjs'

const NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const MANIFEST_VERSIONS = [1]

async function json(path) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return null }
}

// The verbs with a recorded failure, among those the adapter still has.
function failingVerbs(record, verbs) {
  if (!record || typeof record !== 'object') return []
  const names = record.failures && typeof record.failures === 'object' ? Object.keys(record.failures) : typeof record.verb === 'string' ? [record.verb] : []
  return names.filter((n) => verbs.includes(n))
}

export default {
  id: 'declick', label: 'declick tools', contract: 1, ttlMs: 30_000,
  reads: 'manifest.json and last-error.json of each adapter',
  capabilities: { tools: 'list', run: 'not from Leg' },
  where: (cfg) => cfg?.path ?? null,
  async read(cfg) {
    let names
    try { names = (await readdir(cfg.path, { withFileTypes: true })).filter((d) => d.isDirectory() && NAME_RE.test(d.name)).map((d) => d.name) } catch { throw new SourceError('its folder is gone') }
    const tools = []
    let unknown = 0
    for (const name of names) {
      const m = await json(join(cfg.path, name, 'manifest.json'))
      if (!m) continue
      if (!MANIFEST_VERSIONS.includes(m.manifestVersion)) { unknown += 1; continue }
      const verbs = (Array.isArray(m.verbs) ? m.verbs : []).map((v) => v?.name).filter(Boolean)
      tools.push({ name, engine: text(m.engine, 30), verbs: verbs.length, failing: failingVerbs(await json(join(cfg.path, name, 'last-error.json')), verbs).map((v) => text(v, 60)) })
    }
    if (!tools.length && !unknown) throw new SourceError('no declick adapters are in that folder')
    return {
      events: [], complete: true, volume: { read: tools.length, total: tools.length + unknown },
      health: { tools }, note: unknown ? `${unknown} ${unknown === 1 ? 'adapter uses' : 'adapters use'} a manifest version Leg does not know.` : null,
    }
  },
}
