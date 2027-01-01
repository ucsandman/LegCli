// desktop: the board in a window of its own.
//
// The smallest shell that does the job: an installed Edge or Chrome opened
// with --app, on the same local board every browser tab uses. No second
// runtime, no bundled browser, no bridge between page and machine beyond the
// HTTP API the board already guards, and nothing to install or update. The
// window keeps its own profile under LEG_HOME, so it shares no cookies,
// extensions or sign-ins with the browser you use.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { ensureBoard } from './attach.mjs'
import { openBoard } from './launcher.mjs'
import { home } from './store.mjs'

export const PAGES = { board: '/', inbox: '/inbox', projects: '/projects', health: '/health', floor: '/floor' }

export function browserCandidates(env = process.env, platform = process.platform) {
  const named = env.LEG_DESKTOP_BROWSER ? [env.LEG_DESKTOP_BROWSER] : []
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean)
    return [...named, ...['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe'].flatMap((rel) => roots.map((r) => join(r, rel)))]
  }
  if (platform === 'darwin') return [...named, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium']
  return [...named, ...['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'].flatMap((n) => String(env.PATH ?? '').split(delimiter).filter(Boolean).map((d) => join(d, n)))]
}

export const windowArgs = (url, profile) => [`--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-sync', '--window-size=1200,900']

// The window needs a display, not this shell's keys.
export function windowEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/(_KEY|_TOKEN|_SECRET|_PASSWORD|_KEY_B64)$/i.test(k)))
}

export async function desktop({ page = 'board', out = () => {}, board = ensureBoard, candidates = browserCandidates(), start = spawn, fallback = openBoard } = {}) {
  if (!Object.hasOwn(PAGES, page)) return { ok: false, error: `unknown page "${page}" (${Object.keys(PAGES).join(', ')})` }
  const b = await board({ open: false })
  if (!b.url || b.failed) return { ok: false, error: b.skipped ? 'LEG_NO_BOARD=1 is set, so there is no board to show' : 'the board did not start; leg status says why' }
  const url = new URL(PAGES[page], b.url).href
  const bin = candidates.find((p) => existsSync(p))
  if (!bin) {
    fallback(url)
    out(`No Edge or Chrome was found, so ${url} is opening in your browser instead. LEG_DESKTOP_BROWSER names another one.`)
    return { ok: true, window: false, url }
  }
  const profile = join(home(), 'desktop-profile')
  mkdirSync(profile, { recursive: true })
  const child = start(bin, windowArgs(url, profile), { detached: true, windowsHide: false, stdio: 'ignore', env: windowEnv() })
  const failed = await new Promise((res) => { child.on('error', res); child.on('spawn', () => res(null)) })
  if (failed) return { ok: false, error: `the window did not open: ${failed.message}. ${url} works in any browser` }
  child.unref()
  out(`Leg is open in its own window: ${url}`)
  return { ok: true, window: true, url, pid: child.pid }
}
