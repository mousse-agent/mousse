import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, type NativeImage } from 'electron'
import { NativeTabs, type NativeTabMount } from '../../../src/main/browser/NativeTabs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

/** The middle of what is drawn red, in 0..1 of the picture. */
const redAt = (shot: NativeImage): { x: number; y: number } | undefined => {
  const { width, height } = shot.getSize()
  const pixels = shot.toBitmap()
  const scale = Math.round(Math.sqrt(pixels.length / 4 / (width * height)))
  const [w, h] = [width * scale, height * scale]
  let [left, top, right, bottom] = [w, h, -1, -1]
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const at = (y * w + x) * 4
    if (pixels[at + 2] < 200 || pixels[at] > 80 || pixels[at + 1] > 80) continue
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y)
  }
  return right < 0 ? undefined : { x: (left + right + 1) / 2 / w, y: (top + bottom + 1) / 2 / h }
}

app.whenReady().then(async () => {
  const tabs = new NativeTabs()
  const id = tabs.open({ profileId: 'one', threadId: 'thread', session: { kind: 'thread' } })
  const page = tabs.contents(id)
  await page.loadURL('data:text/html,' + encodeURIComponent(`<body style="margin:0;background:white">
    <div id="mark" style="position:fixed;left:80vw;top:85vh;width:10vw;height:10vh;background:rgb(255,0,0)"></div>
    <script>onmousedown = (e) => { window.hit = { on: e.target.id, x: e.clientX / innerWidth, y: e.clientY / innerHeight } }</script>`))
  const window = new BrowserWindow({ show: false, width: 700, height: 500 })
  const mounts: Record<string, NativeTabMount> = {
    'not shown': { kind: 'hidden' },
    'in the panel': { kind: 'panel', window, bounds: { x: 20, y: 30, width: 432, height: 468 } },
    'in a low panel': { kind: 'panel', window, bounds: { x: 20, y: 30, width: 600, height: 150 } }
  }
  const sizes = {
    'its own size': null,
    'phone size': { width: 412, height: 915, scale: 2 },
    'desktop size': { width: 1280, height: 800, scale: 1 },
    'a small phone': { width: 320, height: 240, scale: 2 }
  }
  const wrong: string[] = []
  for (const [where, mount] of Object.entries(mounts)) for (const [size, wanted] of Object.entries(sizes)) for (const zoom of [1, 1.5]) {
    tabs.mount(id, mount)
    tabs.setPageSize(id, wanted)
    page.setZoomFactor(zoom)
    const view = tabs.viewport(id)!
    // The page is told of its size, and drawn at it, a moment after the call.
    let found = ''
    for (const until = Date.now() + 3000; Date.now() < until; await delay(50)) {
      const shot = await tabs.capture(id)
      const { width, height } = shot.getSize()
      const mark = redAt(shot)
      if (!mark) { found = 'the mark is not in the picture'; continue }
      await page.executeJavaScript('window.hit = undefined')
      await tabs.input(id, tabs.documentVersion(id), { kind: 'click', ...mark })
      const hit = await page.executeJavaScript('new Promise((done) => setTimeout(() => done(window.hit), 30))')
      found = [
        Math.abs(width / height / (view.width / view.height) - 1) > 0.03 && `a picture of ${width}x${height} for a page of ${view.width}x${view.height}`,
        Math.hypot(mark.x - 0.85, mark.y - 0.9) > 0.02 && `the mark at ${mark.x.toFixed(2)}, ${mark.y.toFixed(2)}`,
        hit?.on !== 'mark' && `the tap on it at ${hit ? `${hit.x.toFixed(2)}, ${hit.y.toFixed(2)}` : 'nothing'}`
      ].filter(Boolean).join(', ')
      if (!found) break
    }
    if (found) wrong.push(`${where}, ${size}, zoom ${zoom}: ${found}`)
  }
  assert.deepEqual(wrong, [])
  tabs.dispose()
  window.destroy()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
