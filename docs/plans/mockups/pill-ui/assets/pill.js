/* Floating pill mockups: shared behaviour. Offline, no fetch: works from file://.
   - Theme and motion: the page's Theme and Motion switches, or ?theme=light&motion=reduced.
   - ?shot=<seconds>: freeze every animation at that moment (used for the screenshots).
   - [data-ic="Mic"] becomes that Hugeicon; [data-bg] fills a fake desktop with ordinary app windows;
     .wave and .wave4 draw the app's speech waves from made-up audio; [data-clock] counts up;
     [data-type] types its text into a field; [data-cursor] draws a pointer. */
(function () {
  const html = document.documentElement
  const params = new URLSearchParams(location.search)
  const SHOT = params.has('shot') ? Number(params.get('shot') || 1.2) : null
  window.PILL_SHOT = SHOT
  if (params.get('theme')) html.dataset.theme = params.get('theme')
  if (!html.dataset.theme) html.dataset.theme = 'dark'
  if (params.get('motion') === 'reduced' || (!params.get('motion') && matchMedia('(prefers-reduced-motion: reduce)').matches)) html.classList.add('reduced')

  /* ---------- page switches ---------- */
  function syncSwitches() {
    document.querySelectorAll('[data-set-theme]').forEach((b) => b.classList.toggle('on', b.dataset.setTheme === html.dataset.theme))
    const reduced = html.classList.contains('reduced')
    document.querySelectorAll('[data-set-motion]').forEach((b) => b.classList.toggle('on', (b.dataset.setMotion === 'reduced') === reduced))
  }
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-set-theme],[data-set-motion]')
    if (!t) return
    if (t.dataset.setTheme) html.dataset.theme = t.dataset.setTheme
    if (t.dataset.setMotion) html.classList.toggle('reduced', t.dataset.setMotion === 'reduced')
    syncSwitches()
    document.dispatchEvent(new CustomEvent('pill-motion'))
  })

  /* ---------- page header: links to every page, Theme and Motion switches ---------- */
  const PAGES = [['00-directions', '00 Directions'], ['01-pill-basics', '01 Basics'], ['02-quick-chat', '02 Quick chat'], ['03-voice', '03 Voice'], ['04-dictation', '04 Dictation'], ['05-meeting-notes', '05 Meeting notes'], ['06-appearance', '06 Appearance']]
  function chrome() {
    const here = location.pathname.split('/').pop().replace('.html', '')
    document.querySelectorAll('[data-nav]').forEach((n) => { n.innerHTML = PAGES.map(([f, l]) => `<a href="${f}.html"${f === here ? ' class="on"' : ''}>${l}</a>`).join('') })
    document.querySelectorAll('[data-toggles]').forEach((n) => { n.innerHTML = '<div class="seg" role="group" aria-label="Theme"><button data-set-theme="dark">Dark</button><button data-set-theme="light">Light</button></div><div class="seg" role="group" aria-label="Motion"><button data-set-motion="full">Full motion</button><button data-set-motion="reduced">Reduced</button></div>' })
  }

  /* ---------- icons ---------- */
  function icons(root) {
    root.querySelectorAll('[data-ic]').forEach((el) => {
      const tpl = document.createElement('template')
      tpl.innerHTML = window.icon(el.dataset.ic, Number(el.dataset.size || 14), Number(el.dataset.sw || 1.8))
      const svg = tpl.content.firstElementChild
      if (el.className) svg.classList.add(...el.className.split(/\s+/).filter(Boolean))
      if (el.getAttribute('style')) svg.setAttribute('style', el.getAttribute('style'))
      el.replaceWith(svg)
    })
  }

  function logos(root) {
    root.querySelectorAll('[data-logo]').forEach((el) => { if (window.MOUSSE_LOGO) el.innerHTML = window.MOUSSE_LOGO[el.dataset.logo || 'outline'] })
  }

  /* ---------- pointers ---------- */
  const CURSORS = {
    arrow: '<svg viewBox="0 0 16 22" width="16" height="22"><path d="M1 1v16.5l4.2-4 2.9 6.8 2.6-1.1-2.9-6.7H14L1 1z" fill="#fff" stroke="#111" stroke-width="1.2" stroke-linejoin="round"/></svg>',
    hand: '<svg viewBox="0 0 20 22" width="20" height="22"><path d="M7 2.2c0-.9.7-1.6 1.6-1.6s1.6.7 1.6 1.6v6.3l.5-.1V7c0-.9.7-1.5 1.5-1.5s1.5.6 1.5 1.5v1.7l.4-.1c.1-.8.7-1.3 1.5-1.3.9 0 1.5.7 1.5 1.5v1.5l.3-.1c.8 0 1.5.7 1.5 1.5v4.4c0 3.3-2.6 5.6-5.8 5.6H11c-2 0-3.4-.8-4.6-2.4L2.2 13.5c-.6-.8-.4-1.8.4-2.3.7-.5 1.7-.4 2.3.3L7 13.7V2.2z" fill="#fff" stroke="#111" stroke-width="1.1" stroke-linejoin="round"/></svg>',
    grab: '<svg viewBox="0 0 20 20" width="20" height="20"><path d="M5 7.5c0-.9.7-1.4 1.5-1.4.7 0 1.3.5 1.3 1.2V6.2c0-.8.6-1.3 1.4-1.3s1.4.5 1.4 1.3v.6c.1-.7.7-1.2 1.4-1.2.8 0 1.4.6 1.4 1.3v.8c.1-.6.7-1 1.3-1 .8 0 1.4.6 1.4 1.4v4.7c0 3-2.3 5.4-5.4 5.4H10c-1.8 0-3.1-.7-4.2-2.1L3 12.7c-.5-.7-.4-1.6.3-2.1.6-.4 1.5-.3 2 .3l-.3-3.4z" fill="#fff" stroke="#111" stroke-width="1.1" stroke-linejoin="round"/></svg>',
    text: '<svg viewBox="0 0 10 20" width="10" height="20"><path d="M2 1.5h2.2c.4 0 .8.4.8.8v15.4c0 .4-.4.8-.8.8H2M8 1.5H5.8c-.4 0-.8.4-.8.8M8 18.5H5.8c-.4 0-.8-.4-.8-.8" fill="none" stroke="#111" stroke-width="2.6"/><path d="M2 1.5h2.2c.4 0 .8.4.8.8v15.4c0 .4-.4.8-.8.8H2M8 1.5H5.8c-.4 0-.8.4-.8.8M8 18.5H5.8c-.4 0-.8-.4-.8-.8" fill="none" stroke="#fff" stroke-width="1"/></svg>'
  }
  function cursors(root) {
    root.querySelectorAll('[data-cursor]').forEach((el) => {
      el.classList.add('cursor')
      if (el.dataset.cursor === 'grab') el.classList.add('grab')
      el.innerHTML = CURSORS[el.dataset.cursor] || CURSORS.arrow
    })
  }

  /* ---------- fake desktops: ordinary app windows behind the pill ---------- */
  const P = (t) => `<p style="margin:0 0 8px">${t}</p>`
  const BG = {
    doc: (o) => `<div class="win${o.dark ? ' dark' : ''}" style="left:${o.x ?? -6}%;top:${o.y ?? 18}px;width:${o.w ?? 42}%;height:${o.h ?? 400}px"><div class="bar"><i></i><i></i><i></i><span>Launch plan — Notes</span></div><div class="body">
      <div style="font-weight:600;font-size:15px;margin-bottom:6px">Launch plan</div>${P('The beta opens to the waiting list on the 12th. Support needs the help pages a week before, and the release notes go out with the build.')}${P('Open items: pricing page copy, the onboarding email, and who answers the forum during the first weekend.')}</div></div>`,
    browser: (o) => `<div class="win" style="left:${o.x ?? 60}%;top:${o.y ?? 26}px;width:${o.w ?? 52}%;height:${o.h ?? 400}px"><div class="bar"><i></i><i></i><i></i><span style="flex:1;margin:0 30px;height:16px;border-radius:5px;background:rgba(0,0,0,.06);font-size:10.5px;display:flex;align-items:center;padding-left:8px;color:rgba(0,0,0,.45)">docs.example.org/guides/caching</span></div><div class="body">
      <div style="font-weight:650;font-size:16px;margin-bottom:6px">Caching responses at the edge</div>${P('A cache in front of your service answers repeat requests without reaching it. Start with the routes that change least, set a short lifetime, and watch the hit rate before you widen it.')}</div></div>`,
    code: (o) => `<div class="win dark" style="left:${o.x ?? 8}%;top:${o.y ?? 20}px;width:${o.w ?? 60}%;height:${o.h ?? 400}px;background:#1d1f24"><div class="bar"><i></i><i></i><i></i><span>server.ts — api</span></div><div class="body" style="font:11.5px/1.65 'Geist Mono',monospace;color:#c8ccd4">
      <div><span style="color:#c79bff">export async function</span> <span style="color:#8fc6ff">handle</span>(req: Request) {</div><div>&nbsp;&nbsp;<span style="color:#c79bff">const</span> key = cacheKey(req.url)</div><div>&nbsp;&nbsp;<span style="color:#c79bff">const</span> hit = <span style="color:#c79bff">await</span> cache.get(key)</div><div>&nbsp;&nbsp;<span style="color:#c79bff">if</span> (hit) <span style="color:#c79bff">return</span> hit</div><div>&nbsp;&nbsp;<span style="color:#7e8590">// fall through to the origin</span></div></div></div>`,
    mail: (o) => `<div class="win" style="left:${o.x ?? 6}%;top:${o.y ?? 14}px;width:${o.w ?? 70}%;height:${o.h ?? 400}px"><div class="bar"><i></i><i></i><i></i><span>New message</span></div><div class="body" style="padding-top:8px">
      <div class="lbl">To</div><div class="field" style="min-height:24px;padding:3px 8px">Priya Raman</div>
      <div class="lbl" style="margin-top:6px">Message</div><div class="field focus" style="min-height:64px"><span data-mailtext>${o.text ?? ''}</span><span class="caret"></span></div></div></div>`,
    call: (o) => `<div class="win dark" style="left:${o.x ?? 6}%;top:${o.y ?? 14}px;width:${o.w ?? 58}%;height:${o.h ?? 400}px;background:#17181c"><div class="bar"><i></i><i></i><i></i><span>Weekly sync — Call</span></div><div class="body" style="display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:8px">
      ${['#3b4a5e', '#4d3f55', '#3f5249', '#55493a'].map((c, i) => `<div style="height:62px;border-radius:7px;background:${c};position:relative"><span style="position:absolute;left:6px;bottom:4px;font-size:10px;color:rgba(255,255,255,.75)">${['Priya', 'Tomás', 'Ana', 'You'][i]}</span><span style="position:absolute;left:50%;top:50%;width:24px;height:24px;margin:-14px 0 0 -12px;border-radius:50%;background:rgba(255,255,255,.18)"></span></div>`).join('')}</div></div>`,
    chat: (o) => `<div class="win" style="left:${o.x ?? 34}%;top:${o.y ?? 22}px;width:${o.w ?? 60}%;height:${o.h ?? 400}px"><div class="bar"><i></i><i></i><i></i><span>Messages</span></div><div class="body" style="display:flex;flex-direction:column;gap:6px;font-size:11.5px">
      <div style="align-self:flex-start;background:#ececea;padding:5px 9px;border-radius:10px">Can you send the deck before 3?</div><div style="align-self:flex-end;background:#dfe8fb;padding:5px 9px;border-radius:10px">On it, adding the numbers now</div></div></div>`
  }
  function desks(root) {
    root.querySelectorAll('[data-bg]').forEach((desk) => {
      const parts = desk.dataset.bg.split(/\s+/).filter(Boolean)
      let out = ''
      for (const part of parts) {
        const [name, ...kv] = part.split(':')
        const o = {}
        for (const pair of kv) { const [k, v] = pair.split('='); o[k] = v === undefined ? true : (isNaN(Number(v)) ? v : Number(v)) }
        if (BG[name]) out += BG[name](o)
      }
      desk.insertAdjacentHTML('afterbegin', out)
    })
  }

  /* ---------- made-up audio ---------- */
  function hash(n) { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x) }
  function smooth(a, b, f) { const u = f * f * (3 - 2 * f); return a + (b - a) * u }
  const SOURCES = {
    // A person talking: syllables about 4 a second, words with short gaps, now and then a pause.
    voice(t, seed) {
      const wt = t * 2.3 + seed
      const wi = Math.floor(wt)
      const on = (i) => (hash(i + seed * 7) > 0.24 ? 0.55 + 0.45 * hash(i * 3.1 + seed) : 0.04)
      const env = smooth(on(wi), on(wi + 1), Math.min(1, (wt - wi) * 4))
      const syl = Math.pow(Math.max(0, Math.sin(t * Math.PI * 2 * 4.2 + seed * 3)), 0.7)
      const jitter = 0.7 + 0.3 * hash(Math.floor(t * 20) + seed * 13)
      return Math.min(1, 0.03 + 0.9 * env * (0.25 + 0.75 * syl) * jitter)
    },
    // The agent's voice: steadier and a little softer than a person close to the microphone.
    speak(t, seed) { return Math.min(1, SOURCES.voice(t * 0.92, seed + 5) * 0.85 + 0.05) },
    // Room noise only.
    quiet(t, seed) { return 0.02 + 0.05 * hash(Math.floor(t * 20) + seed) },
    // A meeting: two people and the room, with longer turns.
    meeting(t, seed) { const turn = Math.floor(t / 2.6); return hash(turn + seed) > 0.18 ? SOURCES.voice(t, seed + turn) * (0.6 + 0.4 * hash(turn)) : SOURCES.quiet(t, seed) },
    none() { return 0 }
  }
  const SAMPLE = 0.05, PITCH = 5, REST = 0.12, STILL_STEP = 0.25
  function stillShape(i, n) { return Math.sin((Math.PI * (i + 0.5)) / n) * (0.75 + 0.25 * Math.sin(i * 1.7) * Math.cos(i * 0.6)) }
  const waves = []
  function setupWaves(root) {
    root.querySelectorAll('.wave').forEach((el) => {
      if (el._wave) return
      const width = Number(el.dataset.w || el.style.width.replace('px', '') || 120)
      el.style.width = width + 'px'
      if (el.dataset.h) el.style.height = el.dataset.h + 'px'
      const n = Math.ceil(width / PITCH) + 1
      const strip = document.createElement('span')
      strip.className = 'strip'
      const bars = []
      for (let i = 0; i < n; i++) { const b = document.createElement('i'); strip.appendChild(b); bars.push(b) }
      el.appendChild(strip)
      el._wave = { el, strip, bars, n, src: SOURCES[el.dataset.src || 'voice'] || SOURCES.voice, seed: Number(el.dataset.seed || waves.length * 1.37), hold: el.dataset.hold !== undefined ? Number(el.dataset.hold || 2.1) : null, scale: Number(el.dataset.scale || 1) }
      waves.push(el._wave)
    })
  }
  function reducedFor(el) { return html.classList.contains('reduced') || !!el.closest('.reduced') }
  function drawWave(w, t) {
    if (w.hold !== null) t = w.hold
    const still = reducedFor(w.el) || w.el.classList.contains('still')
    const level = (k) => w.src(k * SAMPLE, w.seed) * w.scale
    if (still) {
      // Motion off: the bars keep one shape and follow the loudest moment of the last quarter second.
      const k0 = Math.floor(t / STILL_STEP) * (STILL_STEP / SAMPLE)
      let peak = 0
      for (let j = 0; j < STILL_STEP / SAMPLE; j++) peak = Math.max(peak, level(k0 - j))
      for (let i = 0; i < w.n; i++) w.bars[i].style.transform = `scaleY(${(REST + (1 - REST) * peak * stillShape(i, w.n)).toFixed(3)})`
      w.strip.style.transform = ''
      return
    }
    const k = Math.floor(t / SAMPLE)
    for (let i = 0; i < w.n; i++) w.bars[i].style.transform = `scaleY(${(REST + (1 - REST) * level(k - (w.n - 1 - i))).toFixed(3)})`
    const phase = SHOT !== null || w.hold !== null ? 1 : (t / SAMPLE) % 1
    w.strip.style.transform = `translateX(${((1 - phase) * PITCH).toFixed(2)}px)`
  }
  // The read-aloud wave: four bars, one per band.
  const wave4s = []
  function setupWave4(root) {
    root.querySelectorAll('.wave4').forEach((el) => {
      if (el._w4) return
      el.innerHTML = '<i></i><i></i><i></i><i></i>'
      el._w4 = { el, bars: [...el.children], src: SOURCES[el.dataset.src || 'speak'], seed: Number(el.dataset.seed || 3), hold: el.dataset.hold !== undefined ? Number(el.dataset.hold || 2.1) : null }
      wave4s.push(el._w4)
    })
  }
  function drawWave4(w, t) {
    if (w.hold !== null) t = w.hold
    const still = reducedFor(w.el)
    if (still) t = Math.floor(t / STILL_STEP) * STILL_STEP
    w.bars.forEach((b, i) => { b.style.transform = `scaleY(${(0.2 + 0.8 * Math.min(1, w.src(t + i * 0.07, w.seed + i * 0.9) * (1.15 - Math.abs(i - 1.5) * 0.12))).toFixed(3)})` })
  }

  /* ---------- clocks and typing ---------- */
  function fmt(s) { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0') }
  const clocks = [], typers = []
  function setupText(root) {
    root.querySelectorAll('[data-clock]').forEach((el) => { if (!el._c) { el._c = 1; clocks.push(el) } })
    root.querySelectorAll('[data-type]').forEach((el) => { if (!el._t) { el._t = { el, text: el.dataset.type, words: el.dataset.unit === 'word' } ; typers.push(el._t) } })
  }
  function drawText(t) {
    for (const el of clocks) el.textContent = fmt(Number(el.dataset.clock) + (el.dataset.run === 'no' ? 0 : (SHOT !== null ? 0 : t)))
    for (const ty of typers) {
      const full = ty.text
      if (SHOT !== null || reducedFor(ty.el)) { ty.el.textContent = full; continue }
      const units = ty.words ? full.split(/(?<= )/) : [...full]
      const rate = ty.words ? 3.2 : 26
      const cycle = units.length / rate + 2.4
      const shown = Math.min(units.length, Math.floor((t % cycle) * rate))
      ty.el.textContent = units.slice(0, shown).join('')
    }
  }

  /* ---------- the loop ---------- */
  const start = performance.now()
  function now() { return SHOT !== null ? SHOT : (performance.now() - start) / 1000 }
  function frame() {
    const t = now()
    for (const w of waves) drawWave(w, t)
    for (const w of wave4s) drawWave4(w, t)
    drawText(t)
    if (SHOT === null) requestAnimationFrame(frame)
  }

  function freeze() {
    if (SHOT === null) return
    for (const a of document.getAnimations()) {
      const el = a.effect && a.effect.target
      const off = el && el.dataset && el.dataset.t ? Number(el.dataset.t) : 0
      a.pause()
      a.currentTime = (SHOT + off) * 1000
    }
  }
  // Pets with data-t start at a different moment of their loop, so two of the same state differ.
  function offsets(root) {
    root.querySelectorAll('.pet[data-t]').forEach((el) => { el.style.animationDelay = -Number(el.dataset.t) + 's' })
  }

  window.Pill = {
    enhance(root = document) { desks(root); icons(root); logos(root); cursors(root); setupWaves(root); setupWave4(root); setupText(root); if (SHOT === null) offsets(root) },
    fmt, SOURCES, now
  }
  function boot() {
    chrome()
    window.Pill.enhance(document)
    syncSwitches()
    frame()
    document.fonts.ready.then(() => {
      freeze()
      requestAnimationFrame(() => { freeze(); frame(); html.dataset.ready = '1' })
    })
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot)
  else boot()
  document.addEventListener('pill-motion', () => { frame() })
})()
