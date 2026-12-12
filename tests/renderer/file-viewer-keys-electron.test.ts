/**
 * The keys of a file viewer, pressed in a real Electron window with the app's own zoom keys in place: Control (Command
 * on a Mac) with +, - and 0, and with the wheel, zoom the file while the keyboard is anywhere in the place showing it,
 * and the app everywhere else. F takes the place full screen over the whole window and back, keeping the file's zoom
 * and the keyboard where they were; Escape leaves it; F typed in a text field is a letter.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'

type Zoomed = { level: number; zoom: string }
type Bounds = { x: number; y: number; width: number; height: number }
type State = { fullScreen: boolean; width: number; height: number; focusInside: boolean; focused: string; zoom: string; field: string; window: { width: number; height: number }; frameFocused: boolean; bounds: Bounds }
type Middle = { across: number; down: number }

it('zooms the file, not the app, while the keyboard is in its place, and takes the place full screen and back', async () => {
  const root = realpathSync(tmpdir())
  const directory = realpathSync(mkdtempSync(join(root, 'mousse-file-viewer-keys-')))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/file-viewer-keys/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl' }, define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/file-viewer-keys/preload.ts')], outfile: join(directory, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', external: ['electron'] })
    await build({ entryPoints: [resolve('tests/fixtures/file-viewer-keys/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_FILE_VIEWER_KEYS_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    // On Linux the window is drawn without any display: nothing reaches the desktop.
    const args = [...(process.platform === 'linux' ? ['--ozone-platform=headless', '--ozone-override-screen-size=1200,900'] : []), join(directory, 'main.mjs')]
    child = spawn(electron as unknown as string, args, { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-16384) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-16384) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Record<string, unknown>
    const all = JSON.stringify(evidence)
    const zoomed = (key: string) => evidence[key] as Zoomed
    const state = (key: string) => evidence[key] as State
    expect(evidence.errors, all).toEqual([])

    // Outside any viewer the window zooms, and the picture keeps its fitted zoom.
    expect(zoomed('outsideIn').level, all).toBeGreaterThan(0)
    expect(zoomed('outsideIn').zoom, all).toBe(evidence.fitted)
    expect(evidence.outsideReset, all).toBe(0)

    // In the place: the picture zooms in, out and to its own size; the window never.
    expect(zoomed('viewerIn'), all).toMatchObject({ level: 0 })
    expect(zoomed('viewerIn').zoom, all).not.toBe(evidence.fitted)
    expect(zoomed('viewerOut').level, all).toBe(0)
    expect(parseInt(zoomed('viewerOut').zoom), all).toBeLessThan(parseInt(zoomed('viewerIn').zoom))
    expect(zoomed('viewerReset'), all).toEqual({ level: 0, zoom: '100%' })
    expect(zoomed('barOut'), all).toEqual({ level: 0, zoom: '90%' })
    expect(zoomed('wheel'), all).toEqual({ level: 0, zoom: '100%' })

    // F: the place over the whole window, the same zoom, the keyboard still in it; the zoom keys still the picture's.
    expect(state('before').fullScreen, all).toBe(false)
    expect(state('full'), all).toMatchObject({ fullScreen: true, focusInside: true, zoom: '100%' })
    expect(state('full').width, all).toBe(state('full').window.width)
    expect(state('full').height, all).toBe(state('full').window.height)
    expect(state('fullIn'), all).toMatchObject({ level: 0, fullScreen: true, zoom: '125%' })
    // F in a text field is typed, and full screen stays.
    expect(state('typed'), all).toMatchObject({ fullScreen: true, field: 'f' })
    // Escape: back in place at its size, the same zoom, the keyboard where it was.
    expect(state('back'), all).toMatchObject({ fullScreen: false, focusInside: true, focused: 'inside', zoom: '125%', width: 420, height: 320 })
    // The part of the picture in the middle of the view is still there, though the view shrank.
    const full = evidence.pannedFull as { across: number; down: number }
    const back = evidence.pannedBack as { across: number; down: number }
    expect(full.across, all).toBeGreaterThan(0.6)
    expect(Math.abs(back.across - full.across), all).toBeLessThan(0.02)
    expect(Math.abs(back.down - full.down), all).toBeLessThan(0.02)
    // Panned in the docked view, full screen and back: the same part of the picture is in the middle.
    const docked = evidence.dockedMiddle as Middle
    const dockedBack = evidence.dockedBackMiddle as Middle
    expect(docked.across, all).toBeGreaterThan(0.6)
    expect(Math.abs(dockedBack.across - docked.across), all).toBeLessThan(0.02)
    expect(Math.abs(dockedBack.down - docked.down), all).toBeLessThan(0.02)
    expect(state('typedAgain'), all).toMatchObject({ fullScreen: false, field: 'ff' })

    // Escape with the keyboard in the sandboxed preview, which never passes its keys to the page, still ends it.
    expect(state('inFrame'), all).toMatchObject({ fullScreen: true, frameFocused: true })
    expect(state('frameEscape').fullScreen, all).toBe(false)

    // Drawn without a display, the window itself is real: full screen fills the display, from a smaller window, and
    // the window gets its own bounds back after, by the exit key and by Escape in the preview alike.
    if (evidence.displayless) {
      const display = evidence.display as Bounds
      const small = evidence.small as Bounds
      expect(state('before').bounds, all).toEqual(small)
      expect(state('full').bounds, all).toEqual(display)
      expect(state('full').window, all).toEqual({ width: display.width, height: display.height })
      expect(state('back').bounds, all).toEqual(small)
      expect(state('frameEscape').bounds, all).toEqual(small)
    }

    // Out of the place, the window's zoom keys are its own again.
    expect(evidence.outsideAgain, all).toBeGreaterThan(0)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited?.catch(() => undefined) }
    if (dirname(directory) !== root || !basename(directory).startsWith('mousse-file-viewer-keys-')) throw new Error('Refusing cleanup outside the fixture directory')
    rmSync(directory, { recursive: true, force: true })
  }
}, 90000)
