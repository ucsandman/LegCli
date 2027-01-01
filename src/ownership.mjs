// A PID identifies a slot. Creation time identifies the process occupying it.
// Never use an inconclusive probe as permission to take over or send a signal.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonOr } from './fsx.mjs'

const validPid = (pid) => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff
let ownBirth
export function birthOf(pid) {
  if (!validPid(pid)) return null
  if (pid === process.pid && ownBirth) return ownBirth
  const options = { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
  try {
    let value
    if (process.platform === 'win32') {
      const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const query = '[Diagnostics.Process]::GetProcessById(' + pid + ').StartTime.ToUniversalTime().Ticks'
      const ticks = execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command', query], options).trim()
      if (/^\d{17,19}$/.test(ticks)) value = 'win:' + ticks
    } else if (process.platform === 'linux') {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
      const start = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
      if (boot && /^\d+$/.test(start)) value = 'linux:' + boot + ':' + start
    } else {
      const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], options).trim()
      if (start) value = 'ps:' + start
    }
    if (pid === process.pid && value) ownBirth = value
    return value ?? null
  } catch { return null }
}

export function processState(pid, birth) {
  if (!validPid(pid)) return 'unknown'
  try { process.kill(pid, 0) } catch (err) { return err.code === 'ESRCH' ? 'gone' : 'unknown' }
  if (!birth || typeof birth !== 'string') return 'unknown'
  const actual = birthOf(pid)
  if (!actual || actual.split(':')[0] !== birth.split(':')[0]) return 'unknown'
  if (actual === birth) return 'live'
  // A malformed timestamp is not proof of a different process.
  if (/^win:\d{17,19}$/.test(birth) || /^linux:[\da-f-]{36}:\d+$/.test(birth)) return 'reused'
  return 'unknown'
}

export function readClaim(dir) {
  const path = join(dir, 'driver.lock')
  const value = readJsonOr(path, { tries: 10 })
  return value === null && existsSync(path) ? { unread: 'invalid' } : value
}

export function claimOwner(id, claim) {
  if (claim === null) return null
  if (typeof claim?.token !== 'string' || !claim.token || claim.card_id !== id || typeof claim.birth !== 'string' || !claim.birth) return 'unknown'
  const state = processState(claim.pid, claim.birth)
  return state === 'live' ? claim.pid : state === 'unknown' ? 'unknown' : null
}

export const STARTUP_MS = 30000
export function startupExpired(run, now = Date.now()) {
  const start = Date.parse(run.started_at)
  return !Number.isFinite(start) || start > now || now - start >= STARTUP_MS
}

export function runOwner(run, role) {
  const pid = run[role + '_pid']
  const birth = run[role + '_birth']
  if (run.run_id && (!run.card_id || !run.run || !birth)) return 'unknown'
  return processState(pid, birth)
}

export function ownershipProblem(run) {
  if (run.unread) return 'The run receipt is missing or unreadable.'
  if (run.status === 'uncertain') return run.reason || 'The launch outcome is unknown.'
  if (!['launching', 'running'].includes(run.status)) return null
  if (!run.supervisor_pid || (run.status === 'launching' && startupExpired(run))) return 'Supervisor registration is incomplete.'
  const state = runOwner(run, 'supervisor')
  if (state === 'unknown') return 'Supervisor ownership cannot be verified.'
  if (state !== 'live' && (!run.agent_pid || !['gone', 'reused'].includes(runOwner(run, 'agent')))) {
    return 'The supervisor was lost and the agent may still be working.'
  }
  return null
}
