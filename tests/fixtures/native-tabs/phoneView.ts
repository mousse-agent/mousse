import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { app, BrowserWindow, screen, type NativeImage } from 'electron'
import { NativeTabs, type NativeTabMount } from '../../../src/main/browser/NativeTabs'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

/** The middle of what is drawn red (or blue), in 0..1 of the picture. */
const redAt = (shot: NativeImage, [on, off] = [2, 0]): { x: number; y: number } | undefined => {
  const { width, height } = shot.getSize()
  const pixels = shot.toBitmap()
  const scale = Math.round(Math.sqrt(pixels.length / 4 / (width * height)))
  const [w, h] = [width * scale, height * scale]
  let [left, top, right, bottom] = [w, h, -1, -1]
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const at = (y * w + x) * 4
    if (pixels[at + on] < 200 || pixels[at + off] > 80 || pixels[at + 1] > 80) continue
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
  const { x, y } = screen.getAllDisplays().at(-1)!.bounds
  const window = new BrowserWindow({ show: false, x, y, width: 700, height: 500 })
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
  // Each step changes the size, and the first picture after it has to be right: whoever is elsewhere taps on that one.
  for (const [where, mount] of Object.entries(mounts)) for (const zoom of [1, 1.5]) for (const [size, wanted] of Object.entries(sizes)) {
    // A page that has been still for a moment has nothing on its way, and its old drawing is the quickest answer.
    await delay(200)
    tabs.mount(id, mount)
    page.setZoomFactor(zoom)
    tabs.setPageSize(id, wanted)
    const view = tabs.viewport(id)!
    const shot = await tabs.capture(id)
    const { width, height } = shot.getSize()
    const mark = redAt(shot)
    let hit: { on: string; x: number; y: number } | undefined
    if (mark) {
      await page.executeJavaScript('window.hit = undefined')
      await tabs.input(id, tabs.documentVersion(id), { kind: 'click', ...mark })
      // Waited for here: a page that is not shown holds its own timers back for a second.
      for (const until = Date.now() + 1000; !hit && Date.now() < until; await delay(10)) hit = await page.executeJavaScript('window.hit')
    }
    const found = [
      Math.abs(width / height / (view.width / view.height) - 1) > 0.03 && `a picture of ${width}x${height} for a page of ${view.width}x${view.height}`,
      !mark && 'the mark is not in the picture',
      mark && Math.hypot(mark.x - 0.85, mark.y - 0.9) > 0.02 && `the mark at ${mark.x.toFixed(2)}, ${mark.y.toFixed(2)}`,
      mark && hit?.on !== 'mark' && `the tap on it at ${hit ? `${hit.x.toFixed(2)}, ${hit.y.toFixed(2)}` : 'nothing'}`
    ].filter(Boolean).join(', ')
    if (found) wrong.push(`${where}, ${size}, zoom ${zoom}: ${found}`)
  }
  // The list of a select opens in a window of its own, which Chromium then draws into the picture.
  if (process.platform === 'linux') {
    tabs.mount(id, mounts['in the panel'])
    page.setZoomFactor(1)
    await page.executeJavaScript(`document.body.innerHTML = '<style>option { background: #00f; color: #00f }</style>'
      + '<select style="position:fixed;left:40vw;top:20vh;width:40vw;height:10vh"><option>a<option>b<option>c</select>'`)
    window.showInactive()
    page.focus()
    await tabs.capture(id)
    await tabs.input(id, tabs.documentVersion(id), { kind: 'click', x: 0.5, y: 0.25 })
    let list: { x: number; y: number } | undefined
    for (const until = Date.now() + 2000; !list && Date.now() < until; await delay(50)) list = redAt(await tabs.capture(id), [0, 2])
    if (!list) wrong.push('the open list is not in the picture')
    else if (Math.abs(list.x - 0.6) > 0.02 || list.y < 0.3) wrong.push(`the open list at ${list.x.toFixed(2)}, ${list.y.toFixed(2)}, not under its box`)
  }
  assert.deepEqual(wrong, [])
  tabs.dispose()
  window.destroy()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
