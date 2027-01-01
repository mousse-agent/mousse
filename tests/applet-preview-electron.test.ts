import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { build } from 'esbuild'
import electron from 'electron'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { AppletPreviewService, appletPreviewSwitches } from '../src/mms/applets/preview/AppletPreviewService'
import { appletPreviewFlags, formatAppletLook, formatAppletPreview, type AppletPreviewFrameName, type AppletPreviewHostResult } from '../src/shared/appletPreview'

/**
 * `preview_applet` end to end below the tool: the daemon's preview service starts the production preview host (the
 * fixture is its entry, as `Mousse --applet-preview-host` runs it), which renders real applet pages in the production
 * runtime manager off screen and reports what it found.
 */
let directory: string
let service: AppletPreviewService

beforeAll(async () => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-applet-preview-'))
  const entry = join(directory, 'main.mjs')
  await build({ entryPoints: [resolve('tests/fixtures/applet-preview/main.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // The service starts the binary with this entry for each preview, as the daemon starts `Mousse --applet-preview-host`,
  // and with the daemon's own switches alone: a screen size only the tests added once hid that no picture could be taken.
  const launch = (command: string, args: string[]) => () => ({ command, args, env })
  service = new AppletPreviewService(launch(electron as unknown as string, [entry, ...appletPreviewSwitches(process.platform)]), { queueMs: 60_000, deadlineMs: 40_000 })
}, 60_000)

afterAll(() => {
  const resolved = resolve(directory)
  const temp = realpathSync(tmpdir())
  if (!resolved.startsWith(temp + '\\') && !resolved.startsWith(temp + '/')) throw new Error('Unexpected applet preview fixture cleanup path')
  rmSync(resolved, { recursive: true, force: true })
})

async function preview(page: { html: string; css?: string; js?: string }, frames: AppletPreviewFrameName[], screenshot?: AppletPreviewFrameName): Promise<AppletPreviewHostResult> {
  const outcome = await service.preview({ source: { html: page.html, css: page.css ?? '', js: page.js ?? '' }, frames, ...(screenshot ? { screenshot } : {}) })
  if ('unavailable' in outcome) throw new Error(outcome.unavailable)
  return outcome.result
}
/** Whether a PNG has no see-through pixel at its top left: saved without alpha, or with that pixel's alpha full. */
function opaque(png: Buffer): boolean {
  const colorType = png[25]
  if (colorType === 2) return true
  const chunks: Buffer[] = []
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at)
    if (png.subarray(at + 4, at + 8).toString() === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + length))
    at += 12 + length
  }
  // Every row filter leaves the first pixel of the first row as it is.
  return colorType === 6 && inflateSync(Buffer.concat(chunks))[4] === 255
}
const codes = (result: AppletPreviewHostResult, name: AppletPreviewFrameName) => appletPreviewFlags(result.frames.find((frame) => frame.name === name)!).map((flag) => flag.code)

it('reports a clean page as clean, with its height, its outline and its visible text', async () => {
  const result = await preview({
    html: '<main><h2>Monthly budget</h2><label>Income <input id="income" type="range" min="0" max="10" value="4"></label><output id="total">$4,000</output><canvas id="trend" width="400" height="120"></canvas></main>',
    css: 'main{padding:16px}canvas{width:400px;height:120px;display:block}'
  }, ['chat', 'panel'])
  expect(codes(result, 'chat')).toEqual([])
  expect(codes(result, 'panel')).toEqual([])
  const chat = result.frames[0]
  expect(chat.ready).toBe(true)
  expect(chat.heights.at(-1)!.height).toBeGreaterThan(150)
  expect(chat.heights.at(-1)!.height).toBeLessThan(320)
  const report = formatAppletPreview(result, { title: 'Budget', theme: 'dark' })
  expect(report).toContain('flags: none')
  expect(report).toContain('"Monthly budget"')
  expect(report).toContain('input#income')
  expect(report).toContain('canvas#trend 400×120')
}, 60_000)

it('names what overflows, what a script broke, what never runs and what is stretched', async () => {
  const result = await preview({
    html: '<h2>Costs</h2><table id="costs" style="width:900px"><tr><td>Item</td><td>May</td></tr></table><button onclick="go()">Go</button><span data-mousse-icon="no-such-icon"></span><canvas id="blurry" style="width:600px;height:300px"></canvas><img id="logo" src="https://example.com/logo.png" width="40" height="40"><link rel="stylesheet" href="https://example.com/theme.css">',
    js: 'null.go()'
  }, ['chat', 'narrow'])
  const chat = codes(result, 'chat')
  expect(chat).toEqual(expect.arrayContaining(['error', 'blocked-load', 'overflow-x', 'inline-handler', 'icon-unknown', 'canvas-size', 'image-failed']))
  const report = formatAppletPreview(result, { theme: 'dark' })
  expect(report).toMatch(/! overflow-x @all: table#costs \d+px wide, \d+px past the right edge/)
  expect(report).toMatch(/! error @all: .*null/i)
  expect(report).toContain('onclick never runs')
}, 60_000)

it('draws the pictures from the web it is handed, and names each one that could not be read once, with why', async () => {
  // A real 1×1 PNG.
  const path = join(directory, 'picture.png')
  writeFileSync(path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'))
  const shown = 'https://pictures.invalid/shown.png'
  const gone = 'https://pictures.invalid/gone.png'
  const outcome = await service.preview({
    source: { html: `<h2>Trip</h2><img src="${shown}" width="40" height="40"><img src="${gone}" width="40" height="40"><img src="${gone}" width="60" height="60">`, css: '', js: '' },
    frames: ['chat'],
    pictures: [{ address: shown, path, mimeType: 'image/png' }]
  })
  if ('unavailable' in outcome) throw new Error(outcome.unavailable)
  const report = formatAppletPreview(outcome.result, { theme: 'dark', missing: new Map([[gone, 'The site has no such picture.']]) })
  expect(report).toContain('flags: 1')
  expect(report).toContain(`The site has no such picture. ${gone}`)
}, 60_000)

it('returns a screenshot of one frame only when asked, and a panel frame keeps its stage height', async () => {
  const result = await preview({ html: '<div style="height:900px;padding:20px;box-sizing:content-box">Tall</div>' }, ['panel'], 'panel')
  expect(result.image).toMatchObject({ width: 440, height: 600, cropped: false })
  const png = Buffer.from(result.image!.png, 'base64')
  expect(png.subarray(1, 4).toString()).toBe('PNG')
  // The picture paints the theme's surface behind the page, as the chat shows behind it in the app: no see-through pixel.
  expect(opaque(png)).toBe(true)
  expect(formatAppletPreview(result, { theme: 'dark' })).toContain('panel 440×600: content 940, scrolls inside')
}, 60_000)

it('draws an applet from what was saved in it, and reads what it shows', async () => {
  const outcome = await service.preview({
    source: {
      html: '<p id="turn"></p><input id="name"><label><input type="checkbox" id="done"> Done</label><svg width="40" height="40"><rect id="piece" width="40" height="40"/></svg>',
      css: '',
      js: 'const s=window.mousseApplet.state||{turn:0,name:"",done:false};turn.textContent="Turn "+s.turn;document.getElementById("name").value=s.name;done.checked=s.done;piece.setAttribute("fill",s.turn?"#ff0000":"#0000ff")'
    },
    frames: ['chat'], screenshot: 'chat', text: true,
    state: { turn: 7, name: 'Ada', done: true }
  })
  if ('unavailable' in outcome) throw new Error(outcome.unavailable)
  const report = formatAppletLook({ appletId: 'a1', title: 'Game', saves: true, saved: { state: { turn: 7 }, at: '2027-01-01T10:00:00.000Z' } }, outcome, 'asked')
  expect(report).toContain('Turn 7')
  expect(report).toContain('[Ada]')
  expect(report).toMatch(/\[x\] Done/)
  expect(outcome.result.image).toMatchObject({ width: 736 })
  expect(Buffer.from(outcome.result.image!.png, 'base64').length).toBeGreaterThan(1000)
}, 60_000)

it('stops a page that eats memory, and says the page did it', async () => {
  const outcome = await service.preview({ source: { html: '<p>Hungry</p>', css: '', js: 'const kept=[];setTimeout(()=>{for(;;)kept.push(new Array(1e6).fill(kept.length))},100)' }, frames: ['chat'] })
  const said = 'unavailable' in outcome ? outcome.unavailable : outcome.result.frames[0].stopped
  expect(said).toMatch(/memory/)
}, 90_000)
