// The links between Leg's pages, on all of them: how many things need you,
// beside Inbox, and a standing line when this board is running on demo data.
//
// Inbox, Projects and Health describe the whole machine, so the server gives
// them to its owner only. A guest's refusal takes the links away here.
(function () {
  'use strict'

  const EVERY_MS = 30000
  function getToken() { try { return localStorage.getItem('legToken') || localStorage.getItem('batonToken') || '' } catch { return '' } }
  async function get(path) {
    const token = getToken()
    const r = await fetch(path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
    return { status: r.status, body: await r.json().catch(() => ({})) }
  }

  const nav = document.getElementById('nav')
  if (!nav) return
  const count = document.getElementById('nav-count')

  function setCount(n) {
    if (!count) return
    count.textContent = n ? String(n) : ''
    count.hidden = !n
    const link = count.closest('a')
    if (link) link.setAttribute('aria-label', n ? `Inbox, ${n} need${n === 1 ? 's' : ''} you` : 'Inbox')
  }

  function demoBanner() {
    if (document.getElementById('demo-banner')) return
    const p = document.createElement('p')
    p.id = 'demo-banner'
    p.className = 'demo-banner'
    p.textContent = 'Demo data. Every agent, approval and result on this page is made up.'
    document.body.insertBefore(p, document.body.firstChild)
  }

  async function read() {
    if (document.hidden) return
    try {
      const r = await get('/api/inbox')
      if (r.status === 403) { for (const a of nav.querySelectorAll('[data-owner]')) a.hidden = true; return }
      if (r.status === 200) setCount(r.body.needs.length)
    } catch { /* the page's own connection line says the board is gone */ }
  }

  get('/api/health').then((r) => { if (r.body && r.body.demo) demoBanner() }).catch(() => {})
  // the inbox page has just read the same list and hands its count over
  window.legNav = { setCount }
  if (!/^\/inbox\/?$/.test(location.pathname)) {
    read()
    setInterval(read, EVERY_MS)
    document.addEventListener('visibilitychange', read)
  }
})()
