// Screenshots of the mockup pages: node source/shoot.mjs [page ...] [--theme dark|light] [--dpr 1.5] [--motion reduced]
// Writes shots/<page>-<theme>.png (full page, 1440 CSS px wide). A page may be a path under pill-ui, e.g. source/overview. Uses the GPU (no SwiftShader) for the live pet preview.
import { writeFileSync, readdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { launch } from './cdp.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const opt = (k, d) => { const i = args.indexOf(k); if (i < 0) return d; const v = args[i + 1]; args.splice(i, 2); return v }
const themes = (opt('--theme', 'dark,light')).split(',')
const dpr = Number(opt('--dpr', '1.5'))
const motion = opt('--motion', 'full')
const at = opt('--at', '1.2')
const suffix = opt('--suffix', '')
const pages = args.length ? args : readdirSync(root).filter((f) => /^\d\d-.*\.html$/.test(f)).map((f) => f.replace('.html', ''))
const errors = []
const b = await launch({ port: 9541, flags: ['--enable-gpu', '--use-gl=angle', '--use-angle=gl-egl', '--ignore-gpu-blocklist'], onEvent: (m) => {
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '))
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text + ' ' + (m.params.entry.url || ''))
} })
try {
  await b.send('Runtime.enable'); await b.send('Log.enable'); await b.send('Page.enable')
  for (const page of pages) {
    for (const theme of themes) {
      await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: dpr, mobile: false })
      const url = 'file://' + join(root, page + '.html') + `?theme=${theme}&shot=${at}${motion === 'reduced' ? '&motion=reduced' : ''}`
      errors.length = 0
      await b.send('Page.navigate', { url })
      for (let i = 0; i < 100; i++) { await new Promise((r) => setTimeout(r, 100)); try { if (await b.ev("document.documentElement.dataset.ready === '1'")) break } catch {} }
      await new Promise((r) => setTimeout(r, 900))
      await b.ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const h = await b.ev('Math.ceil(document.documentElement.scrollHeight)')
      await b.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: h, deviceScaleFactor: dpr, mobile: false })
      await new Promise((r) => setTimeout(r, 500))
      const shot = await b.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
      const out = join(root, 'shots', `${basename(page)}-${theme}${suffix}.png`)
      writeFileSync(out, Buffer.from(shot.result.data, 'base64'))
      console.log(out.replace(root + '/', ''), `${h}px`, errors.length ? 'ERRORS: ' + errors.join(' | ') : '')
    }
  }
} finally { await b.close() }
