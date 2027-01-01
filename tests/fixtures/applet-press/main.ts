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
    <div id="rows"></div><button id="add">Add a row</button>`,
  css: 'button{display:block;height:28px}',
  // The list opens and closes as a slow animation: nothing changes in the page's own markup on the way, and its height
  // is reported more often than a page may send anything else. The weather comes long after its press; a row pushes the
  // button that added it down.
  js: `const by=id=>document.getElementById(id);let open=false;
    by('list').onclick=()=>{open=!open;const to=open?'240px':'0px';by('packed').animate([{height:by('packed').style.height},{height:to}],900);by('packed').style.height=to};
    by('note').onclick=()=>{by('noted').style.height=by('noted').offsetHeight?'0':'30px'};
    by('late').onclick=()=>setTimeout(()=>{by('weather').style.height='180px'},1500);
    by('add').onclick=()=>{const row=document.createElement('div');row.style.height='60px';by('rows').append(row)};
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
    let guest: WebContents | undefined
    for (let waited = 0; waited < 200 && !guest; waited++) {
      guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview' && contents.getURL().startsWith('mousse-applet:'))
      await delay(50)
    }
    if (!guest) throw new Error(`no applet in the ${place}`)
    const applet = guest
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
    /** Presses `id`, which makes the applet `grows` px taller: where `id` was and where it is once that is drawn. */
    const press = async (id: string, grows: number) => {
      const before = await at(id)
      const y = Math.round(await top(id)) + 10
      for (const type of ['mouseDown', 'mouseUp'] as const) applet.sendInputEvent({ type, x: 30, y, button: 'left', clickCount: 1 })
      await drawn(before.height + grows)
      return { before, after: await at(id) }
    }
    await drawn(await inApplet(applet, 'Math.ceil(document.documentElement.getBoundingClientRect().height)'))
    // Nobody pressed anything: the applet grows and the chat stays at its end.
    const first = await at('add')
    await inApplet(applet, 'byItself()')
    await drawn(first.height + 160)
    const byItself = { before: first, after: await at('add') }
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
    await page('qa.frames(6)')
    const next = await at('note')
    await page(`qa.show('${place}')`)
    await page('qa.toEnd()')
    await page('qa.frames(6)')
    const late = await press('late', 180)
    await page('qa.toEnd()')
    await page('qa.frames(6)')
    const add = await press('add', 60)
    writeFileSync(join(directory, `${place}.json`), JSON.stringify({ byItself, open, shut, note, redrawn, next, late, add, windowed: await page("Boolean(document.querySelector('[data-windowed=true]'))"), errors: await page('qa.errors') }))
    await page('qa.hide()')
  } finally {
    window.destroy()
    server.close()
  }
}
main().then(() => app.exit(0), (error) => { console.error(error); app.exit(1) })
