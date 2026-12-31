import { app, BrowserWindow, type WebContents } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent, keepWindowsOffScreen } from '../fullShellWindow.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AppletRuntimeManager, type AppletRuntimeEvent } from '../../../src/main/applets/AppletRuntimeManager'
import { hostAppletWebviews, inApplet } from '../appletWebviews'

/**
 * Real applet pages in real webviews, for what only real layout and real input show: how host styles lay out an
 * author's buttons, how much width a page has, which wheel turns go on to the conversation around an applet
 * (and are reported for it), when the text a page hands back is passed on, and which pages the watchdog stops.
 */
const directory = process.env.MOUSSE_APPLET_INPUT_DIRECTORY!
app.setPath('userData', join(directory, 'electron-user-data'))
runWithoutGpu({ app, BrowserWindow })
// Chromium 152 animates wheel scrolls on Linux, and an off-screen window draws few frames, so a turn's scroll would
// still be moving (into the next turn) when it is read. Where a turn goes is the claim, not how it animates.
app.commandLine.appendSwitch('disable-smooth-scrolling')
keepWindowsOffScreen()
exitWithParent()
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 80000).unref()
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))
/** A page's answer, or `fallback` when it is gone or does not answer within five seconds. */
const ask = <T>(guest: WebContents, code: string, fallback: T): Promise<T> =>
  guest.isDestroyed() ? Promise.resolve(fallback) : Promise.race([inApplet(guest, code).catch(() => fallback) as Promise<T>, delay(5000).then(() => fallback)])

async function main() {
  await app.whenReady()
  app.dock?.hide()
  const window = new BrowserWindow({ show: false, width: 1000, height: 800, useContentSize: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: true } })
  // The host page scrolls as the conversation around an applet does.
  await window.loadURL('data:text/html,' + encodeURIComponent('<!doctype html><title>host</title><body style="margin:0;height:4000px">'))
  window.show()
  const events: AppletRuntimeEvent[] = []
  const manager = new AppletRuntimeManager(window, (event) => events.push(event))
  const host = hostAppletWebviews(window, () => manager)
  const mount = (name: string, html: string, css = '', js = '', box = { x: 0, y: 0, width: 600, height: 400 }) =>
    host.place(name, manager.mount({ runtimeId: name, threadId: 'thread', revisionId: `rev-${name}`, source: { html, css, js } }), box)
  const evidence: Record<string, unknown> = {}
  try {
    // Buttons: an author's flex row, a bare button, a host control.
    const layout = await mount(
      'layout',
      '<button class="row" id="row"><span id="icon">*</span><span id="name">Name</span></button><button id="bare"><span id="bare-label">Go</span></button><button class="btn" id="btn">B</button>',
      '.row{display:flex;width:300px}#bare{width:200px}'
    )
    await delay(200)
    evidence.layout = await inApplet(layout, `(()=>{const box=id=>document.getElementById(id).getBoundingClientRect(),style=id=>getComputedStyle(document.getElementById(id));
      return {row:{left:box('row').left,width:box('row').width,padding:style('row').paddingLeft,justify:style('row').justifyContent,background:style('row').backgroundColor,radius:style('row').borderRadius,border:style('row').borderTopWidth},icon:{left:box('icon').left},
        bare:{left:box('bare').left,width:box('bare').width,display:style('bare').display,justify:style('bare').justifyContent,padding:style('bare').paddingLeft,background:style('bare').backgroundColor},bareLabel:{left:box('bare-label').left,width:box('bare-label').width},
        btn:{display:style('btn').display,justify:style('btn').justifyContent,background:style('btn').backgroundColor}}})()`)
    manager.unmount('layout')
    await host.remove('layout')

    // Width: the room a short page has beside its scrollbar, by what its own style says of the page's overflow.
    const styles = { plain: '', visible: 'html,body{overflow:visible}', auto: 'body{overflow:auto}', hidden: 'html{overflow:hidden}' }
    const widths: Record<string, unknown> = {}
    for (const [name, css] of Object.entries(styles)) {
      const page = await mount(name, '<p>Short</p>', css)
      widths[name] = await ask(page, 'document.documentElement.clientWidth', null)
      manager.unmount(name)
      await host.remove(name)
    }
    evidence.widths = widths

    // Wheel: the body, an inner scroller with room, one at its end, one that keeps its turns, and ctrl+wheel.
    const wheel = await mount(
      'wheel',
      '<div id="top" style="height:80px">Body</div><div id="box" style="height:100px;overflow:auto"><div style="height:400px">Inner</div></div><div id="contain" style="height:100px;overflow:auto;overscroll-behavior:contain"><div style="height:400px">Kept</div></div>'
    )
    await delay(300)
    const centre = (id: string) => inApplet(wheel, `(()=>{const r=document.getElementById(${JSON.stringify(id)}).getBoundingClientRect();return {x:Math.round(r.left+20),y:Math.round(r.top+r.height/2)}})()`) as Promise<{ x: number; y: number }>
    const positions = async () => JSON.stringify([events.length, await window.webContents.executeJavaScript('scrollY'),
      await inApplet(wheel, "[document.getElementById('box').scrollTop,document.getElementById('contain').scrollTop,document.scrollingElement.scrollTop]")])
    // Waits until the reports and every scroll position have stood still for 1.2 s (at most 6 s): on Electron 44 this
    // hidden window draws few frames, so a turn's report can come a second after its wheel event.
    const settle = async () => {
      let last = await positions(), still = Date.now()
      for (const start = Date.now(); Date.now() - start < 6000 && Date.now() - still < 1200;) {
        await delay(100)
        const now = await positions()
        if (now !== last) { last = now; still = Date.now() }
      }
    }
    const turn = async (id: string, down: boolean, setup = '', modifiers: Array<'control'> = []) => {
      if (setup) await inApplet(wheel, setup)
      const at = await centre(id)
      await window.webContents.executeJavaScript('scrollTo(0,0)')
      // Each turn is a gesture of its own, as a pause between turns of a real wheel makes it.
      await delay(600)
      await settle()
      const seen = events.length
      // Electron's wheel delta follows the legacy wheel sign: negative scrolls down.
      wheel.sendInputEvent({ type: 'mouseWheel', ...at, deltaX: 0, deltaY: down ? -120 : 120, canScroll: true, modifiers })
      await delay(400)
      await settle()
      const reported = events.slice(seen).filter((event) => event.runtimeId === 'wheel' && event.type === 'wheel').map((event) => event.payload as number)
      const hostTop = (await window.webContents.executeJavaScript('scrollY')) as number
      const scrolled = await inApplet(wheel, `({box:document.getElementById('box').scrollTop,contain:document.getElementById('contain').scrollTop,root:document.scrollingElement.scrollTop})`)
      return { reported, hostTop, scrolled, zoom: wheel.getZoomFactor() }
    }
    evidence.wheel = {
      body: await turn('top', true),
      innerWithRoom: await turn('box', true, "document.getElementById('box').scrollTop=0"),
      innerAtEnd: await turn('box', true, "document.getElementById('box').scrollTop=1000"),
      innerAtTopGoingUp: await turn('box', false, "document.getElementById('box').scrollTop=0"),
      containAtEnd: await turn('contain', true, "document.getElementById('contain').scrollTop=1000"),
      control: await turn('top', true, '', ['control'])
    }
    manager.unmount('wheel')
    await host.remove('wheel')

    // Text handed back. One page asks as it loads, on a timer and from a click it makes up; the other when it is pressed.
    const textOf = (id: string) => events.filter((event) => event.runtimeId === id && event.type === 'conversation-input').map((event) => String(event.payload))
    const press = async (page: WebContents, x: number, y: number) => {
      for (const type of ['mouseDown', 'mouseUp'] as const) page.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 })
      await delay(300)
    }
    await mount('unasked', '<button id="add">Add</button>', '', `const ask=text=>window.mousseApplet.requestConversationInput(text);ask('load');setInterval(()=>ask('timer'),100);
      document.getElementById('add').addEventListener('click',()=>ask('made up'));setInterval(()=>document.getElementById('add').click(),150)`)
    await delay(500)
    // Pressing the window around it is no press in it.
    await press(window.webContents, 900, 700)
    await delay(500)
    const asked = await mount('asked', '<button id="now">Now</button><button id="later">Later</button>', 'button{display:block;width:200px;height:60px}', `let count=0;const ask=text=>window.mousseApplet.requestConversationInput(text);
      document.getElementById('now').addEventListener('click',()=>{count++;ask('now '+count);ask('again');setTimeout(()=>ask('again'),100)});document.getElementById('later').addEventListener('click',()=>setTimeout(()=>ask('later'),2000))`, { x: 0, y: 400, width: 600, height: 300 })
    await delay(300)
    const point = async (id: string) => (await inApplet(asked, `(()=>{const r=document.getElementById('${id}').getBoundingClientRect();return [Math.round(r.left+20),Math.round(r.top+20)]})()`)) as [number, number]
    await press(asked, ...(await point('now')))
    await press(asked, ...(await point('now')))
    await press(asked, ...(await point('later')))
    await delay(2300)
    evidence.handed = { unasked: textOf('unasked'), asked: textOf('asked') }
    for (const id of ['unasked', 'asked']) {
      manager.unmount(id)
      await host.remove(id)
    }

    // Out of sight: one page that animates (busy enough to count also where a slow computer draws few frames) and one
    // that does nothing.
    const animated = await mount('animated', '<p>Busy</p>', '', 'window.frames_=0;const draw=()=>{frames_++;const end=performance.now()+25;while(performance.now()<end);requestAnimationFrame(draw)};draw()')
    const still = await mount('still', '<p>Still</p>', '', '', { x: 0, y: 420, width: 400, height: 200 })
    await delay(500)
    const inSight = (page: WebContents) => page.executeJavaScript("document.querySelector('iframe').getBoundingClientRect().top<innerHeight") as Promise<boolean>
    for (const id of ['animated', 'still']) manager.setSight(id, 'away')
    for (const start = Date.now(); Date.now() - start < 12000 && (await inSight(animated));) await delay(100)
    // Its drawing stops with the page's next frame, and an off-screen window may draw only one a second. So that one may
    // still come, and then none for longer than the next would take.
    await delay(1500)
    const drawn = () => inApplet(animated, 'frames_') as Promise<number>
    const asleepAt = await drawn()
    await delay(2000)
    const rest = { animatedInSight: await inSight(animated), stillInSight: await inSight(still), drawnAsleep: (await drawn()) - asleepAt }
    manager.setSight('animated', 'shown')
    await delay(700)
    // Near the screen, or in a window nobody sees: it rests.
    manager.setSight('animated', 'near')
    const nearInSight = await inSight(animated)
    manager.setSight('animated', 'shown')
    const drewAgain = async () => (await drawn()) > asleepAt + rest.drawnAsleep
    for (const start = Date.now(); Date.now() - start < 5000 && !(await drewAgain());) await delay(100)
    evidence.rest = { ...rest, nearInSight, backInSight: await inSight(animated), drawsAgain: await drewAgain() }
    for (const id of ['animated', 'still']) {
      manager.unmount(id)
      await host.remove(id)
    }

    // Six applets, all near the screen; then they leave it one after the other, the first of them pressed before.
    const six = ['a', 'b', 'c', 'd', 'e', 'f']
    const pages = new Map<string, WebContents>()
    for (const [index, id] of six.entries()) pages.set(id, await mount(id, `<p>${id}</p>`, '', '', { x: 0, y: index * 100, width: 300, height: 90 }))
    for (const id of six) manager.setSight(id, 'near')
    const runningNow = () => six.filter((id) => !pages.get(id)!.isDestroyed()).join('')
    const nearby = runningNow()
    await press(pages.get('a')!, 20, 20)
    for (const id of six) {
      manager.setSight(id, 'away')
      await delay(20)
    }
    await delay(300)
    const ended = events.filter((event) => event.type === 'released' && six.includes(event.runtimeId)).map((event) => event.runtimeId).join('')
    evidence.many = { nearby, away: runningNow(), ended }
    for (const id of six) {
      manager.unmount(id)
      await host.remove(id)
    }

    // Drawings shown a few at a time: the applet hides one of them and copies another while they wait.
    const drawing = (id: string) => `<svg id="${id}" width="20" height="20"><clipPath id="clip-${id}"><rect width="20" height="20"/></clipPath><rect width="20" height="20" clip-path="url(#clip-${id})"/></svg>`
    const staged = await mount('staged', Array.from({ length: 4 }, (_, index) => drawing(`d${index}`)).join(''), '',
      "addEventListener('DOMContentLoaded',()=>{window.atStart=[...document.querySelectorAll('svg')].filter(node=>getComputedStyle(node).visibility==='hidden').length;document.getElementById('d3').style.visibility='hidden';const copy=document.getElementById('d2').cloneNode(true);copy.id='copy';document.body.append(copy)})")
    // They appear by frames, and this off-screen window draws about one a second.
    const drawings = () => inApplet(staged, "({atStart,hidden:[...document.querySelectorAll('svg')].filter(node=>getComputedStyle(node).visibility==='hidden').map(node=>node.id),drawings:document.querySelectorAll('svg').length})") as Promise<{ hidden: string[] }>
    for (const start = Date.now(); Date.now() - start < 20000 && (await drawings()).hidden.length > 1;) await delay(100)
    evidence.staged = await drawings()
    manager.unmount('staged')
    await host.remove('staged')

    // Watchdog: a page whose timers never fire (as in a covered window) beside a page stuck in a loop.
    const paused = await mount('paused', '<p>Idle</p>', '', 'window.ticks=0;setInterval(()=>window.ticks++,100)', { x: 0, y: 0, width: 400, height: 200 })
    await delay(300)
    // Throttling taken to its limit: every timer in the page, the page's own and any the host document set, never fires again.
    const ticksAtPause = await ask(paused, '(()=>{const last=setTimeout(()=>{},0);for(let id=1;id<=last;id++){clearTimeout(id);clearInterval(id)}return window.ticks})()', -2)
    await mount('loop', '<p>Loop</p>', '', 'setTimeout(()=>{while(true){}},50)', { x: 0, y: 300, width: 400, height: 200 })
    const loopStarted = Date.now()
    let loopStopped: number | null = null
    for (let waited = 0; waited < 75; waited++) {
      await delay(100)
      if (loopStopped === null && events.some((event) => event.runtimeId === 'loop' && event.type === 'error')) loopStopped = Date.now() - loopStarted
    }
    evidence.watchdog = {
      timersPaused: (await ask(paused, 'window.ticks', -1)) === ticksAtPause,
      pausedErrors: events.filter((event) => event.runtimeId === 'paused' && event.type === 'error').map((event) => String(event.payload)),
      pausedAlive: (await ask(paused, '1+1', 0)) === 2,
      loopStoppedAfterMs: loopStopped,
      loopError: events.find((event) => event.runtimeId === 'loop' && event.type === 'error')?.payload ?? null
    }
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence))
  } finally {
    manager.destroy()
    window.destroy()
  }
}
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1) })
