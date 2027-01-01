/**
 * What the person presses in an applet at the end of a chat stays under their pointer as the applet opens, in the app's
 * own bot chat and threads with the real applet page, manager and IPC (tests/fixtures/applet-press): a list that opens
 * as an animation and closes again, a note of a line or two, one that comes long after its press, and a page as tall as
 * its frame. What the press moves within the applet (a button under the rows it adds, also where the page draws it anew)
 * stays too, since the chat then follows its end, as it does when the applet grows by itself and when the next answer
 * comes.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { build, type Plugin } from 'esbuild'
import electron from 'electron'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { build as viteBuild } from 'vite'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

/** The composer's microphone loads noise-suppression audio files this test never plays: its module is left out. */
const NO_MICROPHONE: Plugin = { name: 'no-microphone', setup(builder) {
  builder.onResolve({ filter: /^\.\.?\/.*microphone(\.ts)?$/ }, ({ path, importer }) => (/[\\/]src[\\/]renderer[\\/]dictation[\\/]microphone(\.ts)?$/.test(join(dirname(importer), path)) ? { path: 'microphone', namespace: 'no-microphone' } : undefined))
  builder.onLoad({ filter: /.*/, namespace: 'no-microphone' }, () => ({ contents: 'export function openMicrophone() { throw new Error("no microphone in this test") }\nexport async function finishMicrophone() { return new Float32Array(0) }', loader: 'js' }))
} }

interface At { y: number; height: number; fromEnd: number }
interface Change { before: At; after: At }
interface Evidence { byItself: Change; open: Change; shut: Change; note: Change; redrawn: At; next: At; late: Change; parts: Change; drawnOpen: Change; styled: Change; add: Change; redrawnAdd: Change; renamedAdd: Change; fill: Change; windowed: boolean; errors: string[] }

const PLACES = ['bot', 'thread', 'long-thread'] as const
const evidence = {} as Record<(typeof PLACES)[number], Evidence>
let directory: string
beforeAll(async () => {
  directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-applet-press-'))
  const fixture = (name: string) => resolve('tests/fixtures/applet-press', name)
  const shared = { bundle: true, logLevel: 'silent' } as const
  await Promise.all([
    viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/bot-chat-scroll/styles.ts'), formats: ['es'], fileName: 'styles' } } }),
    build({ ...shared, entryPoints: [fixture('entry.tsx')], outfile: join(directory, 'entry.js'), platform: 'browser', format: 'iife', jsx: 'automatic', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, plugins: [NO_MICROPHONE], define: { 'process.env.NODE_ENV': '"development"' } }),
    build({ ...shared, entryPoints: [fixture('preload.ts')], outfile: join(directory, 'preload.cjs'), platform: 'node', format: 'cjs', external: ['electron'] }),
    build({ ...shared, entryPoints: [fixture('main.ts')], outfile: join(directory, 'main.mjs'), platform: 'node', format: 'esm', external: ['electron'] })
  ])
  await Promise.all(PLACES.map(async (place) => {
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_APPLET_PRESS_DIRECTORY: directory, MOUSSE_APPLET_PRESS_PLACE: place }
    delete env.ELECTRON_RUN_AS_NODE
    const child: ChildProcess = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    const code = await new Promise<number | null>((done, reject) => { child.once('error', reject); child.once('exit', done) })
    expect(code, output).toBe(0)
    evidence[place] = JSON.parse(readFileSync(join(directory, `${place}.json`), 'utf8')) as Evidence
  }))
}, 90000)
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })

describe.each(PLACES)('an applet at the end of a chat (%s)', (place) => {
  /** The pressed thing did not move, and the applet is drawn as much taller as it became. */
  const stays = ({ before, after }: Change, grows: number) => {
    const all = JSON.stringify(evidence[place])
    expect(before.fromEnd, all).toBe(grows < 0 ? -grows : 0)
    expect(after.height - before.height, all).toBe(grows)
    expect(Math.abs(after.y - before.y), all).toBeLessThanOrEqual(1)
  }

  it('keeps what was pressed where it is as the applet opens and closes, however late and however little', () => {
    const { open, shut, note, redrawn, late, parts, drawnOpen, styled, fill, errors, windowed } = evidence[place]
    expect(errors).toEqual([])
    expect(windowed).toBe(place === 'long-thread')
    stays(open, 240)
    expect(open.after.fromEnd).toBe(240)
    stays(shut, -240)
    expect(shut.after.fromEnd).toBe(0)
    stays(note, 30)
    expect(redrawn).toEqual(note.after)
    stays(late, 180)
    stays(parts, 150)
    stays(drawnOpen, 90)
    expect(styled.after.height - styled.before.height).toBe(70)
    // As tall again as its frame, and no taller each time the frame grows.
    stays(fill, fill.before.height)
  })

  it('still follows its end when the applet grows by itself, adds above what was pressed, or the next answer comes', () => {
    const { byItself, add, redrawnAdd, renamedAdd, next } = evidence[place]
    // The last thing in the applet stays in view: the chat went along with it.
    for (const [change, grows] of [[byItself, 160], [add, 60], [redrawnAdd, 60], [renamedAdd, 60]] as const) {
      stays(change, grows)
      expect(change.after.fromEnd).toBe(0)
    }
    expect(next.fromEnd).toBe(0)
  })
})
