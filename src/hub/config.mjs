// Which other systems Leg may read. Nothing is read until it is named here:
// LEG_HOME/hub.json, Leg's own file, written by `leg hub connect` or the
// Health page. No secret is ever stored in it. The DashClaw key stays in the
// LEG_HUB_DASHCLAW_KEY variable of the process that runs the board.
//
// DASHCLAW_URL and DASHCLAW_API_KEY are deliberately NOT read here. They belong
// to the write sync (src/sync/dashclaw.mjs), and a machine can carry several
// DashClaw instances: a shell value that names the wrong one would show an
// empty inbox that looks like good news.
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { home } from '../store.mjs'
import { writeJsonAtomic } from '../fsx.mjs'
import { SourceError } from './contract.mjs'

export const DASHCLAW_KEY_ENV = 'LEG_HUB_DASHCLAW_KEY'
export const hubFile = () => join(home(), 'hub.json')

const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }

export function readHubConfig() {
  try {
    const c = JSON.parse(readFileSync(hubFile(), 'utf8'))
    return c && typeof c.sources === 'object' && c.sources ? c.sources : {}
  } catch { return {} }
}

// Only a plain https origin, or http on this machine: the key goes with it.
export function dashclawUrl(value) {
  let u
  try { u = new URL(String(value)) } catch { throw new SourceError('that is not a URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  if (u.username || u.password) throw new SourceError('leave the user name and password out of the DashClaw URL')
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new SourceError('the DashClaw URL must be https, or http on this machine')
  return u.origin
}

// Each path source names the files that prove the folder is what it claims.
const FOLDERS = {
  'agent-comms': (p) => [p, join(p, 'team')].find((d) => isDir(join(d, 'tasks')) && existsSync(join(d, 'PROTOCOL.md'))),
  agnostic: (p) => (isDir(join(p, 'engine', 'doctor')) && isDir(join(p, 'storage')) ? p : undefined),
  declick: (p) => (isDir(p) ? p : undefined),
}
const EXPECTED = {
  'agent-comms': 'the agent-comms folder (it holds team/PROTOCOL.md and team/tasks)',
  agnostic: 'the agnostic-ai checkout (it holds engine/doctor and storage)',
  declick: 'the declick home (usually .declick in your user folder)',
}
export const PATH_SOURCES = Object.freeze(Object.keys(FOLDERS))
export const CONNECTABLE = Object.freeze(['dashclaw', ...PATH_SOURCES])

export function resolveSource(id, value) {
  if (id === 'dashclaw') return { url: dashclawUrl(value) }
  if (!Object.hasOwn(FOLDERS, id)) throw new SourceError(`unknown source "${id}" (${CONNECTABLE.join(', ')})`)
  const given = String(value ?? '').trim() || (id === 'declick' ? join(homedir(), '.declick') : '')
  if (!given) throw new SourceError(`give the folder: ${EXPECTED[id]}`)
  // looking at a network path is already a connection to somebody else's machine
  if (/^[\\/]{2}/.test(given)) throw new SourceError('give a folder on this machine, not a network path')
  if (!isAbsolute(given)) throw new SourceError('give the full path of the folder')
  const found = FOLDERS[id](resolve(given))
  if (!found) throw new SourceError(`that folder is not ${EXPECTED[id]}`)
  return { path: found }
}

export function connectSource(id, value) {
  const entry = resolveSource(id, value)
  writeJsonAtomic(hubFile(), { version: 1, sources: { ...readHubConfig(), [id]: entry } })
  return entry
}

export function disconnectSource(id) {
  if (!CONNECTABLE.includes(id)) throw new SourceError(`unknown source "${id}" (${CONNECTABLE.join(', ')})`)
  const sources = { ...readHubConfig() }
  const had = Object.hasOwn(sources, id)
  delete sources[id]
  writeJsonAtomic(hubFile(), { version: 1, sources })
  return had
}
