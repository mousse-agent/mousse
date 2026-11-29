// Screenshots of page 10, one per section: node source/shoot-sections.mjs [--theme dark,light] [--dpr 1.5] [--only 03-asking]
// Each [data-shot] section becomes shots/10-<nn>-<name>-<theme>.png (1440 CSS px wide, so 2160 px at 1.5).
// The overview section becomes shots/10-overview.png (it holds both themes itself). Uses the GPU, not SwiftShader.
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './cdp.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (k, d) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v }
const themes = opt('--theme', 'dark,light').split(',')
const dpr = Number(opt('--dpr', '1.5'))
const only = opt('--only', '')
const errors = []
const b = await launch({ port: 9542, flags: ['--enable-gpu', '--use-gl=angle', '--use-angle=gl-egl', '--ignore-gpu-blocklist'], onEvent: (m) => {
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '))
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url || ''))
} })
try {
  await b.send('Runtime.enable'); await b.send('Log.enable'); await b.send('Page.enable')
  for (const theme of themes) {
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: dpr, mobile: false })
    errors.length = 0
    await b.send('Page.navigate', { url: 'file://' + join(root, '10-pill.html') + `?theme=${theme}&shot=1.2` })
    for (let i = 0; i < 120; i++) { await new Promise((r) => setTimeout(r, 100)); try { if (await b.ev("document.documentElement.dataset.ready === '1'")) break } catch {} }
    await new Promise((r) => setTimeout(r, 900))
    const h = await b.ev('Math.ceil(document.documentElement.scrollHeight)')
    await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: h, deviceScaleFactor: dpr, mobile: false })
    await new Promise((r) => setTimeout(r, 600))
    await b.ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
    const secs = await b.ev(`[...document.querySelectorAll('[data-shot]')].map((s) => { const r = s.getBoundingClientRect(); return { name: s.dataset.shot, y: r.top + scrollY, h: r.height } })`)
    if (errors.length) console.log(theme, 'ERRORS:', errors.join(' | '))
    for (const s of secs) {
      if (only && s.name !== only) continue
      if (s.name === 'overview' && theme !== themes[0]) continue
      const y = Math.max(0, s.y + 6), hh = Math.ceil(s.h + 10)
      const shot = await b.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y, width: 1440, height: hh, scale: 1 }, captureBeyondViewport: true })
      const file = s.name === 'overview' ? '10-overview.png' : `10-${s.name}-${theme}.png`
      writeFileSync(join(root, 'shots', file), Buffer.from(shot.result.data, 'base64'))
      console.log('shots/' + file, `${Math.round(1440 * dpr)}x${Math.round(hh * dpr)}`)
    }
  }
} finally { await b.close() }
