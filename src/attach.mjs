// attach — `leg claude|codex|agy [args…]`: the normal interactive agent in
// this terminal, with Leg alongside it. Leg (1) makes sure the board is
// up and opens it once, (2) registers the session so it shows on the board,
// (3) taps the agent for usage (claude: hooks + status line via --settings;
// codex: its rollout file; agy: its log), (4) polls git for the files the
// session touches, (5) keeps the handoff bundle current, and (6) on a usage
// limit saves the bundle, stops the agent, and starts the next option in the
// same terminal from that bundle. Subscription logins only: API keys are
// stripped from the child environment (src/env.mjs).
import http from 'node:http'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sanitizeEnv } from './env.mjs'
import { git, status as gitStatus } from './git.mjs'
import { home, ledgerUpdate, readCard, listCards } from './store.mjs'
import { loadResume } from './handoff.mjs'
import { askWhy, foundLines, lookFirst, lookHow, lookWhy, terminalNotes, terminalOutside } from './outside.mjs'
import { worktreePath } from './worktree.mjs'
import { get as getAdapter } from './adapters/index.mjs'
import { onPath } from './adapters/common.mjs'
import { SUPERVISED_AGENTS, HANDOFF_ORDER_CAPABILITY, newSessionId, createSession, readSession, updateSession, appendEvent, takeControl, clearControl, sessionDir, listSessions, reapLost, isActive, workRoot } from './sessions.mjs'
import { ensure as ensureWorktree, remove as removeWorktree } from './worktree.mjs'
import { canonPath, realPath, writeJsonAtomic } from './fsx.mjs'
import { whoami, readShare, isOn as shareIsOn } from './share.mjs'
import { readAccounts, envFor, refreshAccount } from './accounts.mjs'
import { recordUsage, markLimited, chooseNext, candidates, fmtReset, WARN_PCT, readUsage, usageIsStale, boardIsPolling, isAvailable, wallActive, rungLabel, skipLine, keepsConversation as keepsConversationRule } from './usage.mjs'
import { entitlement, allows, describe as describeLicense } from './license.mjs'
import { writeSettings, userStatusLine, transcriptTail as claudeTail, modelAlias, modelFromTranscript, printable } from './taps/claude.mjs'
import { modelFlagFor } from './buckets.mjs'
import { ensureTrust, trustLine } from './trust.mjs'
import { findRollout, createTail, parseLines, readCodexUsage, transcriptTail as codexTail } from './taps/codex.mjs'
import { fetchClaudeUsage } from './taps/claude-usage.mjs'
import { scanLog, promptsSince, logSize } from './taps/agy.mjs'
import { fetchGrokUsage, scanLog as scanGrokLog, promptsSince as grokPromptsSince } from './taps/grok.mjs'
import { saveSessionBundle, saveSessionBundleAsync, resumePrompt, sessionCommitDelta } from './bundle.mjs'
import { endSessionPointer } from './resume.mjs'
import { openBoard, pidfile, INSTALL_HINT } from './launcher.mjs'
import { LAYOUT } from './accounts.mjs'
import { captureLive } from './live-capture.mjs'
import { waitForReset, fmtCountdown } from './wait.mjs'
import { readPreferences, normalizeHandoffOrder, ladderFor, resolveAutoApprove } from './preferences.mjs'
import { prepareHarnessForHandoff, harnessLine } from './harness/index.mjs'
import { insideKnownStore } from './history/index.mjs'

const SRC = dirname(fileURLToPath(import.meta.url))
function resolveServer() {
  const wtMatch = /[\\/]\.(?:leg|baton)-worktrees(?:[\\/].*)?$/.exec(SRC)
  if (wtMatch) {
    const root = SRC.slice(0, wtMatch.index)
    const mainServer = join(root, 'src', 'server.mjs')
    if (existsSync(mainServer)) return mainServer
  }
  return join(SRC, 'server.mjs')
}
const SERVER = resolveServer()
const POLL_MS = Number(process.env.LEG_ATTACH_POLL_MS || process.env.BATON_ATTACH_POLL_MS || 2000)
const GIT_EVERY = 3 // polls
const USAGE_MS = Number(process.env.LEG_USAGE_POLL_MS || process.env.BATON_USAGE_POLL_MS || 60000)
// One switch for every usage read in a leg's process tree, the board's poller
// and this terminal's fallback alike (src/server.mjs usageAgentsFor). The
// suites set it so no test asks a real endpoint about this machine's logins;
// the *_BIN stubs used to do that by accident, and switched polling off for
// real users who had simply moved their claude.
const NO_USAGE_POLL = (process.env.LEG_NO_USAGE_POLL || process.env.BATON_NO_USAGE_POLL) === '1'
const say = (line) => process.stderr.write(`[leg] ${line}\n`)

async function refreshCodexUsage(account, codexHome, { timeoutMs = 8000, signal = null } = {}) {
  const r = await readCodexUsage({ codexHome, timeoutMs, signal })
  if (!r.ok) return r
  const u = recordUsage('codex', account, { ...r.limits, facts: r.facts }, 'codex app-server account/rateLimits/read', { observed_at: r.observed_at, available: r.available })
  return { ...r, usage: u }
}

export function isCurrentLeg(session, { pid, agent, account }) {
  return Boolean(session && session.pid === pid && session.agent === agent && session.account === account)
}

// ---- board ----
// `unref`: the socket is not a reason for this process to stay alive. The
// board wait runs in the background now, and a pending health probe would
// otherwise keep a terminal whose agent has already exited on the loop for up
// to the four-second timeout.
function health(port, host = '127.0.0.1', { unref = false } = {}) {
  return new Promise((res) => {
    const req = http.get({ host, port, path: '/api/health', timeout: 4000 }, (r) => {
      let d = ''
      r.on('data', (c) => { d += c })
      r.on('end', () => {
        // 401 is a board: with share on, even health asks for a token
        if (r.statusCode === 401) return res({ ok: true, guarded: true })
        try { res(r.statusCode === 200 ? JSON.parse(d) : null) } catch { res(null) }
      })
    })
    if (unref) req.on('socket', (s) => s.unref())
    req.on('error', () => res(null)); req.on('timeout', () => { req.destroy(); res(null) })
  })
}

// Does anything own this port? A completed TCP connect is the question, so a
// board too busy to answer /api/health still counts as one. Nothing is sent.
function portTaken(port, host = '127.0.0.1') {
  return new Promise((res) => {
    const sock = net.connect({ host: host === '0.0.0.0' ? '127.0.0.1' : host, port })
    const done = (v) => { sock.destroy(); res(v) }
    sock.setTimeout(2000)
    sock.on('connect', () => done(true))
    sock.on('error', () => done(false))
    sock.on('timeout', () => done(false))
  })
}

export async function ensureBoard({ open = true, wait = true } = {}) {
  // with share on the board lives on the shared address, not loopback
  const share = readShare()
  const shared = shareIsOn(share)
  const port = shared ? share.port : Number(process.env.LEG_PORT || process.env.BATON_PORT || 4747)
  const host = shared ? share.bind : '127.0.0.1'
  const url = `http://${host}:${port}`
  if ((process.env.LEG_NO_BOARD || process.env.BATON_NO_BOARD) === '1') return { url: null, started: false, skipped: true }
  // A board that is already up is opened only when nobody is looking at it:
  // `viewers` is the count of browser tabs on its event stream (src/server.mjs
  // /api/health). Every `leg claude` used to open one more tab of a board that
  // was already on screen. A guarded board (share on, 401 on health) says no
  // count, and is opened as before.
  const h = await health(port, host)
  if (h) { if (open && !(Number.isFinite(h.viewers) && h.viewers > 0)) openBoard(url); return { url, started: false } }
  // A board that is merely busy misses the health deadline while still owning
  // the port. Treating that as "no board" spawned a second server that could
  // only die of EADDRINUSE, and the poll below then waited the full fifteen
  // seconds for a child already gone — the whole delay before the agent
  // starts, and the reason no browser ever opened. A listener on the port is
  // a board: attach to it and open it.
  if (await portTaken(port, host)) {
    say(`the board on ${url} is busy; attaching to it`)
    if (open) openBoard(url)
    return { url, started: false, busy: true }
  }
  mkdirSync(home(), { recursive: true })
  const logFd = (await import('node:fs')).openSync(join(home(), 'board.log'), 'a')
  const child = spawn(process.execPath, [SERVER], { detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd], env: { ...process.env, LEG_PORT: String(port), LEG_BIND: host, LEG_QUIET: '0', BATON_PORT: String(port), BATON_BIND: host, BATON_QUIET: '0' } })
  child.unref()
  // The agent starts NOW. This used to poll /api/health every 200 ms for up to
  // fifteen seconds before the human's agent got its first instruction, and a
  // board takes about 1.1 s to answer: 487 ms to the agent became 1280 ms on
  // the one terminal of the day that has to start a board (profile 2026-09-18,
  // §2, top-10 item 10). `settled` is how the caller can still make sure the
  // board it started got claimed before it exits.
  const settled = awaitBoard({ child, port, host, url, open, unref: !wait })
  // a caller that spawns a board and then exits (leg share on|off) must have the
  // pidfile before it returns, or `leg down` has nothing to stop
  if (wait) { const r = await settled; return { url, started: r.claimed, ...(r.failed ? { failed: true } : {}) } }
  return { url, started: true, settled }
}

// The old blocking poll, moved behind the agent. Same 15 s budget, same give-up
// line, same pidfile. `unref`: for the terminal, the timer and the socket are
// not reasons to stay alive once the agent is gone — but a caller AWAITING this
// has nothing else on the loop, and an unref'd wait would let the process exit
// before the answer arrived.
function awaitBoard({ child, port, host, url, open, unref = false, budgetMs = 15000 }) {
  const t0 = Date.now()
  return new Promise((res) => {
    const tick = async () => {
      const h = await health(port, host, { unref })
      if (h) {
        // only claim the pidfile for a child we actually started: under a race,
        // another `leg` won the port and ours died on EADDRINUSE — writing our
        // dead pid would make `leg down` kill nothing and report "not running"
        const ours = h.pid ? h.pid === child.pid : (child.exitCode === null && Boolean(child.pid))
        if (ours) writeFileSync(pidfile(), JSON.stringify({ pid: child.pid, port, bind: host, children: [child.pid], detached: true, started_by: 'attach', started_at: new Date().toISOString() }, null, 2) + '\n')
        if (open) openBoard(url)
        return res({ claimed: ours })
      }
      if (Date.now() - t0 >= budgetMs) {
        say(`board did not come up on ${url} (see ${join(home(), 'board.log')}); continuing without it`)
        return res({ claimed: false, failed: true })
      }
      const t = setTimeout(() => { tick().catch(() => res({ claimed: false })) }, 200)
      if (unref) t.unref?.()
    }
    tick().catch(() => res({ claimed: false }))
  })
}

// A terminal whose agent exits in the first second — `leg claude --help`, a
// stub in the suite — would otherwise leave the board it just started with no
// pidfile, so `leg down` could not stop it. Bounded: the claim usually landed
// long ago, and an exit must never hang on a board that is not coming.
async function claimBoardBeforeExit(settled, ms = 2000) {
  if (!settled) return
  let t = null
  try { await Promise.race([settled, new Promise((r) => { t = setTimeout(r, ms) })]) } catch {} finally { if (t) clearTimeout(t) }
}

// ---- git ----
// src/git.mjs owns the subprocess and the porcelain. Everything below is the
// shape the rest of Leg was written against.

// A repo with no commits has no HEAD, so `rev-parse --abbrev-ref HEAD` failed
// there and the branch stayed null; isolate() reads that as "nothing to cut a
// worktree from". status() knows the name, so the null is kept on purpose.
const branchOf = (st) => (st && st.head ? st.branch : null)

export function gitInfo(cwd) {
  const repo = git(cwd, ['rev-parse', '--show-toplevel'])
  if (!repo) return { repo: null, branch: null, head: null, dirty: [] }
  // one `status --porcelain=v2 --branch` in place of --abbrev-ref HEAD,
  // rev-parse HEAD and --porcelain: three fewer processes per call
  const st = gitStatus(cwd)
  return {
    repo: repo.replace(/\//g, process.platform === 'win32' ? '\\' : '/'),
    branch: branchOf(st),
    head: st?.head ?? null,
    dirty: st?.dirty ?? [],
  }
}

// How many commits this checkout is ahead of where the work started: the
// upstream branch when the checkout tracks one, else the commit HEAD was at
// when the session began. null when this is not a repo, when there is neither
// an upstream nor a recorded start, or when git cannot answer. A count that
// could not be taken is never printed as a zero (redesign A.4 row 8).
export function aheadCount(cwd, fallbackBase = null) {
  const upstream = git(cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])
  const base = (upstream && upstream.trim()) || fallbackBase
  if (!base) return null
  const n = git(cwd, ['rev-list', '--count', `${base}..HEAD`])
  const parsed = parseInt(String(n ?? '').trim(), 10)
  return Number.isFinite(parsed) ? parsed : null
}

// The same count off a status() answer already in hand, which is where the poll
// gets it: `# branch.ab +N` when the checkout tracks an upstream that exists,
// else a rev-list from the commit HEAD was at when the session began. Two of the
// six git processes per poll round were this question; now it is usually none.
// `cache` is one { head, ahead } pair: a terminal whose HEAD has not moved
// cannot have changed its count, and a HEAD still at the start is exactly zero.
export function aheadFromStatus(cwd, st, fallbackBase = null, cache = null) {
  if (st?.upstream && Number.isFinite(st.ahead)) return st.ahead
  if (!fallbackBase || !st?.head) return null
  if (st.head === fallbackBase) return 0
  if (cache && cache.head === st.head) return cache.ahead
  const n = git(cwd, ['rev-list', '--count', `${fallbackBase}..${st.head}`])
  const parsed = parseInt(String(n ?? '').trim(), 10)
  const ahead = Number.isFinite(parsed) ? parsed : null
  if (cache) { cache.head = st.head; cache.ahead = ahead }
  return ahead
}

// ---- collisions ----
// Two agents in one working tree write over each other's files. When another
// live session already works in this checkout, this one gets its own:
// <repo>/.baton-worktrees/<sid> on branch baton/<sid>, cut from the branch the
// checkout has out, and it comes back through the merge queue (Land on its card).
export function isolate({ g, cwd, sid, sessions = reapLost(listSessions()) }) {
  const here = canonPath(g.repo)
  // exclude this session itself: its record now exists before isolate runs, and
  // a session must never be isolated from its own checkout
  const live = sessions.filter((s) => s.session_id !== sid && isActive(s) && workRoot(s) && canonPath(workRoot(s)) === here)
  if (!live.length) return null
  const base = g.branch && g.branch !== 'HEAD' ? g.branch : null
  const wt = ensureWorktree(g.repo, sid, { trunk: base ?? 'HEAD' })
  const sub = relative(realPath(g.repo), realPath(cwd))
  const inTree = sub && !sub.startsWith('..') ? join(wt.path, sub) : wt.path
  return { path: wt.path, branch: wt.branch, base, cwd: existsSync(inTree) ? inTree : wt.path, live }
}

// Which agents are actually on this machine, so the chooser never hands off to
// a binary that is not installed (that spawned ENOENT and killed the session
// with exit 127 instead of waiting for a reset). Resolves each adapter the way
// the runner would spawn it (native exe, npm entry, or BATON_<AGENT>_BIN).
async function loadAdapter(name) {
  if (name === 'grok') return (await import('./adapters/grok.mjs')).default
  return getAdapter(name)
}

// A resolved absolute path is one existsSync and needs no cache. A bare name on
// PATH is a subprocess with an 8 s timeout budget, per agent, on every launch —
// that is the answer worth keeping, and it is kept for a day in
// $LEG_HOME/installed.json keyed by the bin it resolved to.
const INSTALLED_TTL_MS = 24 * 60 * 60 * 1000
const installedFile = () => join(home(), 'installed.json')

function probeVersion(target) {
  const r = spawnSync(target, ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 8000 })
  return !r.error && r.status === 0
}

// `probe`, `now` and `ttlMs` are injected by test/attach-perf.test.mjs, which is
// the only thing that can prove a cache hit spawned nothing.
export function cachedVersionProbe(name, target, { probe = probeVersion, now = Date.now(), ttlMs = INSTALLED_TTL_MS } = {}) {
  const file = installedFile()
  let disk = {}
  try { const j = JSON.parse(readFileSync(file, 'utf8')); if (j && typeof j === 'object') disk = j } catch {}
  const hit = disk[name]
  // a different resolved bin is a different question, so it is a miss
  if (hit && hit.bin === target && Number.isFinite(hit.at) && now - hit.at >= 0 && now - hit.at < ttlMs) return Boolean(hit.installed)
  const installed = probe(target)
  try { mkdirSync(home(), { recursive: true }); writeJsonAtomic(file, { ...disk, [name]: { installed, bin: target, at: now } }) } catch {}
  return installed
}

// Whether `leg <agent>` can start the agent at all, asked before anything is
// written: an agent that is not there used to start a trial day and leave a
// session record, then exit 127 with nothing on the terminal. The target is the
// one spawnSpec spawns. A path is one existsSync. A bare name is found the way a
// shell-less spawn finds it (onPath); only when that misses is it asked for
// --version, so an install onPath cannot see still counts. Only a failure to
// spawn means missing: ENOENT, or EACCES, which is what execvp answers instead
// when one PATH entry cannot be searched (WSL puts such a Windows folder on
// PATH, so a missing name there is EACCES, never ENOENT). A CLI that runs and
// fails its --version is there, and its leg says why.
// → null when the agent is there, else where Leg looked, for the terminal line
export async function agentMissing(agent) {
  const { bin, viaNode, entry } = (await loadAdapter(agent)).resolve()
  const target = viaNode ? (entry ?? bin) : bin
  const AGENT = agent.toUpperCase()
  const override = [`LEG_${AGENT}_BIN`, `BATON_${AGENT}_BIN`].find((k) => process.env[k])
  if (/[\\/]/.test(target)) {
    if (existsSync(target)) return null
    return override ? `${override} names ${target}, and no file is there` : `Leg looked for ${target}, and no file is there`
  }
  if (onPath(target)) return null
  const r = spawnSync(target, ['--version'], { timeout: 8000, stdio: 'ignore', windowsHide: true })
  if (!['ENOENT', 'EACCES'].includes(r.error?.code)) return null
  const shell = process.platform === 'win32' ? ' (a .cmd or .ps1 there does not count: Leg starts agents without a shell)' : ''
  return override ? `${override} names ${target}, and nothing on PATH by that name can be run${shell}` : `Leg looked for ${target} on PATH and found nothing it can run${shell}`
}

// The way out, on every line that says an agent could not be started.
const installLine = (agent) => `Install: ${INSTALL_HINT[agent]}, or set LEG_${agent.toUpperCase()}_BIN to the full path of the ${agent} program.`

let installedCache = null
export async function installedAgents() {
  if (installedCache) return installedCache
  const out = {}
  for (const name of SUPERVISED_AGENTS) {
    try {
      const { bin, viaNode, entry } = (await loadAdapter(name)).resolve()
      const target = viaNode ? (entry ?? bin) : bin
      if (/[\\/]/.test(target)) out[name] = existsSync(target)
      // a *_BIN override is somebody pointing this at a stub on purpose: ask,
      // and remember nothing about it
      else if (process.env[`LEG_${name.toUpperCase()}_BIN`] || process.env[`BATON_${name.toUpperCase()}_BIN`]) out[name] = probeVersion(target)
      else out[name] = cachedVersionProbe(name, target)
    } catch { out[name] = false }
  }
  installedCache = out
  return out
}

// ---- process control ----
function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' })
  else { try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch {} } }
}
// A killed agent never runs its own cleanup, so every mode it set outlives it:
// mouse reporting (the wheel then prints `[<65;40;24M` runs into the shell),
// bracketed paste, application keys, autowrap off, and a scrolling region that
// makes the next leg's output land on top of the lines already on screen.
// DECSTBM homes the cursor, so the margin reset is wrapped in DECSC/DECRC, and
// the erase clears only the dead agent's half-drawn frame below the cursor.
export const TERMINAL_RESET =
  '\x1b[?1049l' +                                                          // leave any alternate screen
  '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l' +   // every mouse reporting mode
  '\x1b[?1004l\x1b[?2004l' +                                               // focus events, bracketed paste
  '\x1b[?1l\x1b>' +                                                        // normal cursor keys, numeric keypad
  '\x1b[?7h' +                                                             // autowrap
  '\x1b7\x1b[r\x1b8' +                                                     // full-height scrolling region, cursor kept
  '\x1b[?25h\x1b[0m' +                                                     // cursor visible, default attributes
  '\r\x1b[J\n'                                                             // a clean line to continue on

function restoreTerminal() {
  try { if (process.stdin.isTTY) process.stdin.setRawMode(false) } catch {}
  try { process.stdout.write(TERMINAL_RESET) } catch {}
}

// ---- model and terminal title ----
// The model this leg resolved to, from the argv the human actually passed:
// `--model x`, `-m x`, or the `--model=x` form. No default is invented — a
// model token on a row that nobody chose is a wrong number in disguise, so the
// answer for a bare `leg claude` is null until the transcript says otherwise.
export function modelFromArgs(agent, args = []) {
  const flag = modelFlagFor(agent)
  const names = flag === '-m' ? ['-m', '--model'] : [flag, '-m'].filter(Boolean)
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '')
    for (const n of names) {
      if (a === n && args[i + 1] && !String(args[i + 1]).startsWith('-')) return modelAlias(agent, args[i + 1])
      if (a.startsWith(n + '=')) return modelAlias(agent, a.slice(n.length + 1))
    }
  }
  return null
}

export const shortId = (sessionId) => String(sessionId ?? '').split('-').pop()

// ---- taking over a background card (redesign C.4) ----
// Leg's own flags never reach the agent's argv, so they are lifted out of the
// pass-through list before anything else looks at it. Both spellings, because
// a human copying `--resume-card=<id>` out of a shell history is not wrong.
export function takeFlagValue(args, flag) {
  const out = []
  let value = null
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '')
    if (a === flag) {
      const next = args[i + 1]
      if (next !== undefined && !String(next).startsWith('-')) { value = String(next); i++ }
      continue
    }
    if (a.startsWith(flag + '=')) { value = a.slice(flag.length + 1); continue }
    out.push(args[i])
  }
  return { args: out, value }
}

// A card id in full, or the short tail the board prints. Ambiguity is an error
// rather than a pick: opening a terminal in the wrong worktree is the one
// outcome this whole feature exists to avoid.
export function resolveCardId(want, cards = null) {
  const wanted = String(want ?? '').trim()
  if (!wanted) return { id: null, matches: [] }
  if (readCard(wanted)) return { id: wanted, matches: [wanted] }
  const ids = (cards ?? listCards()).map((c) => c.card_id)
  const matches = ids.filter((id) => id === wanted || id.endsWith(`-${wanted}`) || id.includes(wanted))
  return { id: matches.length === 1 ? matches[0] : null, matches }
}

// Where that card's work is: the worktree it recorded, else the one its id
// names, else the repository itself. Never a path that is not there.
export function cardWorkRoot(card) {
  if (card?.worktree && existsSync(card.worktree)) return card.worktree
  if (card?.repo) {
    try { const p = worktreePath(card.repo, card.card_id); if (existsSync(p)) return p } catch { /* not a repo any more */ }
  }
  // never the main checkout: a card's work belongs in its own worktree, and a
  // terminal opened in `card.repo` would edit the human's checkout under the
  // card's name. The take-over route cuts a worktree before it hands out the
  // command, so this is only reached for a card made by an older Leg.
  return null
}

// The first prompt of a terminal that took a card over: the card's own bundle,
// loaded through the same CLI every hand-off uses, with the card's task above
// it. A bundle that will not load is said out loud and the terminal still opens.
export function takeOverPrompt(card, cwd) {
  let loaded = ''
  try { loaded = loadResume(cwd, card.last_bundle ?? 'latest') } catch { loaded = '' }
  const head = `# Taking over a background card\n\nCard ${card.card_id}, station ${card.station}, status ${card.status}. It is paused, so nothing else is running in this worktree.\n\nThe task: ${card.task ?? '(none recorded)'}\n\n`
  return loaded
    ? `${head}${loaded}`
    : `${head}No bundle could be loaded. Read .leg/CONTRACT.md and .leg/PROGRESS.md in this directory, then check git status and git diff before continuing.`
}

// `leg#7f3a leg/main`: which terminal this window is, and where it is working.
// Degrades to the id alone rather than printing a place that is not a repo.
export function terminalTitle(session) {
  const where = session?.repo_name ? `${session.repo_name}${session.branch ? '/' + session.branch : ''}` : null
  return `leg#${shortId(session?.session_id)}${where ? ' ' + where : ''}`
}

// OSC 2 (set window title) for the CLIs with no title flag of their own.
// ASSUMED: a VT terminal keeps the title once the child starts drawing. codex,
// agy or grok may overwrite it with their own; nothing observed either way yet,
// and the probe is to start each one and read the tab (redesign E, row 4).
export function osc2(title) { return `\x1b]2;${printable(title)}\x07` }

// Claude Code can wait at the usage limit itself when the human's own settings
// re-enable autoContinueAtUsageLimit. Leg sets it false, but it does not own
// that file, so when the `quota_auto_resume_fired` Notification arrives the
// automatic hand-off stands down for that terminal: two waiters on one terminal
// is the failure to avoid (redesign B.5). A human pressing Hand off > is not
// affected — standing down is about what Leg does unasked.
export function handoffStoodDown(session) {
  return session?.waiting?.type === 'quota_auto_resume' ? (session.waiting.message ?? 'Claude Code is waiting at the limit itself') : null
}

// The model flag for a rung, or nothing. Nothing when the rung names no model,
// when Leg does not know how that CLI spells one, or when the human already
// passed a model themselves: an argv the human wrote is never overwritten.
export function modelFlags(agent, args = [], model = null) {
  if (!model) return []
  const flag = modelFlagFor(agent)
  if (!flag) return []
  if (modelFromArgs(agent, args)) return []
  return [flag, model]
}

// ---- spawn spec per agent ----
// `model` is the rung's model (B.3); `resume` is the agent's own session id for
// the one case where a hand-off keeps the conversation instead of the bundle:
// a claude downshift (`--resume <id> --model <alias>`, settled by
// fixtures/live/claude/resume-model-probe.json). codex has a `resume`
// subcommand too, but composing it with `-m` is ASSUMED, not observed (codex
// is walled on this machine until Saturday), so codex ships bundle-primed.
export async function spawnSpec(agent, { account, args, sessionId, prompt, cwd, autoApprove = resolveAutoApprove(), model = null, resume = null }) {
  const adapter = await loadAdapter(agent)
  const { bin, viaNode, entry } = adapter.resolve()
  const argv = []
  // viaNode: either an npm entry (codex bin/codex.js) or a BATON_<AGENT>_BIN that names a .mjs (tests)
  if (viaNode) argv.push(entry ?? bin)
  // a leg Leg starts on its own (after a hand-off) takes BATON_<AGENT>_ARGS,
  // e.g. BATON_CODEX_ARGS="-m gpt-5-mini" to keep a test chain on cheap models
  if (prompt) args = [...(process.env[`LEG_${agent.toUpperCase()}_ARGS`] ?? process.env[`BATON_${agent.toUpperCase()}_ARGS`] ?? '').split(/\s+/).filter(Boolean), ...args]
  const hasOption = (...flags) => args.some((arg) => flags.some((flag) => arg === flag || arg.startsWith(`${flag}=`)))
  if (agent === 'claude') {
    const settings = writeSettings(sessionId, { statusLine: userStatusLine(process.env.CLAUDE_CONFIG_DIR || (account !== 'default' ? envFor('claude', account).CLAUDE_CONFIG_DIR : undefined)) })
    const autoFlags = autoApprove === true && !hasOption('--dangerously-skip-permissions', '--permission-mode', '--permission-prompts') ? ['--dangerously-skip-permissions'] : [] // explicit interactive opt-in only
    // `-n, --name <name>`: "Set a display name for this session (shown in the
    // prompt box, /resume picker, and terminal title)" — fixtures/help/claude.txt,
    // the -n, --name line, in the general Options section, not one of the flags marked
    // "only works with --print", and two of its three surfaces (prompt box,
    // /resume picker) exist only in interactive mode. A name the human passed
    // themselves is never overwritten.
    const named = args.some((a) => a === '-n' || a === '--name' || String(a).startsWith('--name='))
    const nameFlags = named ? [] : ['-n', terminalTitle(readSession(sessionId) ?? { session_id: sessionId })]
    const resumeFlags = resume ? ['--resume', String(resume)] : []
    argv.push(...resumeFlags, ...args, ...modelFlags(agent, args, model), ...autoFlags, ...nameFlags, '--settings', settings)
    if (prompt) argv.push(prompt)
  } else if (agent === 'codex') {
    const hasApprovalConfig = args.some((arg, i) => {
      const value = arg === '-c' || arg === '--config' ? args[i + 1]
        : arg.startsWith('--config=') ? arg.slice(9) : arg.startsWith('-c') ? arg.slice(2).replace(/^=/, '') : ''
      return /^['"]?approval_policy['"]?\s*=/.test(value ?? '')
    })
    const hasApproval = hasOption('--ask-for-approval', '-a', '--approve-for-me', '--full-auto', '--dangerously-bypass-approvals-and-sandbox', '--yolo')
      || args.some((arg) => /^-a[^-]/.test(arg)) || hasApprovalConfig
    const autoFlags = autoApprove === true && !hasApproval ? ['--ask-for-approval', 'never'] : []
    argv.push(...args, ...modelFlags(agent, args, model), ...autoFlags)
    if (prompt) argv.push(prompt)
  } else if (agent === 'agy') {
    const log = join(sessionDir(sessionId), 'agy.log')
    const autoFlags = autoApprove === true && !hasOption('--dangerously-skip-permissions') ? ['--dangerously-skip-permissions'] : [] // explicit interactive opt-in only
    argv.push(...args, ...modelFlags(agent, args, model), ...autoFlags, '--log-file', log)
    if (prompt) argv.push('-i', prompt)
  } else if (agent === 'grok') {
    const log = join(sessionDir(sessionId), 'grok.log')
    const hasApprove = hasOption('--always-approve', '--yolo', '--approval-mode', '--permission-mode')
    const autoFlags = autoApprove === true && !hasApprove ? ['--always-approve'] : [] // explicit interactive opt-in only
    argv.push(...args, ...modelFlags(agent, args, model), ...autoFlags, '--debug-file', log)
    if (prompt) argv.push(prompt)
  }
  const env = { ...sanitizeEnv(process.env, { interactive: true }), ...envFor(agent, account), LEG_SESSION: sessionId, BATON_SESSION: sessionId }
  return { bin: viaNode ? process.execPath : bin, args: argv, env, cwd }
}

// One bundle checkpoint at a time. The save shells out to the python CLI, so
// it is off the poll tick now (src/bundle.mjs saveSessionBundleAsync) and can
// outlive its own interval; two of them against a session's single bundle slug
// is the one thing that was impossible while it blocked. `idle()` is how the
// hand-off save makes sure no checkpoint is still writing.
export function checkpointGate() {
  let pending = null
  const gate = (run) => {
    if (pending) return false
    pending = Promise.resolve().then(run).catch(() => {}).finally(() => { pending = null })
    return true
  }
  gate.idle = () => pending ?? Promise.resolve()
  return gate
}

// ---- one agent leg ----
// Returns { reason: 'exit'|'limit'|'handoff', code, target } — `target` is the
// destination a human picked on the board ("Hand off now to codex"), carried
// out to the loop below, which is what chooses the next leg.

async function runLeg({ agent, account, args, session, prompt, boardUrl, autoApprove = resolveAutoApprove(), model = null, resume = null, before = null }) {
  const sid = session.session_id
  refreshAccount(agent, account)
  // Trust prompts remain the client's by default. LEG_TRUST=auto separately
  // opts into writing trust answers before the agent starts.
  const trust = ensureTrust(agent, session.cwd, { cwd: session.cwd })
  const trusted = trustLine(trust)
  if (trusted) { say(trusted); appendEvent(sid, { type: 'trust', summary: trusted }) }
  const spec = await spawnSpec(agent, { account, args, sessionId: sid, prompt, cwd: session.cwd, autoApprove, model, resume })
  appendEvent(sid, { type: 'leg', summary: `${agent}${model ? '/' + model : ''} (${account}) starting${resume ? ' with the conversation it already had' : prompt ? ' from the handoff bundle' : ''}` })
  const startedMs = Date.now()
  const turnsAtLegStart = session.turns ?? 0
  // agy appends to one log for the whole session: a second agy leg reads from
  // the end of what the first one wrote, or it walls itself on that leg's line
  const agyLog = agent === 'agy' ? join(sessionDir(sid), 'agy.log') : null
  const agyTail = agyLog ? createTail(agyLog, { from: logSize(agyLog) }) : null
  const grokLog = agent === 'grok' ? join(sessionDir(sid), 'grok.log') : null
  const grokTail = grokLog ? createTail(grokLog, { from: logSize(grokLog) }) : null
  // claude takes `-n` (spawnSpec). The other three have no title flag, so Leg
  // writes the title itself, once, before the child owns the terminal. Only on
  // a TTY: into a pipe or a log this would be four stray control bytes.
  if (agent !== 'claude' && process.stdout.isTTY) {
    try { process.stdout.write(osc2(terminalTitle(session))) } catch {}
  }
  let child
  try {
    child = spawn(spec.bin, spec.args, { cwd: spec.cwd, env: spec.env, stdio: 'inherit', windowsHide: false })
  } catch (err) {
    say(`${agent} did not start: ${err.message}. ${installLine(agent)}`)
    updateSession(sid, { status: 'ended', ended_at: new Date().toISOString() }, { event: { type: 'error', summary: `${agent} failed to start: ${err.message}` }, onIllegal: 'skip' })
    return { reason: 'exit', code: 127 }
  }
  // every leg starts on its own card: the agent that just left takes its
  // percentages, its warning and its usage source with it
  // the model goes with it: the next leg's argv is the only thing Leg knows
  // about the model until that agent's own transcript says otherwise
  updateSession(sid, { leg_started_at: new Date(startedMs).toISOString(), leg_before: before, leg_turns: turnsAtLegStart, pid: child.pid, agent, account, model: modelFromArgs(agent, args) ?? model ?? null, status: agent === 'claude' ? 'starting' : 'running', limit: null, warning: null, limits: null, usage_source: null, usage_error: null }, { onIllegal: 'drop_status' })

  // taps
  let rollout = null; let tail = null
  // a continued codex thread appends to its old rollout, which findRollout
  // (newest file since this leg started) would never pick: bind it up front
  // and read only what the thread writes from here on
  if (agent === 'codex' && !prompt && session.transcript_path && session.agent_session_id && existsSync(session.transcript_path)) {
    rollout = { path: session.transcript_path, meta: { id: session.agent_session_id } }
    tail = createTail(rollout.path, { from: logSize(rollout.path) })
  }
  let polls = 0; let warned = false; let stoodDown = false
  // one { head, ahead } pair: a HEAD that has not moved cannot have changed its
  // commit count, so the poll spawns nothing for it
  const aheadCache = { head: null, ahead: null }
  const checkpoint = checkpointGate()
  let stop = null
  const done = new Promise((res) => { stop = res })
  // a child with no pid never started (ENOENT, EACCES); the other 'error' events
  // come from a running child and are not this sentence
  child.on('error', (err) => { if (!child.pid) say(`${agent} did not start: ${err.message}. ${installLine(agent)}`); appendEvent(sid, { type: 'error', summary: `${agent} spawn error: ${err.message}` }); stop({ reason: 'exit', code: 127 }) })
  child.on('exit', (code) => stop({ reason: 'exit', code: code ?? -1 }))

  // The percentages are NOT read here. One poller per login lives in the board
  // (src/usage-poll.mjs) and writes `limits`, `usage_source` and `usage_error`
  // onto this session: three terminals on one login used to ask the same
  // endpoint three times a minute, draw a 429 every other minute, and print
  // every one of them in this terminal's timeline.
  //
  // What is still this terminal's own: which model claude is actually
  // answering on. The transcript path arrives on the SessionStart hook payload
  // (src/taps/claude.mjs `handleHook`, `base`), so this only reads once Claude
  // Code has told Leg where its jsonl is. A fallback off fable shows up here
  // and nowhere else.
  let usageTimer = null
  if (agent === 'claude') {
    const pollModel = () => {
      const s = readSession(sid)
      if (!isCurrentLeg(s, { pid: child.pid, agent, account })) return
      const seen = modelFromTranscript(s.transcript_path, { agent: 'claude' })
      if (seen && seen !== s.model) {
        updateSession(sid, { model: seen }, { event: { type: 'status', summary: `claude is answering on ${seen}${s.model ? ` (was ${s.model})` : ''}` } })
      }
    }
    const safely = () => { try { pollModel() } catch {} }
    safely()
    usageTimer = setInterval(safely, USAGE_MS)
    usageTimer.unref?.()
  }

  // The near-wall warning below is computed from the percentages on this
  // session, and for claude and grok those are written by the board's poller
  // (src/usage-poll.mjs). With LEG_NO_BOARD=1, or a board that is down, nobody
  // is reading that login at all, and the 85% warning never fired: no bell, no
  // nudge, straight into the wall. So the terminal watches the login's own
  // record and, when nothing has refreshed it for five minutes, reads the
  // endpoint itself at the old once-a-minute cadence. A board that is polling
  // keeps that record fresh, so with one up this costs a readUsage() a minute
  // and no request. A board backed off by a 429 has promised its next read on
  // the record (`next_poll_at`), and the terminal waits for it: its own read
  // would only be one more request at an endpoint already refusing. Said
  // once, so a terminal doing its own reading is never a mystery.
  let fallbackTimer = null
  if ((agent === 'claude' || agent === 'grok') && !NO_USAGE_POLL) {
    const source = agent === 'claude' ? 'claude usage endpoint' : 'grok billing proxy'
    const readOwn = () => (agent === 'claude'
      ? fetchClaudeUsage({ configDir: spec.env.CLAUDE_CONFIG_DIR || LAYOUT.claude.home() })
      : fetchGrokUsage({ configDir: spec.env.GROK_HOME || LAYOUT.grok.home() }))
    let announced = false
    const pollUsage = async () => {
      if (!isCurrentLeg(readSession(sid), { pid: child.pid, agent, account })) return
      // a board is reading this login: its last reading is fresh, or it has
      // promised the next one (a 429 backs it off, which is not its absence)
      const own = readUsage(agent, account)
      if (!usageIsStale(own) || boardIsPolling(own)) return
      if (!announced) { announced = true; say(`no board is reading ${agent} usage, so this terminal reads it itself once a minute`) }
      const r = await readOwn()
      const s = readSession(sid)
      if (!isCurrentLeg(s, { pid: child.pid, agent, account })) return
      const usable = r.ok && r.limits && (r.limits.five_hour || r.limits.seven_day)
      if (usable) {
        recordUsage(agent, account, r.limits, source)
        // the two windows the card has always carried; the buckets stay on the
        // usage record, which is per login and not per terminal
        const limits = agent === 'claude' ? { five_hour: r.limits.five_hour, seven_day: r.limits.seven_day } : r.limits
        updateSession(sid, { limits, usage_source: source, usage_error: null })
      } else if (!s.usage_error) {
        const why = r.error ?? 'the usage endpoint answered with no window'
        updateSession(sid, { usage_error: why }, { event: { type: 'status', summary: `${agent} usage unavailable: ${why}` } })
      }
    }
    const safelyUsage = () => { pollUsage().catch(() => {}) }
    // LEG_NO_BOARD=1 means nobody will ever poll this login, so the reading
    // happens at once rather than leaving the terminal's first minute blind
    if (!boardUrl) safelyUsage()
    fallbackTimer = setInterval(safelyUsage, USAGE_MS)
    fallbackTimer.unref?.()
  }

  const timer = setInterval(() => {
    try {
      const s = readSession(sid)
      if (!s) return
      polls += 1
      const patch = {}
      // git: which files this session is touching, where trunk is. ONE process:
      // `status --porcelain=v2 --branch` carries the head, the branch, the dirty
      // list and the upstream's own ahead count, and a non-answer is the "not a
      // repository" gate `rev-parse --show-toplevel` used to be. This poll ran
      // six git processes every six seconds and blocked the terminal's own event
      // loop 4.4-10.3 s a minute (profile 2026-09-18, §3, top-10 item 2).
      if (polls % GIT_EVERY === 1) {
        const st = gitStatus(s.cwd)
        if (st) { patch.files_dirty = st.dirty; patch.head = st.head; patch.branch = branchOf(st); patch.ahead = aheadFromStatus(s.cwd, st, s.head_at_start, aheadCache) }
      }
      // codex: find + tail the rollout
      if (agent === 'codex') {
        if (!rollout) {
          const codexHome = spec.env.CODEX_HOME || LAYOUT.codex.home()
          rollout = findRollout({ codexHome, cwd: s.cwd, sinceMs: startedMs })
          if (rollout) { tail = createTail(rollout.path); patch.transcript_path = rollout.path; patch.agent_session_id = rollout.meta.id ?? null; appendEvent(sid, { type: 'agent_ready', summary: `codex thread ${rollout.meta.id ?? '?'}` }) }
        }
        if (tail) {
          const r = parseLines(tail.read())
          if (r.limits) {
            const u = recordUsage('codex', account, { ...r.limits, facts: r.facts }, 'codex rollout token_count', { observed_at: r.limits_at })
            if (u.usage_applied) { patch.limits = r.limits; patch.last_activity = new Date().toISOString() }
          }
          const firstUser = r.messages.find((m) => m.role === 'user')
          if (!s.task && firstUser) patch.task = firstUser.text.slice(0, 500)
          if (r.taskStarted) patch.turns = (s.turns ?? 0) + r.taskStarted
          if (r.files.length) patch.files_touched = [...new Set([...(s.files_touched ?? []), ...r.files])].slice(-200)
          for (const m of r.messages.filter((x) => x.role === 'assistant').slice(-1)) appendEvent(sid, { type: 'turn_done', summary: m.text.slice(0, 160) })
          if (r.limit) {
            const u = markLimited('codex', account, { resets_at: r.limit.resets_at, reason: r.limit.reason, source: 'codex rollout task_complete.error', observed_at: r.limit.observed_at })
            if (u.wall_applied) {
              const { raw, ...lim } = r.limit
              patch.status = 'limit'; patch.limit = { ...lim, resets_at: r.limit.resets_at ?? u.limited_until, at: new Date().toISOString() }
              appendEvent(sid, { type: 'limit', summary: `codex usage limit: ${r.limit.detail}` })
              try { captureLive('codex', 'usage_limit_exceeded', raw ?? lim, { sessionId: sid }) } catch {}
            }
          }
        }
      }
      // agy: log text + history prompts
      if (agent === 'agy') {
        const text = agyTail.read().join('\n')
        const hit = text ? scanLog(text) : null
        if (hit && s.status !== 'limit') {
          const u = markLimited('agy', account, { resets_at: hit.resets_at, reason: hit.signal, source: 'agy log' })
          patch.status = 'limit'; patch.limit = { reason: hit.signal, detail: hit.detail, resets_at: hit.resets_at ?? u.limited_until, at: new Date().toISOString() }
          appendEvent(sid, { type: 'limit', summary: `agy limit (${hit.signal}): ${hit.detail.slice(0, 160)}` })
          try { captureLive('agy', hit.signal, { log_excerpt: hit.detail, resets_at: hit.resets_at }, { sessionId: sid }) } catch {}
        }
        const prompts = promptsSince({ cwd: s.cwd, sinceMs: startedMs })
        // the prompts are this leg's; the count on the card is the session's
        const turns = turnsAtLegStart + prompts.length
        if (prompts.length && turns !== (s.turns ?? 0)) {
          patch.turns = turns; patch.last_activity = new Date().toISOString()
          if (!s.task) patch.task = prompts[0].text.slice(0, 500)
          if (!s.agent_session_id && prompts[0].conversationId) patch.agent_session_id = prompts[0].conversationId
          // never over a limit this same tick found above
          if (s.status === 'starting' && !patch.status) patch.status = 'running'
        }
      }
      // grok: log text + prompts
      if (agent === 'grok') {
        const text = grokTail ? grokTail.read().join('\n') : ''
        const hit = text ? scanGrokLog(text) : null
        if (hit && s.status !== 'limit') {
          const u = markLimited('grok', account, { resets_at: hit.resets_at, reason: hit.signal, source: 'grok log' })
          patch.status = 'limit'; patch.limit = { reason: hit.signal, detail: hit.detail, resets_at: hit.resets_at ?? u.limited_until, at: new Date().toISOString() }
          appendEvent(sid, { type: 'limit', summary: `grok limit (${hit.signal}): ${hit.detail.slice(0, 160)}` })
          try { captureLive('grok', hit.signal, { log_excerpt: hit.detail, resets_at: hit.resets_at }, { sessionId: sid }) } catch {}
        }
        const prompts = grokPromptsSince({ grokHome: spec.env.GROK_HOME || LAYOUT.grok.home(), cwd: s.cwd, sinceMs: startedMs })
        const turns = turnsAtLegStart + prompts.length
        if (prompts.length && turns !== (s.turns ?? 0)) {
          patch.turns = turns; patch.last_activity = new Date().toISOString()
          if (!s.task) patch.task = prompts[0].text.slice(0, 500)
          if (!s.agent_session_id && prompts[0].sessionId) patch.agent_session_id = prompts[0].sessionId
          if (s.status === 'starting' && !patch.status) patch.status = 'running'
        }
      }
      // warning threshold (every agent; claude's limits arrive via the usage poller)
      {
        const lim = patch.limits ?? s.limits
        const hot = lim ? [['5h', lim.five_hour], ['7d', lim.seven_day]].filter(([, w]) => w).sort((a, b) => b[1].pct - a[1].pct)[0] : null
        if (hot && hot[1].pct >= WARN_PCT && !warned) {
          warned = true
          patch.warning = { window: hot[0], pct: hot[1].pct, resets_at: hot[1].resets_at, at: new Date().toISOString() }
          if ((patch.status ?? s.status) === 'running') patch.status = 'warning'
          appendEvent(sid, { type: 'warning', summary: `${agent} ${hot[0]} window at ${Math.round(hot[1].pct)}%; next option ${s.chain?.[0] ? s.chain[0].agent : 'none'}` })
          process.stderr.write('\x07')
        }
      }
      // periodic checkpoint of the bundle (every ~2 min while active), off this
      // tick: the save is a python subprocess with a 120 s timeout, and taking
      // it synchronously froze limit detection, the board's End and Hand off
      // buttons and every tap for its whole run. Failures still land on the
      // session's timeline, exactly as they did.
      if (polls % Math.max(1, Math.round(120000 / POLL_MS)) === 0 && (s.turns ?? 0) > 0) {
        const at = { ...s, ...patch }
        checkpoint(async () => {
          try { await saveSessionBundleAsync(at, { messages: messagesFor(agent, at), why: 'checkpoint' }) } catch (err) { appendEvent(sid, { type: 'error', summary: `bundle checkpoint failed: ${err.message.slice(0, 160)}` }) }
        })
      }
      // `s` was read at the top of the tick: the status in this patch is
      // checked against the record as it is under the lock
      const next = Object.keys(patch).length ? updateSession(sid, patch, { onIllegal: 'drop_status' }) : s
      const ctl = takeControl(sid)
      // end wins over a merged handoff: control.json now merges writes, so a
      // record can carry both; End (stop entirely) is the stronger, latest intent
      if (ctl?.end) { if (ctl.by) appendEvent(sid, { type: 'status', by: ctl.by, summary: `end requested from the board by ${ctl.by}` }); clearInterval(timer); killTree(child.pid); restoreTerminal(); stop({ reason: 'exit', code: null, ended: true }); return }
      if (ctl?.handoff) {
        const picked = ctl.target && typeof ctl.target === 'object' && ctl.target.agent
          ? { agent: String(ctl.target.agent), account: String(ctl.target.account ?? 'default'), ...(ctl.target.model ? { model: String(ctl.target.model) } : {}) }
          : null
        const toWhom = picked ? ` to ${rungLabel(picked)}` : ''
        updateSession(sid, { status: 'handing_off', handoff: { reason: `requested from the board${ctl.by ? ` by ${ctl.by}` : ''}`, at: new Date().toISOString(), by: ctl.by ?? null, requested_to: picked } }, { event: { type: 'handoff_requested', by: ctl.by ?? null, summary: `hand off${toWhom} requested from the board${ctl.by ? ` by ${ctl.by}` : ''}` }, onIllegal: 'skip' })
        clearInterval(timer); killTree(child.pid); restoreTerminal(); stop({ reason: 'handoff', code: null, target: picked }); return
      }
      // a stale warning patch used to overwrite status:'limit' from the hook;
      // updateSession now refuses limit → warning under the lock. The limit
      // OBJECT is still read too — hand off on either signal
      if ((next.status === 'limit' || next.limit) && (process.env.LEG_NO_HANDOFF || process.env.BATON_NO_HANDOFF) !== '1') {
        // Claude Code is waiting at the limit itself: stand down rather than
        // kill a child that is about to resume on its own. Said once, with the
        // reason, so the terminal that did not hand off is never a mystery.
        const standDown = handoffStoodDown(next)
        if (standDown) {
          if (!stoodDown) { stoodDown = true; say(standDown); appendEvent(sid, { type: 'status', summary: `hand-off stood down: ${standDown}` }) }
          return
        }
        clearInterval(timer); killTree(child.pid); restoreTerminal(); stop({ reason: 'limit', code: null })
      }
    } catch (err) {
      try { appendEvent(sid, { type: 'error', summary: `tap error: ${String(err.message).slice(0, 160)}` }) } catch {}
    }
  }, POLL_MS)
  timer.unref?.()
  const result = await done
  clearInterval(timer)
  if (usageTimer) clearInterval(usageTimer)
  if (fallbackTimer) clearInterval(fallbackTimer)
  // the hand-off save runs next, against the same bundle slug: a checkpoint
  // still writing would be two chb processes on one bundle
  await checkpoint.idle()
  return result
}

// The countdown: one line rewritten in place on a TTY, one line a minute
// otherwise. Ends 'ready' at the reset, 'cancelled' on Ctrl-C or a board End.
async function waitInTerminal({ sid, label, resetsAt }) {
  const ac = new AbortController()
  const onSigint = () => ac.abort()
  process.once('SIGINT', onSigint)
  const tty = Boolean(process.stderr.isTTY)
  let lastLine = 0
  const r = await waitForReset({
    resetsAt, signal: ac.signal, tickMs: Number(process.env.LEG_WAIT_TICK_MS || process.env.BATON_WAIT_TICK_MS || 1000),
    isCancelled: () => { const c = takeControl(sid); if (c?.end) return true; if (c?.handoff) appendEvent(sid, { type: 'status', summary: 'hand-off requested while waiting; every option is still out' }); return false },
    onTick: (remaining) => {
      const line = `[leg] waiting for ${label} · ${fmtCountdown(remaining)} to the reset (${new Date(resetsAt * 1000).toLocaleTimeString()}) · Ctrl-C to quit`
      if (tty) process.stderr.write(`\r\x1b[2K${line}`)
      else if (Date.now() - lastLine >= 60000) { lastLine = Date.now(); process.stderr.write(line + '\n') }
    },
  })
  process.removeListener('SIGINT', onSigint)
  if (tty) process.stderr.write('\r\x1b[2K')
  if (r === 'ready') say(`${label} is back; starting it from the bundle`)
  return r
}

// A terminal with no agent in it, until a reset or a person moves it on.
const standBy = (sid, patch, event) => updateSession(sid, { status: 'waiting', ...patch }, { event, onIllegal: 'skip' })

// Something outside may or may not have happened, and the next agent would do it
// again. Only a person can look, so the terminal stops here until one has said
// what is there, in the inbox or with the command it prints. → false on End.
async function askOutside({ sid, out }) {
  const why = askWhy(out)
  const message = `${why}. Look there, then say in the inbox whether it happened.`
  standBy(sid, { outside: out, waiting: { type: 'outside', message, since: new Date().toISOString() } }, { type: 'status', summary: `hand-off held: ${why}` })
  process.stderr.write('\x07')
  say(`${why}. The next agent is not started until you say what is there, so nothing is done twice.`)
  say(`look there, then answer in the board's inbox, or in another terminal: leg sessions found ${sid} --happened yes|no --evidence "what you saw"`)
  say('Ctrl-C to quit')
  let quit = false
  const onSigint = () => { quit = true }
  process.on('SIGINT', onSigint)
  try {
    for (;;) {
      const c = takeControl(sid)
      if (quit || c?.end) return false
      if (c?.handoff) { say('a hand-off was asked for again; it still needs to know what happened outside'); appendEvent(sid, { type: 'status', by: c.by ?? null, summary: 'hand-off asked for again; it still waits for what happened outside' }) }
      const s = readSession(sid)
      if (!s) return false
      if (s.outside?.found) return true
      await new Promise((r) => setTimeout(r, Number(process.env.LEG_WAIT_TICK_MS || process.env.BATON_WAIT_TICK_MS || 1000)))
    }
  } finally { process.removeListener('SIGINT', onSigint) }
}

function messagesFor(agent, s) {
  if (agent === 'claude') return claudeTail(s.transcript_path)
  if (agent === 'codex') return codexTail(s.transcript_path)
  return []
}

// Between two legs: the board's End or Hand off now arrived while this terminal
// was handing off. End stops here, before the next agent is spawned, with the
// exit an End during a leg gives (0). A hand-off is already under way, so a
// second one is dropped and said so; the board offers neither Hand off now
// nor Approve while handing_off, so only a raced request gets here.
export function legBoundary(sid) {
  const ctl = takeControl(sid)
  if (ctl?.end) {
    appendEvent(sid, { type: 'status', by: ctl.by ?? null, summary: `end requested during the hand-off${ctl.by ? ` by ${ctl.by}` : ''}; the next leg was not started` })
    return { end: true }
  }
  if (ctl?.handoff) appendEvent(sid, { type: 'status', by: ctl.by ?? null, summary: 'a hand-off requested during the hand-off was dropped' })
  return { end: false }
}

// Choose and commit the next provider under the same session-file lock used by
// the board's order editor. Whichever writer acquires the lock first wins:
// an order save is consumed here, or the editor sees handing_off and refuses.
// No eligible choice leaves the session unclaimed so all-out waiting can keep
// accepting order edits.
// `automatic` is the fact, not a guess from the shape of the call: only the
// usage limit (and the scheduler behind a card) hands off unasked. A human
// pressing Hand off now sends no destination at all when they take the default
// option, and inferring "automatic" from that missing target applied the
// reserve, the cost gate and climb-back to a hand-off the human asked for, on
// rungs the picker had just shown them as available (B.3).
export function claimHandoffChoice({ sid, agent, account, model = null, installed, bundle = null, reason = 'limit', nowS = Math.floor(Date.now() / 1000), exclude = [], prefer = null, preferences = null, automatic = null }) {
  let choice = { next: null, out: [], reasons: [] }
  let claimed = false
  const auto = automatic === null ? reason === 'limit' : Boolean(automatic)
  // The machine's spending rules are read once, here: a rung that costs credits
  // is skipped unless the human allowed it, the reserve applies to automatic
  // hand-offs only, and climb-back decides whether an automatic hand-off may
  // walk back UP the ladder (B.3, B.7).
  const prefs = preferences ?? readPreferences()
  const session = updateSession(sid, (current) => {
    const accounts = readAccounts()
    const order = normalizeHandoffOrder(current.handoff_order)
    // the terminal's own ladder, else the long-hand form of its order: a
    // terminal started before ladders existed behaves exactly as it did.
    const ladder = ladderFor(current)
    const legModel = model ?? current.model ?? null
    choice = chooseNext({
      agent, account, model: legModel, accounts, installed, order, ladder, nowS, exclude, prefer,
      maySpend: prefs.may_spend, reserve: prefs.reserve, climbBack: prefs.climb_back, automatic: auto,
    })
    // Nothing on the ladder: keep the login the terminal is already on, but
    // only when it can really run the next leg. A model wall leaves the account
    // open by design, so claiming {agent, account} with no model here respawned
    // the CLI on the model that had just walled, walled again, and burned all
    // twelve legs. The model rides the claimed rung for the same reason, and
    // `out` is kept so the all-out wait below still has its reset clocks.
    const own = readUsage(agent, account)
    const ownOpen = isAvailable(own, nowS) && !(legModel && wallActive(own.walls?.[legModel], nowS))
    if (!choice.next && ownOpen && !exclude.some((x) => x.agent === agent && x.account === account)) {
      choice = { next: { agent, account, ...(legModel ? { model: legModel } : {}) }, out: choice.out ?? [], reasons: choice.reasons ?? [], preferred_taken: false }
    }
    if (!choice.next) return {}
    claimed = true
    return {
      status: 'handing_off',
      waiting: null,
      all_out: null,
      handoff: {
        from: { agent, account },
        to: choice.next,
        bundle_id: bundle?.id ?? null,
        reason: reason === 'limit' ? 'usage limit' : 'requested',
        // what was asked for, beside what was chosen: when a picked
        // destination walled between the click and the hand-off, the card
        // must say so rather than look like the pick was ignored
        requested_to: prefer ?? null,
        at: new Date().toISOString(),
      },
    }
  }, { onIllegal: 'skip' })
  // a claim the lifecycle refused (a record already ended or lost) is not a claim
  claimed = claimed && session?.status === 'handing_off'
  return { choice, claimed, session }
}

// A pick that could not be taken, said in the words the ladder already used.
// `choice.reasons` carries {agent, account, model, reason} for every rung the
// walk passed over, so the cost gate, the reserve and a `below:N` rule all have
// their own sentence sitting there; re-deriving the explanation from the
// account's `limited_until` printed "at its limit until unknown" for a rung
// that was never walled at all. The limit sentence stays as the fallback for a
// rung the walk never reached. Both names carry their model (rungLabel), or a
// downshift reads as "claude was picked but ...; handing off to claude".
// → { asked, got, why }
export function pickedAside({ prefer, next, choice, excluded = [], read = readUsage }) {
  const want = { agent: prefer.agent, account: prefer.account ?? 'default', model: prefer.model ?? null }
  const asked = rungLabel(want)
  const got = rungLabel(next)
  if (excluded.some((x) => x.agent === want.agent && x.account === want.account)) return { asked, got, why: 'the strict harness policy refused it' }
  const hit = (choice?.reasons ?? []).find((r) => r.agent === want.agent && r.account === want.account && (want.model ? (r.model ?? null) === want.model : true))
  if (hit?.reason) return { asked, got, why: hit.reason }
  return { asked, got, why: `it is at its limit until ${fmtReset(read(want.agent, want.account).limited_until)}` }
}

// The portable harness, decided before a leg starts (src/harness/index.mjs).
// Off by default: then this records nothing and changes nothing. On, it
// carries the source agent's working environment to the agent about to run,
// per the saved policy, and the session keeps the outcome so the board can say
// what transferred and what did not. Never throws into the session.
function prepareLegHarness({ sid, from, to }) {
  let outcome
  try { outcome = prepareHarnessForHandoff({ from, to, sessionId: sid }) } catch (err) { outcome = { state: 'error', policy: 'unknown', proceed: true, to, target: to, reason: String(err.message).slice(0, 200), summary: `harness error: ${String(err.message).slice(0, 120)}` } }
  if (outcome.state === 'off') return outcome
  updateSession(sid, { harness: outcome })
  const line = harnessLine(outcome)
  if (line) { say(line); appendEvent(sid, { type: outcome.proceed ? 'harness' : 'harness_blocked', summary: line, body: outcome.dropped?.length || outcome.attention?.length ? [...(outcome.attention ?? []).map((a) => `attention ${a.component}: ${a.reason}`), ...(outcome.dropped ?? []).map((d) => `dropped ${d.component}: ${d.item}: ${d.reason}`)].join('\n') : undefined }) }
  return outcome
}

// ---- the command ----
// `cwd` and `continued` are how `leg history continue` starts a leg on a
// conversation the agent's own store holds (src/history/cli.mjs): the leg runs
// in that conversation's folder, shares the checkout (its files are already
// there), and the session record carries the agent's id from the start.
export async function attach(agent, args = [], { open = true, cwd: cwdOpt = null, continued = null } = {}) {
  if (!SUPERVISED_AGENTS.includes(agent)) throw new Error(`unknown agent "${agent}" (claude|codex|agy|grok)`)
  // A gate that is already closed speaks first: an ended trial or a refused key
  // is exit 4 whether or not the agent is installed. It is asked without
  // starting a trial, so the check below still runs before a trial day is spent.
  const closed = entitlement({ startTrial: false })
  if (!allows(closed, 'run')) { say(describeLicense(closed)); return 4 }
  // before the trial, the board and the session record: none of them is
  // wanted for an agent this machine cannot start
  const missing = await agentMissing(agent)
  if (missing) { say(`${agent} is not installed: ${missing}.`); say(installLine(agent)); return 127 }
  // the paid gate: a valid key, or no session (exit 4). The bare agent is never
  // affected; only what Leg adds is licensed.
  const ent = entitlement()
  if (!allows(ent, 'run')) { say(describeLicense(ent)); return 4 }
  // `--resume-card <id>`: Take over on the board paused a card and handed the
  // human this command. The terminal opens in that card's own worktree, primed
  // from its bundle (redesign C.4). Leg's flag, never the agent's.
  const lifted = takeFlagValue(args, '--resume-card')
  args = lifted.args
  let card = null
  if (lifted.value !== null) {
    const hit = resolveCardId(lifted.value)
    if (!hit.id) {
      say(hit.matches.length
        ? `"${lifted.value}" matches ${hit.matches.length} cards (${hit.matches.slice(0, 5).join(', ')}); use the full id`
        : `no card matches "${lifted.value}" (leg card ls lists them)`)
      return 3
    }
    card = readCard(hit.id)
    if (!cardWorkRoot(card)) { say(`card ${hit.id} has no checkout on this machine yet; run it once, or open ${card.repo} yourself`); return 3 }
    // the same rule a card's own agents are under: nothing outside is repeated
    const first = lookFirst(card)
    if (first.length) { say(`Look first. ${lookWhy(first)} ${lookHow(hit.id)}`); return 3 }
  }
  // --no-worktree is Leg's flag, not the agent's: it never passes through.
  // A card take-over shares the card's checkout for the same reason: cutting a
  // second worktree on its branch is what Take over exists to avoid.
  const shareCheckout = args.includes('--no-worktree') || Boolean(continued) || Boolean(card)
  args = args.filter((a) => a !== '--no-worktree')
  // Consume both Leg switches even when they conflict; the opt-out wins.
  // After --, the remaining arguments belong to the client.
  const endOfOptions = args.indexOf('--')
  const options = endOfOptions < 0 ? args : args.slice(0, endOfOptions)
  const tail = endOfOptions < 0 ? [] : args.slice(endOfOptions)
  const autoApproveCli = options.includes('--no-auto-approve') ? false : options.includes('--auto-approve') ? true : null
  args = [...options.filter((a) => a !== '--no-auto-approve' && a !== '--auto-approve'), ...tail]
  const autoApprove = resolveAutoApprove({ cliFlag: autoApproveCli })
  const cwd = card ? realPath(cardWorkRoot(card)) : (cwdOpt ? realPath(cwdOpt) : process.cwd())
  const board = await ensureBoard({ open, wait: false })
  let accounts = readAccounts()
  const installed = await installedAgents()
  // The machine's preferences are copied into this terminal at start: the
  // ladder it walks, and the spending rules it walks it under. Later edits
  // reach a running terminal only through the board's per-terminal ladder.
  const prefs = readPreferences()
  const handoffOrder = prefs.handoff_order
  const handoffLadder = prefs.handoff_ladder
  let account = process.env.LEG_ACCOUNT || process.env.BATON_ACCOUNT || 'default'
  if (!(accounts[agent] ?? ['default']).includes(account)) { say(`no ${agent} account "${account}"; using default`); account = 'default' }
  // A persisted wall is only a cache. Ask Codex's read-only account endpoint
  // before using it to skip this login; an explicit true can clear an older
  // wall, false refreshes it, and unknown preserves it.
  if (agent === 'codex' && installed.codex && !process.env.BATON_CODEX_BIN) {
    const codexHome = envFor('codex', account).CODEX_HOME || LAYOUT.codex.home()
    await refreshCodexUsage(account, codexHome).catch(() => {})
  }
  if (agent === 'grok' && installed.grok && !process.env.BATON_GROK_BIN) {
    const grokHome = envFor('grok', account).GROK_HOME || LAYOUT.grok.home()
    await fetchGrokUsage({ configDir: grokHome }).catch(() => {})
  }
  // Start on an account that is not at its wall, if we already know one is.
  let startModel = null
  const nowS = Math.floor(Date.now() / 1000)
  const u0 = readUsage(agent, account)
  if (u0.limited_until && u0.limited_until > nowS) {
    // automatic: the human asked for this agent, not for this destination, so
    // the machine's own floors (the reserve, the spending gate) still apply to
    // the rung Leg substitutes for it.
    const alt = chooseNext({ agent, account, accounts, installed, order: handoffOrder, ladder: handoffLadder, nowS, maySpend: prefs.may_spend, reserve: prefs.reserve, climbBack: prefs.climb_back, automatic: true })
    if (alt.next) { say(`${agent} (${account}) is at its limit until ${fmtReset(u0.limited_until)}; starting ${rungLabel(alt.next)} instead`); agent = alt.next.agent; account = alt.next.account; startModel = alt.next.model ?? null }
    else say(`${agent} (${account}) is at its limit until ${fmtReset(u0.limited_until)}; starting anyway (every option is out)`)
  }
  const g = gitInfo(cwd)
  const sid = newSessionId(agent)
  const chain = candidates({ agent, account, accounts, order: handoffOrder, ladder: handoffLadder, model: startModel ?? modelFromArgs(agent, args) })
  // record the session BEFORE cutting a worktree, so a crash or Ctrl-C during
  // `git worktree add` still leaves a card (with a Remove button), never a
  // silent orphan under .baton-worktrees with no record and no button
  createSession({ id: sid, agent, account, cwd, repo: g.repo, branch: g.branch, argv: args, chain, worktree: null, owner: whoami(), handoffOrder, installed, runtimeCapabilities: [HANDOFF_ORDER_CAPABILITY], model: modelFromArgs(agent, args) ?? startModel })
  // the ladder is a copy too, so the board can edit this terminal's rungs
  // without changing the machine default under every other terminal
  updateSession(sid, { handoff_ladder: handoffLadder })
  if (continued) {
    // the agent's own id and transcript are known before the first turn, so
    // history dedups this leg against the conversation it continues at once
    const safeTranscript = (continued.transcript_path && insideKnownStore(continued.transcript_path)) ? continued.transcript_path : null
    updateSession(sid, { agent_session_id: continued.native_id ?? null, transcript_path: safeTranscript, task: continued.title ?? null, continued_from: { id: continued.id, provider: continued.provider, native_id: continued.native_id ?? null } },
      { event: { type: 'continued', summary: `continuing ${continued.id}${continued.title ? `: ${String(continued.title).slice(0, 120)}` : ''}` } })
  }
  let iso = null
  if (g.repo && !shareCheckout) {
    try { iso = isolate({ g, cwd, sid }) } catch (err) { say(`could not make a worktree (${String(err.message).split('\n')[0].slice(0, 200)}); sharing the checkout`); try { removeWorktree(g.repo, sid) } catch {} }
  }
  if (iso) updateSession(sid, { cwd: iso.cwd, branch: iso.branch, worktree: { path: iso.path, branch: iso.branch, base: iso.base } })
  updateSession(sid, { head_at_start: g.head, head: g.head, files_dirty: iso ? [] : g.dirty, board_url: board.url })
  say(`session ${sid} · ${agent}${account !== 'default' ? '/' + account : ''} · board ${board.url ?? 'off'}${board.started ? ' (started)' : ''} · next: ${chain.map(rungLabel).join(' → ') || 'none'}`)
  if (iso) {
    const others = iso.live.map((s) => `${s.agent} ${s.session_id.split('-').pop()}`).join(', ')
    say(`another session is live in this checkout (${others}): this one works in ${iso.cwd} on ${iso.branch}; Land on its card brings it to ${iso.base ?? 'nothing (detached HEAD)'} · --no-worktree to share`)
    appendEvent(sid, { type: 'worktree', summary: `own worktree ${iso.path} on ${iso.branch} from ${iso.base ?? 'a detached HEAD'}; live in the checkout: ${others}` })
  }

  let prompt = null
  if (card) {
    // the card's bundle is this terminal's first prompt, and the record says
    // where this terminal came from, so the board can draw the line back
    updateSession(sid, { lineage: { from: card.card_id, to: null }, task: card.task ?? null },
      { event: { type: 'continued', summary: `taking over card ${card.card_id} (${card.status} at ${card.station}) in ${cwd}` } })
    // what this terminal does outside is then part of the card's own history
    ledgerUpdate(card.card_id, { patch: { terminals: { ...readCard(card.card_id).terminals, [sid]: {} } } })
    prompt = takeOverPrompt(card, cwd)
    const known = foundLines(card.card_id)
    if (known.length) prompt += `\n\n## Outside this machine\n\n${known.join('\n')}`
    say(`taking over card ${card.card_id} in ${cwd}${card.last_bundle ? ` from bundle ${card.last_bundle}` : ''}`)
  }
  let legArgs = args
  let legModel = startModel
  let legResume = null
  let exit = 0
  // the first leg is the agent the human chose: its harness is prepared per
  // policy and recorded, never refused (strict applies to hand-offs)
  prepareLegHarness({ sid, from: null, to: agent })
  // unbounded: the 12-leg cap below stops a runaway chain, and the all-out wait
  // bounds a wait; a normal session runs one leg and exits
  for (let leg = 0; ; leg++) {
    // a request written while the last leg was handing off is read here, not
    // by the next leg's first tick (which would kill the agent it just started)
    if (leg > 0 && legBoundary(sid).end) { exit = 0; break }
    const s = readSession(sid)
    const r = await runLeg({ agent, account, args: legArgs, session: s, prompt, boardUrl: board.url, autoApprove, model: legModel, resume: legResume, before: leg > 0 && !legResume ? s.transcript_path ?? null : null })
    if (r.reason === 'exit') { exit = r.code ?? 0; break }
    // limit or handoff: bundle, choose next, go again in this terminal
    let cur = readSession(sid)
    say(r.reason === 'limit' ? `${agent} hit its usage limit${cur.limit?.detail ? `: ${cur.limit.detail.slice(0, 140)}` : ''}` : 'handing off as requested')
    const whyStopped = r.reason === 'limit' ? `${agent} usage limit` : 'handoff requested (the agent was stopped mid-turn; edits in the worktree may be half-applied)'
    let bundle = null
    try { bundle = saveSessionBundle(cur, { messages: messagesFor(agent, cur), why: whyStopped }); say(`bundle saved: ${bundle.path}`) } catch (err) { say(`bundle save failed: ${err.message}`) }
    // saveSessionBundle writes the notes file before it shells out to chb, so
    // even when chb is missing and the save throws, the context is on disk
    const notesFile = join(workRoot(cur) ?? cur.cwd, '.leg', `session-${sid}.md`)
    const out = terminalOutside(cur)
    if (out.ask.length || ((out.looked === null || out.unread.length) && autoApprove)) {
      if (!await askOutside({ sid, out })) {
        appendEvent(sid, { type: 'status', summary: 'ended before anyone said what happened outside; the next agent was not started' })
        exit = 3
        break
      }
    } else {
      updateSession(sid, { outside: out })
      if (out.looked === null) say(`Leg cannot read what ${agent} did outside this machine, so the next agent is told to look before it changes anything there`)
    }
    cur = readSession(sid)
    // destinations the strict harness policy refused during this hand-off
    const excluded = []
    // the destination a human picked on the board, if they picked one
    const prefer = r.target ?? null
    let claim = claimHandoffChoice({ sid, agent, account, model: cur.model ?? null, installed, bundle, reason: r.reason, exclude: excluded, prefer, automatic: r.reason !== 'handoff' })
    let choice = claim.choice
    let cancelled = false
    let blocked = false
    while (!choice.next) {
      if (excluded.length && !choice.out.length) { blocked = true; break }
      // every option is out: keep the terminal, count down to the SOONEST reset
      // (the current agent's own wall included — it may be the first back), then
      // start that option from the bundle. Ctrl-C (or End) quits with exit 3.
      const own = readUsage(agent, account)
      const all = [...choice.out]
      if (Number.isFinite(own.limited_until)) all.push({ agent, account, resets_at: own.limited_until, reason: own.limited_reason ?? 'limit' })
      all.sort((a, b) => (a.resets_at ?? Infinity) - (b.resets_at ?? Infinity))
      const first = all[0]
      const label = first ? `${first.agent}${first.account !== 'default' ? '/' + first.account : ''}` : 'unknown'
      say(`every option is out. First back: ${label} at ${first ? fmtReset(first.resets_at) : 'unknown'}`)
      for (const o of all) say(`  ${o.agent}${o.account !== 'default' ? '/' + o.account : ''}: resets ${fmtReset(o.resets_at)}`)
      say(`waiting for ${label}; Ctrl-C to quit`)
      // `type: 'reset'` tells this apart from the Notification hook's
      // `waiting` (a human being waited on). Same key, two shapes, one
      // discriminator; see the field comment in src/sessions.mjs.
      standBy(sid, { all_out: all, waiting: first ? { type: 'reset', agent: first.agent, account: first.account, resets_at: first.resets_at, since: new Date().toISOString() } : null }, { type: 'all_out', summary: `every option is out; waiting for ${label} at ${first ? fmtReset(first.resets_at) : 'unknown'}` })
      const r2 = await waitInTerminal({ sid, label, resetsAt: first?.resets_at ?? null })
      if (r2 === 'cancelled') { cancelled = true; break }
      claim = claimHandoffChoice({ sid, agent, account, model: cur.model ?? null, installed, bundle, reason: r.reason, exclude: excluded, prefer, automatic: r.reason !== 'handoff' })
      choice = claim.choice
    }
    if (cancelled) {
      updateSession(sid, { status: 'ended', ended_at: new Date().toISOString(), waiting: null }, { event: { type: 'ended', summary: 'quit while waiting for a reset (exit 3)' }, onIllegal: 'skip' })
      exit = 3
      break
    }
    // strict harness policy: a destination whose harness cannot be made safe is
    // refused and the next option is tried; when none is left the session ends
    // with exit 5 rather than launching an agent without its environment
    while (!blocked && choice.next) {
      const prepared = prepareLegHarness({ sid, from: agent, to: choice.next.agent })
      if (prepared.proceed) break
      excluded.push(choice.next)
      say(`${choice.next.agent} refused by the strict harness policy: ${prepared.reason ?? prepared.state}`)
      claim = claimHandoffChoice({ sid, agent, account, model: cur.model ?? null, installed, bundle, reason: r.reason, exclude: excluded, prefer, automatic: r.reason !== 'handoff' })
      choice = claim.choice
      if (!choice.next) blocked = true
    }
    if (blocked) {
      say('every remaining option was refused by the strict harness policy; stopping (exit 5). Fix what needs attention (leg harness status) or relax the policy (leg harness policy sync), then run leg again in this directory.')
      updateSession(sid, { status: 'ended', ended_at: new Date().toISOString(), exit_code: 5, waiting: null }, { event: { type: 'ended', summary: 'strict harness policy refused every destination; stopped (exit 5)' }, onIllegal: 'skip' })
      exit = 5
      break
    }
    const next = choice.next
    // A pick that could not be taken is never silent: between the click and
    // this moment that account can wall, or the strict harness policy can
    // refuse it, and a terminal that quietly went somewhere else is the kind
    // of surprise this board exists to remove.
    if (prefer && !choice.preferred_taken) {
      const { asked, got, why } = pickedAside({ prefer, next, choice, excluded })
      say(`${asked} was picked but ${why}; handing off to ${got} instead`)
      appendEvent(sid, { type: 'status', summary: `${asked} was picked for this hand-off but ${why}; ${got} took it instead` })
    }
    // bound the number of hand-offs in one terminal so a chain that limits
    // instantly can never loop forever; stopping is explicit, not a silent exit 0
    if (leg >= 11) {
      // Nothing reloads a bundle on a fresh `leg <agent>`, so this used to
      // promise a hand-off that never happened. The path and the reader are the
      // true part.
      say(`reached the 12-leg hand-off limit for one session; stopping.${bundle?.path ? ` The bundle is at ${bundle.path}; \`leg resume\` prints the hand-off it describes. A fresh \`leg <agent>\` here is a new session and does not load it: point that agent at the file.` : ' No bundle was saved for this hand-off.'}`)
      updateSession(sid, { status: 'ended', ended_at: new Date().toISOString(), exit_code: 3 }, { event: { type: 'ended', summary: 'reached the 12-leg hand-off limit; stopped (exit 3)' }, onIllegal: 'skip' })
      exit = 3
      break
    }
    // Every rung the ladder walked past, in the ledger, with the reason: a
    // terminal that skipped claude/fable because credits are off must say so
    // (B.3). "not installed" is left out: that one is about this machine, not
    // about this hand-off, and it would repeat on every leg.
    for (const why of choice.reasons ?? []) {
      if (why.reason === 'not installed on this machine') continue
      const line = skipLine(why)
      say(line)
      appendEvent(sid, { type: 'status', summary: line })
    }
    // The hand-offs that keep the conversation (src/usage.mjs keepsConversation):
    // a claude downshift on the same login, or another claude login that can
    // see this transcript. `--resume <id>` starts the next leg inside the same
    // conversation, so the bundle is not written into a prompt and nothing is
    // re-explained. Every other rung takes the bundle. The destination account
    // is refreshed first so a login made by an older Leg gets its `projects`
    // junction before the rule looks for the transcript through it.
    const fromRung = { agent, account, model: cur.model ?? null }
    if (next.account !== 'default') refreshAccount(next.agent, next.account)
    const keepsConversation = keepsConversationRule({ from: fromRung, to: next, session: cur })
    appendEvent(sid, { type: 'handoff', summary: `${rungLabel(fromRung)} → ${rungLabel(next)}${keepsConversation ? ' (kept the conversation)' : bundle ? ` (bundle ${bundle.id})` : ''}` })
    const notes = terminalNotes(cur.outside)
    if (keepsConversation) {
      // it remembers its own work; what a person found since is news to it
      prompt = cur.outside?.found ? notes : null
    } else if (bundle) {
      prompt = resumePrompt(cur, bundle, next)
    } else {
      const delta = sessionCommitDelta(workRoot(cur) ?? cur.cwd, cur)
      const fallbackAction = delta.isClean && delta.newCommits.length > 0
        ? `The previous agent committed changes (${delta.newCommits.length} commit(s)) and left a clean working tree. Check git log and verify whether the task is already complete before doing redundant work; continue only if work remains.`
        : 'Check git status and git diff, then continue the work.'
      prompt = `You are taking over an interactive coding session from ${agent}.${existsSync(notesFile) ? ` Read ${notesFile} in this directory first (the previous agent's notes: task, last messages, dirty files).` : ''} ${fallbackAction} The task: ${cur.task ?? 'see the recent changes'}`
    }
    if (notes && !keepsConversation) prompt = `${prompt}\n\n${notes}`
    say(`starting ${rungLabel(next)} in this terminal ${keepsConversation ? 'with --resume: kept the conversation' : 'from the bundle'}`)
    legResume = keepsConversation ? cur.agent_session_id : null
    legModel = next.model ?? null
    agent = next.agent; account = next.account; legArgs = []
    // the chain is what comes after the agent now taking over, not after the
    // one that started the session: the card's "next" names a live option
    updateSession(sid, (fresh) => {
      const freshOrder = normalizeHandoffOrder(fresh.handoff_order)
      const freshLadder = ladderFor(fresh)
      return { lineage: { from: cur.agent, to: next.agent }, chain: candidates({ agent: next.agent, account: next.account, model: next.model ?? null, accounts: readAccounts(), order: freshOrder, ladder: freshLadder }) }
    })
  }
  const fin = readSession(sid)
  if (fin && fin.status !== 'ended') updateSession(sid, { status: 'ended', ended_at: new Date().toISOString(), exit_code: exit }, { event: { type: 'ended', summary: `session ended (exit ${exit})` }, onIllegal: 'skip' })
  // Every way out of the loop arrives here: a clean exit, a cancelled wait, the
  // 12-leg cap, an agent that never started. The terminal is gone, so RESUME.md
  // must stop describing it as live — Leg owns that file, and leaving the last
  // hand-off sitting there is exactly the lie this rewrite exists to stop.
  try { endSessionPointer(readSession(sid)) } catch (err) { appendEvent(sid, { type: 'error', summary: `resume pointer not rewritten: ${err.message.slice(0, 160)}` }) }
  try { clearControl(sid) } catch {}
  // the board this terminal started may still be coming up: claim it before we
  // go, or `leg down` has nothing to stop
  await claimBoardBeforeExit(board.settled)
  return exit
}

export function resolveArgs(argv) {
  const [agent, ...rest] = argv
  return { agent, args: rest }
}

void existsSync; void resolve
