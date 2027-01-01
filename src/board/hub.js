// Inbox, Projects and Health: three pages over /api/inbox, /api/projects and
// /api/hub (src/hub/). The server decides every word of status; this file
// prints it. Nothing here rounds "says done" up to "done", and a source that
// could not be read is named before anything is called quiet.
//
// The time grammar and the login helpers are sessions.js's, copied as floor.js
// copies them: the board scripts cannot import from each other.
(function () {
  'use strict'

  const PAGE = { '/projects': 'projects', '/health': 'health' }[location.pathname.replace(/\/$/, '')] || 'inbox'
  const EVERY_MS = { inbox: 10000, projects: 15000, health: 30000 }[PAGE]
  const only = new URLSearchParams(location.search).get('project')

  // ---- shared primitives --------------------------------------------------
  function getToken() { try { return localStorage.getItem('legToken') || localStorage.getItem('batonToken') || '' } catch { return '' } }
  async function api(path, { method = 'GET', body } = {}) {
    const headers = { 'Content-Type': 'application/json' }
    const token = getToken()
    if (token) headers.Authorization = `Bearer ${token}`
    const r = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) throw Object.assign(new Error(data.error || `${r.status} ${r.statusText}`), { status: r.status })
    return data
  }
  function el(tag, attrs, children) {
    const n = document.createElement(tag)
    for (const [k, v] of Object.entries(attrs || {})) { if (v === null || v === undefined || v === false) continue; if (k === 'class') n.className = v; else n.setAttribute(k, v === true ? '' : v) }
    for (const c of children || []) { if (c === null || c === undefined || c === false) continue; n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c) }
    return n
  }
  function ago(ms) {
    const s = Math.max(0, Math.floor(ms / 1000))
    if (s < 60) return `${s}s`
    const m = Math.floor(s / 60)
    if (m < 60) return `${m}m`
    const h = Math.floor(m / 60)
    if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ''}`
    const d = Math.floor(h / 24)
    return `${d}d${h % 24 ? ` ${h % 24}h` : ''}`
  }
  function spoken(ms) {
    const m = Math.max(0, Math.floor(ms / 60000))
    if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`
    const h = Math.floor(m / 60)
    const rest = m % 60
    if (h < 48) return `${h} hour${h === 1 ? '' : 's'}${rest ? ` ${rest} minute${rest === 1 ? '' : 's'}` : ''}`
    return `${Math.floor(h / 24)} days`
  }
  function clockAt(ms) {
    if (!Number.isFinite(ms)) return 'unknown'
    const d = new Date(ms)
    const out = Math.abs(ms - Date.now())
    if (out < 20 * 3600000) return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    if (out < 6 * 86400000) return d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
  }
  function until(epochS) { return Number.isFinite(epochS) ? clockAt(epochS * 1000) : 'unknown' }
  const IDS = ['claude', 'codex', 'agy', 'grok', 'fake']
  function idOf(agent) { return IDS.includes(agent) ? agent : 'fake' }
  function accountLabel(a) { return a.label || (a.account === 'default' ? a.agent : `${a.agent}/${a.account}`) }
  function acctState(a) {
    if (a.shared === false) return 'notshared'
    if (a.loading) return 'loading'
    if (Number.isFinite(a.limited_until) && a.limited_until * 1000 > Date.now()) return 'walled'
    if (!a.five_hour && !a.seven_day) return 'noreading'
    if (a.stale && a.agent !== 'agy') return 'stale'
    return 'ok'
  }
  function worstWindow(a) {
    const w = [a.five_hour, a.seven_day].filter((x) => x && Number.isFinite(x.pct)).sort((x, y) => y.pct - x.pct)
    return w[0] || a.five_hour || a.seven_day || null
  }
  const plural = (n, word, many) => `${n} ${n === 1 ? word : many || `${word}s`}`
  const since = (ts) => { const t = Date.parse(ts || ''); return Number.isFinite(t) ? `${ago(Date.now() - t)} ago` : '' }
  const sentence = (t) => `${t[0].toUpperCase()}${t.slice(1)}${/[.!?]$/.test(t) ? '' : '.'}`
  const and = (list) => (list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`)

  const root = document.getElementById('hub')
  const line = document.getElementById('hub-line')
  const sub = document.getElementById('hub-sub')
  const toastBox = document.getElementById('toast')
  let toastTimer = null
  function toast(msg) { toastBox.textContent = msg; toastBox.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => toastBox.classList.remove('show'), 8000) }
  const head = (title, n, meta) => el('div', { class: 'section-head' }, [el('h2', {}, [title, n === null ? null : ' ', n === null ? null : el('span', { class: 'region-count' }, [String(n)])]), meta ? el('p', { class: 'region-meta' }, [meta]) : null])
  const region = (...kids) => el('section', { class: 'hub-region' }, kids)
  // what was open stays open across a redraw
  const opened = new Set()
  function more(key, label, kids) {
    const d = el('details', { class: 'hub-more', open: opened.has(key) }, [el('summary', {}, [label]), ...kids])
    d.addEventListener('toggle', () => { if (d.open) opened.add(key); else opened.delete(key) })
    return d
  }

  // ---- inbox --------------------------------------------------------------
  const STATUS = {
    requested: ['asks for approval', 'warn'], waiting: ['waiting on you', 'warn'], approved: ['approved, not started', null], running: ['running', null],
    blocked: ['blocked', 'warn'], conflict: ['two agents overlap', 'warn'], claimed: ['says done, evidence does not hold', 'danger'], completed: ['completed, not checked', null], verified: ['completed, checked by Leg', 'ok'],
    failed: ['failed', 'danger'], denied: ['denied', 'danger'], expired: ['expired', null], cancelled: ['cancelled', null], lost: ['lost', 'danger'], unreadable: ['cannot be read', 'danger'],
  }
  const SOURCE = { leg: 'Leg', dashclaw: 'DashClaw', 'agent-comms': 'Agent handoffs' }

  const linkOut = (l) => el('a', { class: 'btn btn-secondary', href: l.href, ...(l.external ? { target: '_blank', rel: 'noopener noreferrer' } : {}) }, [l.label])

  function approveButton(e, lead) {
    const b = el('button', { type: 'button', class: `btn ${lead ? 'btn-primary' : 'btn-secondary'}`, 'data-key': `approve:${e.id}`, 'aria-label': `Approve: ${e.action.what}` }, [e.action.label])
    b.addEventListener('click', async () => {
      b.disabled = true
      try {
        await api('/api/inbox/approve', { method: 'POST', body: { id: e.id, revision: e.action.revision } })
        toast(`Approved: ${e.title}`)
      } catch (err) { toast(err.message) }
      refresh(true)
    })
    return b
  }

  // Did it happen? Only a person can look where it would show. What they typed
  // is kept across a redraw, and neither answer is the suggested one.
  const typed = new Map()
  function foundForm(e) {
    const id = `found-${e.id}`
    const input = el('input', { type: 'text', id, 'data-key': id, autocomplete: 'off', maxlength: '500', placeholder: 'A link, or what you saw there' })
    input.value = typed.get(e.id) || ''
    input.addEventListener('input', () => typed.set(e.id, input.value))
    const error = el('p', { class: 'hub-problem', role: 'alert', hidden: true })
    const buttons = [['yes', 'It happened'], ['no', 'It did not happen']].map(([happened, label]) => {
      const b = el('button', { type: 'button', class: 'btn btn-secondary', 'data-key': `${id}:${happened}`, 'aria-label': `${label}: ${e.title}` }, [label])
      b.addEventListener('click', () => save(happened))
      return b
    })
    // one answer for the project, where the whole question is about commands Leg does not know
    const stays = e.action.stays && el('button', { type: 'button', class: 'btn btn-secondary', 'data-key': `${id}:stays`, 'aria-describedby': `${id}-stays` }, ['Commands here stay on this machine'])
    if (stays) { stays.addEventListener('click', () => save(null)); buttons.push(stays) }
    async function save(happened) {
      buttons.forEach((b) => { b.disabled = true })
      try {
        if (happened) await api('/api/inbox/found', { method: 'POST', body: { id: e.id, revision: e.action.revision, happened, evidence: input.value } })
        else await api('/api/inbox/stays', { method: 'POST', body: { id: e.id, revision: e.action.revision } })
        typed.delete(e.id)
        toast(!happened ? `Saved for ${e.project}. You can take it back under More settings, where a card is added.` : e.action.carries_on ? 'Saved. Leg carries on and tells the next agent.' : 'Saved. Nothing was started.')
        refresh(true)
      } catch (err) {
        buttons.forEach((b) => { b.disabled = false })
        if (err.status !== 400) { toast(err.message); refresh(true); return }
        error.textContent = sentence(err.message)
        error.hidden = false
        input.focus()
      }
    }
    return el('div', { class: 'hub-form', role: 'group', 'aria-label': e.action.what }, [
      el('label', { for: id }, [`${e.action.what}. ${e.action.carries_on ? 'Leg then carries on, and tells the next agent.' : 'Nothing is started by this.'}`]),
      el('div', { class: 'hub-actions' }, [input, ...buttons.filter((b) => b !== stays)]), error,
      stays ? el('div', { class: 'hub-actions' }, [stays, el('span', { class: 'hub-meta', id: `${id}-stays` }, [`Leg then stops asking about commands it does not know in ${e.project}. A change it does know still waits for you.`])]) : null,
    ])
  }

  function inboxRow(e, lead) {
    const [word, tone] = STATUS[e.status] || [e.status, 'warn']
    const closes = e.expires_at && Date.parse(e.expires_at) > Date.now() ? `closes in ${ago(Date.parse(e.expires_at) - Date.now())}` : ''
    const facts = e.evidence || []
    const approves = e.action && e.action.type === 'approve'
    return el('li', { class: 'hub-row', 'data-id': e.id }, [
      el('p', { class: 'hub-status' }, [el('span', { class: `mark${tone ? ` tone-${tone}` : ''}`, 'aria-hidden': 'true' }), word]),
      el('div', { class: 'hub-body' }, [
        el('p', { class: 'hub-title' }, [e.title]),
        el('p', { class: 'hub-meta' }, [[e.project, e.who, e.seen_in.map((s) => SOURCE[s] || s).join(' and ')].filter(Boolean).join(', ')]),
        e.detail ? el('p', { class: 'hub-detail' }, [e.detail]) : null,
        approves ? el('p', { class: 'hub-detail' }, [`Approving does this: ${e.action.what}`]) : null,
        ...(e.problems || []).map((p) => el('p', { class: 'hub-problem' }, [sentence(p)])),
        e.stale_since ? el('p', { class: 'hub-problem' }, [`Last read ${since(e.stale_since)}. It may have changed since.`]) : null,
        e.action && !approves ? foundForm(e) : null,
        approves || (e.links || []).length ? el('div', { class: 'hub-actions' }, [approves ? approveButton(e, lead) : null, ...(e.links || []).map(linkOut)]) : null,
        facts.length ? more(`ev:${e.id}`, 'Evidence', [el('dl', { class: 'hub-facts' }, facts.flatMap((f) => [el('dt', {}, [f.label]), el('dd', {}, [f.value || 'none', f.checked_by ? el('span', { class: 'hub-by' }, [`checked by ${f.checked_by}`]) : null])]))]) : null,
      ]),
      el('p', { class: 'hub-when' }, [closes || since(e.at)]),
    ])
  }

  function renderInbox(d) {
    const mine = (list) => (only ? list.filter((e) => e.project_id === only) : list)
    const needs = mine(d.needs)
    const active = mine(d.active)
    const recent = mine(d.recent)
    if (window.legNav) window.legNav.setCount(d.needs.length)
    const connected = d.sources.filter((s) => s.state !== 'unconfigured' && s.capabilities.inbox)
    const broken = connected.filter((s) => s.state !== 'ok')
    line.textContent = needs.length ? `${needs.length === 1 ? 'One thing needs' : `${needs.length} things need`} you.` : broken.length ? 'Nothing needs you in what Leg can read.' : 'Nothing needs you.'
    const read = connected.filter((s) => s.volume).map((s) => `${s.id === 'leg' ? 'its own work' : `${SOURCE[s.id] || s.label}${s.id === 'dashclaw' && s.where ? ` at ${s.where}` : ''}`} (${s.volume.read})`)
    sub.replaceChildren(`Leg read ${and(read) || 'nothing'}.${only ? ' Showing one project. ' : ''}`, ...(only ? [el('a', { href: '/inbox' }, ['Show every project'])] : []))
    const notes = connected.filter((s) => s.error || s.note).map((s) => el('p', { class: 'hub-problem' }, [`${s.label}: ${s.error || s.note}${s.state === 'stale' && s.read_at ? ` Showing what it said ${since(s.read_at)}.` : ''}`]))
    const firstAction = needs.find((e) => e.action && e.action.type === 'approve')
    return [
      notes.length ? el('div', { class: 'hub-notes' }, [...notes, el('p', { class: 'hub-meta' }, [el('a', { href: '/health' }, ['See every source on Health'])])]) : null,
      needs.length ? region(head('Needs you', needs.length), el('ul', { class: 'hub-list' }, needs.map((e) => inboxRow(e, e === firstAction)))) : null,
      active.length ? region(head('In progress', active.length), el('ul', { class: 'hub-list' }, active.map((e) => inboxRow(e, false)))) : null,
      region(head('Finished', recent.length, recent.length ? `The last 7 days from Leg and 14 from handoffs.${d.recent_total > d.recent.length ? ` Showing ${d.recent.length} of ${d.recent_total}.` : ''}` : 'Nothing has finished in the last 7 days.'), recent.length ? el('ul', { class: 'hub-list' }, recent.map((e) => inboxRow(e, false))) : null),
    ]
  }

  // ---- projects -----------------------------------------------------------
  const CARD_WORDS = [['approval', 'waiting on you'], ['uncertain', 'uncertain, look first'], ['failed', 'failed'], ['paused', 'paused'], ['running', 'running'], ['claimable', 'ready to start'], ['verified', 'checked by Leg'], ['unverified', 'finished, not checked'], ['cancelled', 'cancelled']]

  function sessionRow(s) {
    const facts = [s.model, s.branch ? `${s.branch}${s.own_worktree ? ', own worktree' : ''}` : null, plural(s.files, 'file changed', 'files changed'), s.ahead ? plural(s.ahead, 'commit to land', 'commits to land') : null].filter(Boolean)
    const state = s.waiting ? (s.waiting.on_you ? 'waiting on you' : `back ${until(s.waiting.resets_at)}`) : s.status.replace('_', ' ')
    return el('li', { class: 'hub-row' }, [
      el('p', { class: 'hub-status' }, [el('span', { class: `dot id-${idOf(s.agent)}`, 'aria-hidden': 'true' }), s.account === 'default' ? s.agent : `${s.agent}/${s.account}`]),
      el('div', { class: 'hub-body' }, [
        el('p', { class: 'hub-title' }, [s.task || 'No prompt yet']),
        el('p', { class: 'hub-meta' }, [facts.join(', ')]),
        s.waiting && s.waiting.on_you ? el('p', { class: 'hub-problem' }, [s.waiting.message]) : null,
        el('div', { class: 'hub-actions' }, [el('a', { class: 'btn btn-secondary', href: `/#session=${encodeURIComponent(s.id)}`, 'aria-label': `Open terminal ${s.short}` }, ['Open terminal'])]),
      ]),
      el('p', { class: 'hub-when' }, [state]),
    ])
  }

  function project(p) {
    const cards = CARD_WORDS.filter(([k]) => p.cards[k]).map(([k, w]) => `${p.cards[k]} ${w}`)
    const dirty = p.worktrees.filter((w) => w.dirty)
    const l = p.landed
    return el('section', { class: 'hub-region', id: p.id }, [
      head(p.name, null, [plural(p.sessions.length, 'live terminal'), plural(p.worktrees.length, 'worktree'), p.last_at ? `last moved ${since(p.last_at)}` : null].filter(Boolean).join(', ')),
      ...p.conflicts.map((c) => el('p', { class: 'hub-problem' }, [`${c.text} ${c.kind === 'checkout' ? 'One can overwrite the other.' : 'The second one to land may conflict.'}`])),
      cards.length ? el('p', { class: 'hub-detail' }, [`Cards: ${cards.join(', ')}.`]) : null,
      l ? el('p', { class: 'hub-detail' }, [`Landed ${since(l.at)}${l.what ? `: ${l.what}` : ''}${l.sha ? ` (${l.sha})` : ''}, ${l.tested ? 'tests passed first' : 'not tested'}.`]) : null,
      p.sessions.length ? el('ul', { class: 'hub-list' }, p.sessions.map(sessionRow)) : null,
      el('div', { class: 'hub-actions' }, [el('a', { class: 'btn btn-secondary', href: `/inbox?project=${encodeURIComponent(p.id)}`, }, [`Inbox for ${p.name}`])]),
      more(`wt:${p.id}`, `Worktrees${dirty.length ? `, ${dirty.length} with uncommitted changes` : ''}`, [
        el('ul', { class: 'hub-paths' }, p.worktrees.map((w) => el('li', {}, [el('code', {}, [w.path]), el('span', {}, [[w.branch, w.main ? 'main checkout' : w.owner === 'external' ? 'not Leg\'s' : `a ${w.owner}'s`, !w.exists ? 'folder is gone' : w.dirty === null ? 'not read' : w.dirty ? plural(w.dirty, 'uncommitted change') : 'clean', w.stale ? 'untouched for two weeks' : null].filter(Boolean).join(', ')])]))),
        el('p', { class: 'hub-meta' }, ['Project id ', el('code', {}, [p.id])]),
      ]),
    ])
  }

  function renderProjects(d) {
    const live = d.projects.filter((p) => p.sessions.length)
    const terminals = live.reduce((n, p) => n + p.sessions.length, 0)
    const onYou = live.reduce((n, p) => n + p.sessions.filter((s) => s.waiting && s.waiting.on_you).length, 0)
    line.textContent = !d.projects.length ? 'No projects yet.' : terminals ? `${plural(terminals, 'terminal is', 'terminals are')} open in ${plural(live.length, 'project')}${onYou ? `, ${onYou} waiting on you` : ''}.` : 'No terminal is open.'
    sub.textContent = d.projects.length ? `Leg read ${plural(d.volume.terminals, 'terminal')}, ${plural(d.volume.cards, 'card')} and ${plural(d.volume.worktrees, 'worktree')} across ${plural(d.projects.length, 'project')}.` : 'Start an agent with leg claude in a repository and it shows up here.'
    return d.projects.map(project)
  }
  async function capacity() {
    const box = document.getElementById('hub-capacity')
    if (!window.legStrip) return
    window.legStrip.use({ el, accountLabel, idOf, acctState, worstWindow, until, clockAt, spoken })
    try {
      const v = await api('/api/sessions')
      box.hidden = !(v.accounts || []).length
      window.legStrip.capacityStrip(v.accounts || [])
    } catch { box.hidden = true }
  }

  // ---- health -------------------------------------------------------------
  const STATE = { ok: ['reading', 'ok'], stale: ['out of date', 'warn'], unavailable: ['not answering', 'danger'], unconfigured: ['not connected', null] }
  const ABOUT = {
    dashclaw: 'Approvals your DashClaw policies are holding. Leg shows them and links to DashClaw, where you decide.',
    'agent-comms': 'Handoffs one agent asked another to do, with their approvals and receipts.',
    agnostic: 'The shared harness: its version, the last doctor result, guards and the learning loop.',
    declick: 'The command-line tools your agents can call.',
  }
  const FOLDER = { 'agent-comms': 'agent-comms folder', agnostic: 'agnostic-ai checkout', declick: 'declick folder (empty for the usual one)' }
  const CAN = { inbox: 'inbox', approve: 'approve', send: 'send', health: 'health', doctor: 'doctor', sync: 'sync', tools: 'tools', run: 'run' }

  function connectForm(s) {
    const input = el('input', { type: 'text', id: `path-${s.id}`, name: 'path', autocomplete: 'off', spellcheck: 'false' })
    const error = el('p', { class: 'hub-problem', role: 'alert', hidden: true })
    const f = el('form', { class: 'hub-form' }, [el('label', { for: `path-${s.id}` }, [`Full path of the ${FOLDER[s.id]}`]), el('div', { class: 'hub-actions' }, [input, el('button', { type: 'submit', class: 'btn btn-secondary' }, ['Connect'])]), error])
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault()
      try { await api('/api/hub/sources', { method: 'POST', body: { id: s.id, path: input.value } }); input.blur(); toast(`${s.label} is connected. Leg only reads it.`); refresh(true) } catch (err) { error.textContent = sentence(err.message); error.hidden = false }
    })
    return f
  }
  function disconnectButton(s) {
    const b = el('button', { type: 'button', class: 'btn btn-secondary', 'aria-label': `Disconnect ${s.label}` }, ['Disconnect'])
    b.addEventListener('click', async () => { try { await api('/api/hub/sources', { method: 'DELETE', body: { id: s.id } }); toast(`Leg no longer reads ${s.label}.`) } catch (err) { toast(err.message) } refresh(true) })
    return b
  }

  function sourceRow(s) {
    const [word, tone] = STATE[s.state]
    const can = Object.entries(s.capabilities).map(([k, v]) => `${CAN[k] || k}: ${v}`).join('; ')
    return el('li', { class: 'hub-row' }, [
      el('p', { class: 'hub-status' }, [el('span', { class: `mark${tone ? ` tone-${tone}` : ''}`, 'aria-hidden': 'true' }), word]),
      el('div', { class: 'hub-body' }, [
        el('p', { class: 'hub-title' }, [s.label]),
        ABOUT[s.id] ? el('p', { class: 'hub-detail' }, [ABOUT[s.id]]) : null,
        s.error ? el('p', { class: 'hub-problem' }, [sentence(s.error)]) : null,
        s.note ? el('p', { class: 'hub-problem' }, [s.note]) : null,
        s.state === 'unconfigured' && s.id === 'dashclaw' ? el('p', { class: 'hub-detail' }, ['Connect it in a terminal, because its key goes with the address: ', el('code', {}, ['leg hub connect dashclaw <url>'])]) : null,
        s.state === 'unconfigured' && FOLDER[s.id] ? connectForm(s) : null,
        s.state !== 'unconfigured' ? el('p', { class: 'hub-meta' }, [s.where && s.id !== 'leg' ? el('code', {}, [s.where]) : null, s.volume ? `${s.where && s.id !== 'leg' ? ', ' : ''}${s.volume.read} of ${s.volume.total} read` : null]) : null,
        s.state !== 'unconfigured' ? more(`src:${s.id}`, 'What Leg may do with it', [el('p', { class: 'hub-meta' }, [`It reads ${s.reads}. ${can}.`])]) : null,
        s.state !== 'unconfigured' && FOLDER[s.id] ? el('div', { class: 'hub-actions' }, [disconnectButton(s)]) : null,
      ]),
      el('p', { class: 'hub-when' }, [s.read_at ? since(s.read_at) : '']),
    ])
  }

  const fact = (k, v, tone) => [el('dt', {}, [k]), el('dd', {}, [tone ? el('span', { class: `mark tone-${tone}`, 'aria-hidden': 'true' }) : null, v])]
  function harness(h) {
    const verdict = (x, pass, fail) => (x.state === 'passing' ? pass : x.state === 'failing' ? fail : 'No result it can show. That is not a pass.')
    const when = (x) => (x.at ? ` Checked ${since(x.at)}${x.stale ? ', which is out of date' : ''}.` : '')
    const tone = (x) => (x.state === 'failing' ? 'danger' : x.state === 'unknown' || x.stale ? 'warn' : 'ok')
    const r = h.resources
    const l = h.learning
    return region(head('Harness', null, 'Read from the files the harness leaves behind. Leg does not run its doctor, because a full run can write in that checkout.'), el('dl', { class: 'hub-facts hub-facts--wide' }, [
      ...fact('Version', h.version || 'unknown'),
      ...fact('Doctor', `${verdict(h.doctor, `All ${h.doctor.checks} checks passed.`, `${h.doctor.failed} of ${h.doctor.checks} checks failed.`)}${when(h.doctor)}`, tone(h.doctor)),
      ...fact('Guards', `${verdict(h.guards, `All ${h.guards.probes} probes were denied as they should be.`, `${h.guards.not_denying} of ${h.guards.probes} probes were not denied.`)}${when(h.guards)}`, tone(h.guards)),
      ...(h.installed ? fact('Clients', `${h.installed.in_step} of ${h.installed.clients} in step.${h.installed.behind.length ? ` Behind: ${h.installed.behind.join(', ')}.` : ''}${h.installed.partial.length ? ` Skipped: ${h.installed.partial.join(', ')}.` : ''}`, h.installed.behind.length ? 'warn' : null) : []),
      ...(r ? fact('Resources', `${and(Object.entries(r).filter(([, n]) => n).map(([k, n]) => `${n} ${k.replace(/([A-Z])/g, ' $1').toLowerCase().replace(n === 1 ? /s$/ : /$^/, '')}`))}.`) : []),
      ...fact('Learning', l ? `${l.candidates} candidates, ${l.principles} active principles${l.ceiling ? ` of ${l.ceiling} allowed` : ''}. Last run ${clockAt(Date.parse(l.at))}${l.stale ? ', which is out of date' : ''}.` : 'No learning run to show.', l && (l.stale || l.over_ceiling) ? 'warn' : null),
      ...(h.red.length ? fact('Open problems', h.red.join(' ')) : []),
    ]))
  }
  function tools(h) {
    const bad = h.tools.filter((t) => t.failing.length)
    return region(head('Tools', h.tools.length, bad.length ? `${plural(bad.length, 'tool has', 'tools have')} a command whose last run failed.` : 'None has a recorded failure.'), more('tools', 'Show them', [el('ul', { class: 'hub-paths' }, h.tools.map((t) => el('li', {}, [el('code', {}, [t.name]), el('span', {}, [`${plural(t.verbs, 'command')}${t.failing.length ? `, last failed: ${t.failing.join(', ')}` : ''}`])])))]))
  }

  function renderHealth(d) {
    const on = d.sources.filter((s) => s.state !== 'unconfigured')
    const bad = on.filter((s) => s.state !== 'ok')
    const by = Object.fromEntries(d.sources.map((s) => [s.id, s]))
    const red = by.agnostic && by.agnostic.health && [by.agnostic.health.doctor, by.agnostic.health.guards].some((x) => x.state === 'failing')
    line.textContent = bad.length ? `${bad.length} of ${on.length} sources need${bad.length === 1 ? 's' : ''} a look.` : red ? 'The harness reports a failure.' : on.length === 1 ? 'Only Leg is connected.' : `All ${on.length} connected sources answer.`
    sub.textContent = on.length === 1 ? 'Connect another system and its work joins the inbox. Leg only reads what you connect.' : 'Leg only reads them. Decisions stay in the system that owns them.'
    return [
      region(head('Sources', null), el('ul', { class: 'hub-list' }, d.sources.map(sourceRow))),
      by.agnostic && by.agnostic.health ? harness(by.agnostic.health) : null,
      by.declick && by.declick.health ? tools(by.declick.health) : null,
    ]
  }

  // ---- reading ------------------------------------------------------------
  const PATH = { inbox: '/api/inbox', projects: '/api/projects', health: '/api/hub' }[PAGE]
  const RENDER = { inbox: renderInbox, projects: renderProjects, health: renderHealth }[PAGE]
  let last = ''
  let busy = false
  async function refresh(force = false) {
    if (busy || (document.hidden && !force)) return
    // somebody is typing a path: a redraw would take it away from them
    if (!force && document.activeElement && document.activeElement.tagName === 'INPUT') return
    busy = true
    try {
      const d = await api(PATH)
      if (PAGE === 'projects') capacity()
      // redrawn when something changed, and once a minute for the clocks
      const sig = `${Math.floor(Date.now() / 60000)}${JSON.stringify(d, (k, v) => (k === 'ts' || k === 'read_at' ? undefined : v))}`
      if (sig === last) return
      last = sig
      const key = document.activeElement && document.activeElement.getAttribute('data-key')
      root.replaceChildren(...RENDER(d).filter(Boolean))
      const again = key && [...root.querySelectorAll('[data-key]')].find((n) => n.getAttribute('data-key') === key)
      if (again) again.focus()
    } catch (err) {
      last = ''
      line.textContent = err.status === 403 ? 'This page belongs to the owner.' : err.status === 401 ? 'Open the board with your own link first.' : 'The board is not answering.'
      sub.textContent = err.status ? err.message : 'Start it with leg up. What is below was read earlier.'
      if (err.status) root.replaceChildren()
    } finally { busy = false }
  }

  document.title = `Leg ${PAGE}`
  const here = document.querySelector(`[data-page="${PAGE}"]`)
  if (here) here.setAttribute('aria-current', 'page')
  refresh(true)
  setInterval(refresh, EVERY_MS)
  document.addEventListener('visibilitychange', () => refresh())
})()
