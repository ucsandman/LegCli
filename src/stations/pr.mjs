// pr — the opt-in land mode. Instead of fast-forwarding trunk, build the
// `gh pr create` argv and run it through BATON_GH_BIN. This run never
// executes a real gh (hard stop: no remotes); tests point BATON_GH_BIN at a
// stub that logs its argv and prints a URL.
//
// Opening a pull request happens outside this machine, so the attempt is
// written down BEFORE gh runs. After an attempt that did not end in a URL (cut
// off, or gh failed, which can also happen on the way back) nobody here knows
// whether the pull request exists, so the next attempt asks the destination
// first, with a read. Found: that one is used. Not there: one is opened. No
// answer: nothing is opened and a person decides.
import { spawnSync } from 'node:child_process'
import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { branchName } from '../worktree.mjs'
import { scrub } from '../runner.mjs'
import { readJsonOr, writeJsonAtomic } from '../fsx.mjs'

const attemptFile = (runDir) => join(runDir, 'pr-attempt.json')
// One that is there and cannot be read counts as cut off: GitHub is asked before
// another request is opened.
export function readPrAttempt(runDir) {
  const a = readJsonOr(attemptFile(runDir))
  if (!a?.unread) return a
  let at = null
  try { at = statSync(attemptFile(runDir)).mtime.toISOString() } catch { /* then its age is unknown, and it is asked about all the same */ }
  return { state: 'started', at }
}
// A person asked for the card again. What was tried before is kept: a pull
// request that is still open is the card's, and only a closed one is replaced.
export function clearPrAttempt(runDir) {
  const prior = readPrAttempt(runDir)
  if (prior) writeJsonAtomic(attemptFile(runDir), { ...prior, asked_again: true })
}

// how long a request that was cut off may still be on its way
const SETTLE_MS = 120000
function gh(bin, argv, cwd, timeout) {
  const viaNode = /\.(mjs|cjs|js)$/.test(bin)
  return spawnSync(viaNode ? process.execPath : bin, viaNode ? [bin, ...argv] : argv, { cwd, windowsHide: true, encoding: 'utf8', timeout, env: process.env })
}

// The pull requests this card's branch already has, newest first, or null when
// the destination gave no answer Leg can read.
function existing(bin, card) {
  const r = gh(bin, ['pr', 'list', '--head', branchName(card.card_id), '--base', card.trunk || 'main', '--state', 'all', '--json', 'number,url,state'], card.worktree ?? card.repo, 20000)
  if (r.status !== 0) return null
  try {
    const list = JSON.parse(r.stdout)
    return Array.isArray(list) && list.every((p) => typeof p?.url === 'string' && typeof p.state === 'string') ? list : null
  } catch { return null }
}

export function prArgv({ card, bodyFile }) {
  return ['pr', 'create', '--base', card.trunk || 'main', '--head', branchName(card.card_id), '--title', card.title || card.card_id, '--body-file', bodyFile]
}

export function prBody(card, bundleSummary = '') {
  return `## Task\n\n${card.task}\n\n## Leg\n\ncard ${card.card_id}, pipeline ${card.pipeline.map((s) => s.name).join(' → ')}\n\n${bundleSummary ? `## Handoff summary\n\n${bundleSummary}\n` : ''}`
}

export function openPr({ card, runDir, bundleSummary = '' }) {
  const bin = (process.env.LEG_GH_BIN || process.env.BATON_GH_BIN)
  if (!bin) return { ok: false, error: 'LEG_GH_BIN or BATON_GH_BIN is not set; pr land mode is stub-only in this build (no live gh)' }
  const prior = readPrAttempt(runDir)
  if (prior?.state === 'opened' && !prior.asked_again) return { ok: true, url: prior.url, argv: prior.argv, reused: true }
  mkdirSync(runDir, { recursive: true })
  const bodyFile = join(runDir, 'pr-body.md')
  const argv = prArgv({ card, bodyFile })
  const record = (state, extra = {}) => writeJsonAtomic(attemptFile(runDir), { state, at: new Date().toISOString(), argv, ...extra })
  if (prior && prior.state !== 'not_started') {
    const there = existing(bin, card)
    if (!there) return { ok: false, uncertain: true, error: 'an earlier attempt did not finish, and GitHub could not be asked whether it opened one' }
    const mine = there.find((p) => p.state === 'OPEN') ?? (prior.asked_again ? null : there[0])
    if (mine) { record('opened', { url: mine.url }); return { ok: true, url: mine.url, argv, reused: true } }
    if (prior.state === 'started' && Date.now() - (Date.parse(prior.at) || 0) < SETTLE_MS) return { ok: false, uncertain: true, error: 'an earlier attempt was cut off moments ago and may still arrive' }
  }
  writeFileSync(bodyFile, prBody(card, bundleSummary))
  record('started')
  const r = gh(bin, argv, card.worktree ?? card.repo, 60000)
  // no exit code means gh was cut off, not that it refused
  if (r.status === null && r.error?.code !== 'ENOENT') return { ok: false, uncertain: true, error: scrub(r.error?.message || 'gh was cut off').slice(0, 300), argv }
  if (r.error || r.status !== 0) record(r.error?.code === 'ENOENT' ? 'not_started' : 'refused')
  if (r.error || r.status !== 0) return { ok: false, error: scrub(r.error?.message || r.stderr || r.stdout).slice(0, 300), argv }
  const url = (r.stdout.match(/https?:\/\/\S+/) || [null])[0]
  record('opened', { url })
  return { ok: true, url, argv, stdout: r.stdout.trim() }
}
