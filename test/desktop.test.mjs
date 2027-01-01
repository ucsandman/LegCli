// leg desktop: one window on the board that is already there. No browser is
// started here; the spawn is handed in.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { makeHome } from './helpers.mjs'

const HOME = makeHome()
process.env.LEG_HOME = HOME
process.env.BATON_HOME = HOME
const { PAGES, browserCandidates, desktop, windowArgs, windowEnv } = await import('../src/desktop.mjs')

const board = async (o) => { board.asked = o; return { url: 'http://127.0.0.1:4747' } }
function starter(fail = null) {
  const calls = []
  const start = (bin, argv, opts) => {
    calls.push({ bin, argv, opts })
    const child = Object.assign(new EventEmitter(), { pid: 42, unref() { child.released = true } })
    setImmediate(() => child.emit(fail ? 'error' : 'spawn', fail))
    return child
  }
  return { calls, start }
}

test('the window opens the page on the local board, in a profile of its own, and opens no tab beside it', async () => {
  const s = starter()
  const r = await desktop({ page: 'inbox', board, candidates: ['Z:/nope', process.execPath], start: s.start })
  assert.deepEqual([r.ok, r.window, r.url], [true, true, 'http://127.0.0.1:4747/inbox'])
  assert.deepEqual(board.asked, { open: false })
  assert.equal(s.calls.length, 1)
  assert.equal(s.calls[0].bin, process.execPath)
  assert.deepEqual(s.calls[0].argv, windowArgs('http://127.0.0.1:4747/inbox', join(HOME, 'desktop-profile')))
  assert.equal(s.calls[0].opts.shell, undefined)
})

test('no flag weakens the browser, and no key of yours is handed to it', () => {
  const argv = windowArgs('http://127.0.0.1:4747/', 'p').join(' ')
  assert.doesNotMatch(argv, /no-sandbox|remote-debugging|disable-web-security|allow-|load-extension/)
  assert.deepEqual(windowEnv({ PATH: 'x', LEG_TOKEN: 'a', NPM_TOKEN: 'b', LEG_HUB_DASHCLAW_KEY: 'c', STRIPE_SECRET_KEY: 'd', LEG_LICENSE_PRIVATE_KEY_B64: 'e' }), { PATH: 'x' })
})

test('without Edge or Chrome the page opens in the usual browser; an unknown page opens nothing', async () => {
  const opened = []
  const r = await desktop({ page: 'health', board, candidates: ['Z:/nope'], fallback: (u) => opened.push(u), start: () => { throw new Error('started') } })
  assert.deepEqual([r.ok, r.window, opened], [true, false, ['http://127.0.0.1:4747/health']])
  for (const page of ['../x', 'constructor', 'http://evil.test']) assert.equal((await desktop({ page, board })).ok, false, page)
  assert.deepEqual(Object.keys(PAGES), ['board', 'inbox', 'projects', 'health', 'floor'])
})

test('a board that is off, or that did not start, and a window that fails are said, not hidden', async () => {
  assert.match((await desktop({ board: async () => ({ url: null, skipped: true }) })).error, /LEG_NO_BOARD/)
  assert.match((await desktop({ board: async () => ({ url: 'http://127.0.0.1:1', failed: true }) })).error, /did not start/)
  const s = starter(new Error('EACCES'))
  assert.match((await desktop({ board, candidates: [process.execPath], start: s.start })).error, /EACCES/)
})

test('Windows looks for Edge first, in the places Windows installs it', () => {
  const c = browserCandidates({ 'ProgramFiles(x86)': 'C:\\PF86', ProgramFiles: 'C:\\PF' }, 'win32')
  assert.match(c[0], /PF86.*msedge\.exe$/)
  assert.ok(c.some((p) => /chrome\.exe$/.test(p)))
  assert.equal(browserCandidates({ LEG_DESKTOP_BROWSER: 'D:\\b.exe' }, 'win32')[0], 'D:\\b.exe')
})
