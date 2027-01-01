import { app, BrowserWindow, type WebContents } from 'electron'
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { configureWindowlessElectron } from '../../../cli/electronContext'
import { validateAppletAppearance } from '../../../shared/appletAppearance'
import { pageTextScript } from '../../pageText'
import {
  APPLET_LOOK_TEXT_CHARS,
  APPLET_PREVIEW_COLLECTOR,
  APPLET_PREVIEW_DIR_ARGUMENT,
  APPLET_PREVIEW_FRAMES,
  APPLET_PREVIEW_REQUEST_FILE,
  APPLET_PREVIEW_RESULT_FILE,
  APPLET_PREVIEW_SCREENSHOT_MAX_HEIGHT,
  APPLET_PREVIEW_START_HEIGHT,
  type AppletPreviewFrameName,
  type AppletPreviewFrameResult,
  type AppletPreviewHostResult,
  type AppletPreviewRequest,
  type AppletPreviewScan
} from '../../../shared/appletPreview'
import { appletWebPictures } from '../../../shared/appletPictures'
import { APPLET_EVENT_PREFIX } from '../document'
import { AppletRuntimeManager, isAppletWebviewSource, type AppletRuntimeEvent } from '../AppletRuntimeManager'

/** Bytes of request the host reads; the daemon checks the source against the applet limit first. */
const REQUEST_LIMIT = 4 * 1024 * 1024
/** A page that never says it is ready by then is reported as not ready; later than the watchdog, so a looping page is reported as stopped. */
const READY_MS = 6500
/** A page is settled once it reports no new height for this long (it reports 100 ms after its layout settles). */
const QUIET_MS = 600
/** The longest the host watches one frame's heights after the page is ready. */
const SETTLE_MS = 3500
/** Later heights move an inline frame once a burst settles, as `useAppletRuntime` does. */
const RESIZE_SETTLE_MS = 80
/** The host ends itself by then whatever happens; the daemon kills it a little later. */
const HOST_DEADLINE_MS = 30_000
/** A page's JavaScript heap, at most; past it the page crashes and is reported as out of memory. */
const PAGE_HEAP_MB = 512
/** The whole host, every process of it, at most; past it the preview is stopped. Checked four times a second. */
const HOST_MEMORY_MB = 1024
/** The isolated world the collector runs in: the page's DOM and styles, none of its globals. */
const COLLECTOR_WORLD = 1999

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))

function readRequest(directory: string): AppletPreviewRequest {
  const file = join(directory, APPLET_PREVIEW_REQUEST_FILE)
  if (statSync(file).size > REQUEST_LIMIT) throw new Error('The preview request is too large.')
  const request = JSON.parse(readFileSync(file, 'utf8')) as AppletPreviewRequest
  if (!request?.source || typeof request.source.html !== 'string' || typeof request.source.css !== 'string' || typeof request.source.js !== 'string') throw new Error('The preview request has no source.')
  const frames = Array.isArray(request.frames) ? request.frames.filter((name): name is AppletPreviewFrameName => Object.hasOwn(APPLET_PREVIEW_FRAMES, name)) : []
  return { ...request, frames: frames.length ? [...new Set(frames)] : ['chat'] }
}

/** Writes the result whole or not at all: the daemon reads it only after the host has exited. */
function reply(directory: string, value: AppletPreviewHostResult | { error: string }): void {
  const file = join(directory, APPLET_PREVIEW_RESULT_FILE)
  writeFileSync(`${file}.tmp`, JSON.stringify(value))
  renameSync(`${file}.tmp`, file)
}

/** Chromium's console line about the page, shortened: page addresses become "the applet", long lines are cut. */
function consoleLine(message: string): string {
  return message.replace(/mousse-applet:\/\/runtime\/[0-9a-f-]+/gi, 'the applet').replace(/\s+/g, ' ').trim().slice(0, 240)
}

/**
 * Entry of `Mousse --applet-preview-host --applet-preview-dir=<folder>`: reads one `AppletPreviewRequest` from the
 * folder the daemon made for it, renders the applet in each of its frames in the production `AppletRuntimeManager`,
 * inside a window drawn off screen that is never shown, writes the result there and exits. Each frame is a fresh page,
 * as the panel starts its own. Its sessions are in memory and its user data is in that folder, which the daemon
 * removes once the host has exited. (Electron's main process cannot read standard input on Windows, so files carry
 * both ways.)
 */
export function runAppletPreviewHost(argv: readonly string[] = process.argv): void {
  const directory = argv.find((arg) => arg.startsWith(APPLET_PREVIEW_DIR_ARGUMENT))?.slice(APPLET_PREVIEW_DIR_ARGUMENT.length)
  if (!directory) {
    app.exit(1)
    return
  }
  app.setPath('userData', join(directory, 'user-data'))
  configureWindowlessElectron(app)
  // Nothing about the host is on screen; it must still draw and run timers as a page in view does.
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('force-device-scale-factor', '1')
  app.commandLine.appendSwitch('js-flags', `--max-old-space-size=${PAGE_HEAP_MB}`)
  app.on('window-all-closed', () => {})
  const end = (value: AppletPreviewHostResult | { error: string; applet?: true }, code: number) => {
    try {
      reply(directory, value)
    } catch {
      /* The folder is gone: nobody waits for the result. */
    }
    app.exit(code)
  }
  setTimeout(() => end({ error: 'The preview host ran out of time.' }, 2), HOST_DEADLINE_MS).unref()
  void Promise.resolve()
    .then(async () => {
      const request = readRequest(directory)
      await app.whenReady()
      setInterval(() => {
        const kb = app.getAppMetrics().reduce((sum, metric) => sum + (metric.memory?.workingSetSize ?? 0), 0)
        if (kb > HOST_MEMORY_MB * 1024) end({ error: `The applet used more than ${HOST_MEMORY_MB} MB of memory, so the preview stopped it. Keep its data and drawing smaller.`, applet: true }, 3)
      }, 250).unref()
      return render(request)
    })
    .then(
      (result) => end(result, 0),
      (error: unknown) => end({ error: error instanceof Error ? error.message : String(error) }, 1)
    )
}

async function render(request: AppletPreviewRequest): Promise<AppletPreviewHostResult> {
  const started = Date.now()
  const widest = Math.max(...request.frames.map((name) => APPLET_PREVIEW_FRAMES[name].width))
  const window = new BrowserWindow({
    show: false,
    width: widest + 40,
    height: 4200,
    useContentSize: true,
    frame: false,
    skipTaskbar: true,
    focusable: false,
    transparent: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: true, backgroundThrottling: false, spellcheck: false }
  })
  const listeners = new Map<string, (event: AppletRuntimeEvent) => void>()
  // The frame being rendered hears of its page as soon as it attaches, before the page can log anything.
  let onGuest: ((guest: WebContents) => void) | undefined
  const manager = new AppletRuntimeManager(window, (event) => listeners.get(event.runtimeId)?.(event), { watchUnshown: true, direct: true })
  window.webContents.on('will-attach-webview', (event, preferences, params) => {
    if (!isAppletWebviewSource(params.src) || !manager.attach(preferences, params)) event.preventDefault()
  })
  window.webContents.on('did-attach-webview', (_event, guest) => {
    if (!manager.adopt(guest)) guest.close()
    else onGuest?.(guest)
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  await window.loadURL(`data:text/html,${encodeURIComponent('<!doctype html><html><head><style>html,body{margin:0;background:transparent}webview{display:flex;position:absolute;left:0;top:0}</style></head><body></body></html>')}`)
  const appearance = request.appearance ? validateAppletAppearance(request.appearance) : undefined
  const page = (script: string) => window.webContents.executeJavaScript(script)
  const files = new Map((request.pictures ?? []).map((picture) => [picture.address, picture]))
  const pictures = {
    addresses: appletWebPictures(request.source),
    read: async (address: string) => {
      const { path, mimeType } = files.get(address)!
      return { data: new Uint8Array(await readFile(path)), mimeType }
    }
  }
  const frames: AppletPreviewFrameResult[] = []
  let image: AppletPreviewHostResult['image']
  try {
    for (const name of request.frames) {
      const frame = APPLET_PREVIEW_FRAMES[name] as { width: number; height?: number }
      const runtimeId = `preview-${name}`
      const result: AppletPreviewFrameResult = { name, width: frame.width, ...(frame.height ? { height: frame.height } : {}), heights: [], ready: false, unsettled: false, errors: [], console: [] }
      frames.push(result)
      const mountedAt = Date.now()
      let lastHeightAt = 0
      let resizeTimer: ReturnType<typeof setTimeout> | undefined
      const setHeight = (height: number) => void page(`(()=>{const view=document.getElementById(${JSON.stringify(runtimeId)});if(view)view.style.height='${height}px'})()`).catch(() => {})
      listeners.set(runtimeId, (event) => {
        if (event.type === 'ready') result.ready = true
        else if (event.type === 'resize' && typeof event.payload === 'number') {
          lastHeightAt = Date.now()
          if (result.heights.length < 64) result.heights.push({ ms: lastHeightAt - mountedAt, height: event.payload })
          else result.heights[63] = { ms: lastHeightAt - mountedAt, height: event.payload }
          if (frame.height) return
          clearTimeout(resizeTimer)
          const height = event.payload
          if (result.heights.length === 1) setHeight(height)
          else resizeTimer = setTimeout(() => setHeight(height), RESIZE_SETTLE_MS)
        } else if (event.type === 'error' && typeof event.payload === 'string') {
          if (/stopped responding|stopped\. Restart/.test(event.payload)) result.stopped = event.payload.startsWith('The applet stopped responding') ? 'the page stopped responding for 5 s (a blocking loop) and was ended, as the app ends it' : 'the page crashed'
          else if (result.errors.length < 8 && !result.errors.includes(event.payload.slice(0, 300))) result.errors.push(event.payload.slice(0, 300))
        }
      })
      const src = manager.mount({ runtimeId, threadId: 'preview', revisionId: `preview-${name}`, source: request.source, state: request.state, pictures, ...(appearance ? { appearance } : {}) })
      let guest: WebContents | undefined
      let active = true
      onGuest = (attached) => {
        guest = attached
        attached.on('console-message', (event) => {
          const { message, level } = event as unknown as { message: string; level: string }
          if (message.startsWith(APPLET_EVENT_PREFIX) || (level !== 'warning' && level !== 'error')) return
          // A picture that could not be read: the report says which and why.
          if (/the server responded with a status of 404/.test(message)) return
          const line = consoleLine(message)
          if (result.console.length < 6 && !result.console.includes(line)) result.console.push(line)
        })
        attached.on('render-process-gone', (_event, details) => {
          // Ending the page after it was read is not a crash of the page.
          if (!active || details.reason === 'clean-exit') return
          // Windows reports a renderer that hit its heap limit as crashed, not as out of memory.
          result.stopped = details.reason === 'oom' ? `the page ran out of memory (over ${PAGE_HEAP_MB} MB of JavaScript heap) and crashed` : `the page crashed; most often that is running out of memory (a page may use ${PAGE_HEAP_MB} MB of JavaScript heap)`
        })
      }
      await page(`(()=>{const view=document.createElement('webview');view.id=${JSON.stringify(runtimeId)};view.src=${JSON.stringify(src)};view.style.width='${frame.width}px';view.style.height='${frame.height ?? APPLET_PREVIEW_START_HEIGHT}px';document.body.append(view)})()`)
      for (let waited = 0; waited < 2000 && !guest; waited += 20) await delay(20)
      for (let waited = 0; waited < READY_MS && !result.ready && !result.stopped && guest && !guest.isDestroyed(); waited += 50) await delay(50)
      if (result.ready) {
        const readyAt = Date.now()
        while (!result.stopped && Date.now() - readyAt < SETTLE_MS && (Date.now() - Math.max(lastHeightAt, readyAt) < QUIET_MS || result.heights.length === 0)) await delay(50)
        // Let the last height reach the frame before the page is read.
        clearTimeout(resizeTimer)
        const last = result.heights.at(-1)
        if (!frame.height && last) setHeight(last.height)
        await delay(120)
        result.unsettled = !result.stopped && Date.now() - lastHeightAt < QUIET_MS && result.heights.length > 1
      }
      if (guest && !guest.isDestroyed() && !result.stopped) {
        try {
          const scan = await Promise.race([
            guest.executeJavaScriptInIsolatedWorld(COLLECTOR_WORLD, [{ code: APPLET_PREVIEW_COLLECTOR }]) as Promise<AppletPreviewScan>,
            delay(3000).then(() => undefined)
          ])
          if (scan && typeof scan === 'object') {
            result.scan = scan
            if (request.text) result.text = (await guest.executeJavaScriptInIsolatedWorld(COLLECTOR_WORLD, [{ code: pageTextScript(APPLET_LOOK_TEXT_CHARS, false) }])) as AppletPreviewFrameResult['text']
          }
          else {
            // The page did not answer: a loop blocks it. The watchdog ends it within its own 5 s, as in the app.
            for (let waited = 0; waited < 4000 && !result.stopped; waited += 100) await delay(100)
            result.stopped ??= 'the page stopped answering (a blocking loop)'
          }
        } catch {
          /* A page ended while it was read is reported as it ended. */
        }
        if (request.screenshot === name && !result.stopped && !guest.isDestroyed()) {
          try {
            // In the app the chat shows through the unpainted page; the picture paints the theme's surface instead, so
            // its text reads as it does there. The page has been read, so changing it here changes no finding.
            await guest.executeJavaScriptInIsolatedWorld(COLLECTOR_WORLD, [{ code: 'document.documentElement.removeAttribute("data-mousse-backdrop")' }])
            await delay(100)
            // A high-density display captures in device pixels; the image is in the frame's CSS pixels, as the report is.
            const raw = await manager.capture(runtimeId)
            const captured = raw.getSize().width > frame.width ? raw.resize({ width: frame.width, quality: 'good' }) : raw
            const size = captured.getSize()
            const cropped = size.height > APPLET_PREVIEW_SCREENSHOT_MAX_HEIGHT
            const shot = cropped ? captured.crop({ x: 0, y: 0, width: size.width, height: APPLET_PREVIEW_SCREENSHOT_MAX_HEIGHT }) : captured
            if (!shot.isEmpty()) image = { png: shot.toPNG().toString('base64'), width: shot.getSize().width, height: shot.getSize().height, cropped }
          } catch {
            /* The page ended between its reading and its picture: the report stands without one. */
          }
        }
      }
      clearTimeout(resizeTimer)
      active = false
      listeners.delete(runtimeId)
      manager.unmount(runtimeId)
      await page(`document.getElementById(${JSON.stringify(runtimeId)})?.remove()`).catch(() => {})
    }
  } finally {
    manager.destroy()
    window.destroy()
  }
  return { frames, ...(image ? { image } : {}), ms: Date.now() - started }
}
