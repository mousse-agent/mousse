import { app, BrowserWindow, ipcMain, webContents, type IpcMainInvokeEvent, type WebContents } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent } from '../fullShellWindow.mjs'
import { createServer } from 'node:http'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isAppletWebviewSource } from '../../../src/main/applets/AppletRuntimeManager'
import { adoptAppletWebview, attachAppletWebview, registerAppletIpc } from '../../../src/main/applets/registerAppletIpc'
import { inApplet } from '../appletWebviews'

/**
 * The app's applet card in the app's own bot chat and thread, with the real page, manager and IPC behind it, at the end
 * of the chat: where what was pressed in the applet is afterwards, when the applet changed height because of it.
 */
const directory = process.env.MOUSSE_APPLET_PRESS_DIRECTORY!
const place = process.env.MOUSSE_APPLET_PRESS_PLACE!
app.setPath('userData', join(directory, `electron-${place}`))
runWithoutGpu({ app, BrowserWindow })
// What opens here opens with motion.
app.commandLine.removeSwitch('force-prefers-reduced-motion')
app.commandLine.appendSwitch('force-prefers-no-reduced-motion')
exitWithParent()
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 60000).unref()
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))

const source = {
  schemaVersion: 1, title: 'Packing list', description: 'What to pack for a made-up trip', stateVersion: 1,
  html: `<div style="height:240px">Three days by the sea, somewhere made up.</div>
    <button id="list">What to pack</button><div id="packed" style="overflow:hidden;height:0"></div>
    <button id="note">A note</button><div id="noted"></div>
    <button id="late">Look up the weather</button><div id="weather"></div>
    <button id="parts">Two parts</button><div id="first"></div><div id="second"></div>
    <button id="drawn">Drawn open</button><div id="third"></div>
    <div id="blink" style="height:28px">Check again</div><div id="blinked"></div>
    <div id="rows"></div><button id="add">Add a row</button><button id="redrawn">Add another</button>
    <button id="fill">Fill the page</button><div id="filled"></div>`,
  css: 'button{display:block;height:28px}@keyframes appear{from{opacity:0}}',
  // The list opens and closes as a slow animation: nothing changes in the page's own markup on the way, and its height
  // is reported more often than a page may send anything else. The weather comes long after its press. One part fades
  // in, and while it does a second one opens by an animation alone, as the third does by itself. A row eases in
  // above the button that added it, or comes at once with that button drawn anew: first the row is a button too, then
  // the button has other words. The last one is as tall as the frame, which older applets may still be, and its
  // parts appear one after the other meanwhile.
  js: `const by=id=>document.getElementById(id);let open=false;
    by('list').onclick=()=>{open=!open;const to=open?'240px':'0px';by('packed').animate([{height:by('packed').style.height},{height:to}],900);by('packed').style.height=to};
    by('note').onclick=()=>{by('noted').style.height=by('noted').offsetHeight?'0':'30px'};
    by('late').onclick=()=>setTimeout(()=>{by('weather').style.height='180px'},1500);
    const grows=(id,height)=>by(id).animate([{height:'0px'},{height}],{duration:300,fill:'forwards'});
    by('parts').onclick=()=>{by('first').style.height='30px';by('first').animate([{opacity:0},{opacity:1}],1200);setTimeout(()=>grows('second','120px'),400)};
    by('drawn').onclick=()=>{grows('third','90px')};
    by('blink').onclick=()=>{by('blinked').style.height='20px';requestAnimationFrame(()=>requestAnimationFrame(()=>{by('blinked').style.height='0'}))};
    const row=(kind='div')=>{const row=document.createElement(kind);row.style.height='60px';by('rows').append(row);return row};
    by('add').onclick=()=>{row().animate([{height:'0px'},{height:'60px'}],600)};
    const redrawn=()=>{const again=by('rows').querySelector('button');row(again?'div':'button');const button=by('redrawn').cloneNode(true);if(again)button.textContent='Add a third';by('redrawn').replaceWith(button);button.onclick=redrawn};by('redrawn').onclick=redrawn;
    by('fill').onclick=()=>{by('filled').style.height='100vh';for(let part=1;part<=30;part++){const shown=document.createElement('i');shown.style.animation='appear '+part*25+'ms';by('filled').append(shown)}};
    window.byItself=()=>{by('rows').style.paddingTop='160px'}`
}

async function main() {
  await app.whenReady()
  app.dock?.hide()
  const server = createServer((request, response) => {
    const assets: Record<string, string> = { '/entry.js': 'entry.js', '/entry.css': 'entry.css', '/styles.css': 'css/styles.css' }
    const asset = assets[request.url ?? '']
    response.setHeader('Content-Type', asset?.endsWith('.js') ? 'application/javascript' : asset?.endsWith('.css') ? 'text/css' : 'text/html')
    response.end(asset ? readFileSync(join(directory, asset)) : '<!doctype html><html data-theme="dark"><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/entry.css"><style>body{margin:0}</style><div id="root"></div><script src="/entry.js"></script></html>')
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const window = new BrowserWindow({ show: false, width: 1000, height: 760, useContentSize: true, webPreferences: { preload: join(directory, 'preload.cjs'), offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: true } })
  window.webContents.on('will-attach-webview', (event, webPreferences, params) => { if (!isAppletWebviewSource(params.src) || !attachAppletWebview(window.webContents, webPreferences, params)) event.preventDefault() })
  window.webContents.on('did-attach-webview', (_event, guest) => { adoptAppletWebview(window.webContents, guest) })
  const bundle = { schemaVersion: 1, appletId: 'packing', revisionId: 'packing-1', sourceHash: 'hash', title: source.title, description: source.description, threadId: 'trip', messageId: 'm12', turnId: 'turn', createdAt: '2026-11-07T09:00:00.000Z', runtimePolicyVersion: 1, source }
  const gui = { on: () => {}, getWindowBindingForSender: () => ({ profileId: 'profile', epoch: 1 }), runWithSender: (_sender: unknown, run: () => unknown) => run(), request: async (method: string) => (method === 'applets.get' ? bundle : { state: null }) }
  registerAppletIpc((channel, handler) => ipcMain.handle(channel, handler as (event: IpcMainInvokeEvent, input: unknown) => unknown), gui as never, () => [window])
  const page = <T,>(code: string): Promise<T> => window.webContents.executeJavaScript(code)
  try {
    await window.loadURL(`http://127.0.0.1:${(server.address() as { port: number }).port}/`)
    await page(`qa.show('${place}')`)
    const shown = async () => {
      for (let waited = 0; waited < 200; waited++) {
        const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview' && contents.getURL().startsWith('mousse-applet:'))
        if (guest) return guest
        await delay(50)
      }
      throw new Error(`no applet in the ${place}`)
    }
    let applet: WebContents = await shown()
    const top = (id: string) => inApplet(applet, `document.getElementById('${id}').getBoundingClientRect().top`) as Promise<number>
    /** Where `id` is in the window, how tall the applet is drawn, and how far the chat is from its end. */
    const at = async (id: string) => {
      const view = await page<{ top: number; height: number; fromEnd: number }>('qa.view()')
      return { y: Math.round(view.top + (await top(id))), height: Math.round(view.height), fromEnd: view.fromEnd }
    }
    /** Once the applet is drawn `height` tall and the chat has had time to act on it. */
    const drawn = async (height: number) => {
      for (let waited = 0; waited < 200 && Math.round((await page<{ height: number }>('qa.view()')).height) !== height; waited++) await delay(25)
      await page('qa.frames(6)')
    }
    /** Presses `id`, which makes the applet `grows` px taller: where `id` was and where it is once all of that is over. */
    const press = async (id: string, grows: number) => {
      const before = await at(id)
      const y = Math.round(await top(id)) + 10
      for (const type of ['mouseDown', 'mouseUp'] as const) applet.sendInputEvent({ type, x: 30, y, button: 'left', clickCount: 1 })
      await drawn(before.height + grows)
      await inApplet(applet, 'Promise.all(document.getAnimations().map((animation) => animation.finished)).then(() => true)')
      await page('qa.frames(12)')
      return { before, after: await at(id) }
    }
    await drawn(await inApplet(applet, 'Math.ceil(document.documentElement.getBoundingClientRect().height)'))
    // Nobody pressed anything: the applet grows and the chat stays at its end.
    const first = await at('fill')
    await inApplet(applet, 'byItself()')
    await drawn(first.height + 160)
    const byItself = { before: first, after: await at('fill') }
    // What a page may send is counted by the second: the whole opening falls in one.
    await delay(1100)
    const open = await press('list', 240)
    const shut = await press('list', -240)
    const note = await press('note', 30)
    // The chat is drawn again for another reason.
    await page(`qa.show('${place}')`)
    await page('qa.frames(6)')
    const redrawn = await at('note')
    // A little short of its end a bot chat still follows; a thread, as after a fold of its own, once it is closed again.
    if (place !== 'bot') await press('note', -30)
    await page(`qa.next('${place}')`)
    // It glides there.
    for (let waited = 0; waited < 40 && (await at('note')).fromEnd; waited++) await delay(25)
    const next = await at('note')
    await page(`qa.show('${place}')`)
    await page('qa.toEnd()')
    await page('qa.frames(6)')
    const late = await press('late', 180)
    await page('qa.toEnd()')
    await page('qa.frames(6)')
    const parts = await press('parts', 150)
    await page('qa.toEnd()')
    await page('qa.frames(6)')
    const drawnOpen = await press('drawn', 90)
    await page('qa.toEnd()')
    await page('qa.frames(6)')
    const add = await press('add', 60)
    const redrawnAdd = await press('redrawn', 60)
    const renamedAdd = await press('redrawn', 60)
    const fill = await press('fill', (await at('fill')).height)
    // Shown again, the applet starts as tall as it is. A press changes that for a moment only, and then a part opens by the
    // page's styles alone, which no record of the page shows.
    await page('qa.hide()')
    await delay(300)
    await page(`qa.show('${place}')`)
    applet = await shown()
    await drawn(await inApplet(applet, 'Math.ceil(document.documentElement.getBoundingClientRect().height)'))
    await delay(300)
    const { after: same } = await press('blink', 0)
    await delay(200)
    await inApplet(applet, "document.styleSheets[1].insertRule('#blinked{min-height:70px}')")
    await drawn(same.height + 70)
    const styled = { before: same, after: await at('blink') }
    writeFileSync(join(directory, `${place}.json`), JSON.stringify({ byItself, open, shut, note, redrawn, next, late, parts, drawnOpen, styled, add, redrawnAdd, renamedAdd, fill, windowed: await page("Boolean(document.querySelector('[data-windowed=true]'))"), errors: await page('qa.errors') }))
    await page('qa.hide()')
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1) })
