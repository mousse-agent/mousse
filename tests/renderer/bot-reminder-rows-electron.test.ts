/**
 * The reminders of a bot's reply, and the time on each bubble's last line, in a real Chromium window with the app's CSS
 * (jsdom has no layout):
 * - A bubble's time sits on its last line, at the right, where the line has room (a short reply, the owner's message, a
 *   long reply); when the line is full it takes a line of its own; a reply with reminders has it at the right of
 *   the one line that stands for them. It is never drawn over any words.
 * - A press on that line opens a row for each, lined up with the reply's words and its time. A real pointer on a row shows
 *   its buttons, which the pointer reaches, and a countdown for the time it goes off: no row, and no reply, changes
 *   height, and the time keeps its width. The countdown ticks. A row opens its words, and the reply's steps are under them.
 * - A reply that set, changed and removed some says so for each, on one line each, also in a narrow chat.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { build, type Plugin } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { build as viteBuild } from 'vite'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

/** The composer's microphone loads noise-suppression audio files this test never plays: its module is left out. */
const NO_MICROPHONE: Plugin = { name: 'no-microphone', setup(builder) {
  builder.onResolve({ filter: /^\.\.?\/.*microphone(\.ts)?$/ }, ({ path, importer }) => (/[\\/]src[\\/]renderer[\\/]dictation[\\/]microphone(\.ts)?$/.test(join(dirname(importer), path)) ? { path: 'microphone', namespace: 'no-microphone' } : undefined))
  builder.onLoad({ filter: /.*/, namespace: 'no-microphone' }, () => ({ contents: 'export function openMicrophone() { throw new Error("no microphone in this test") }\nexport async function finishMicrophone() { return new Float32Array(0) }', loader: 'js' }))
} }

type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number }
type Line = { left: number; right: number; top: number; bottom: number }
type Time = { inline: boolean; bubble: Box; time: Box; lastLine: Line | null; toggle: (Box & { text: string; icon: Box }) | null; over: number }
type Row = { state: string; soon: boolean; height: number; name: string; change: string | null; detail: string | null; rest: string; hover: string | null; timeWidth: number; actions: number | null; restShown: number; hoverShown: number | null; left: number; right: number; unreachable: string[]; bubble?: number }
type Crowded = { lines: number[]; over: number; out: number }
type Evidence = { times: Record<string, Time>; closed: number; rest: Row[]; worded: Row[]; steps: string[]; shut: number; changes: Row[]; narrow: Crowded[]; wide: Crowded[]; wordsLeft: number; bubbleBefore: number; hover: Row[]; after: Row[]; ticked: Row[]; filled: number; wrapped: Record<string, Time>; pageErrors: string[]; rendererErrors: string[] }

it('puts a bubble\'s time on its last line or under it, never over words; a reply\'s reminders are one line that opens, and their rows line up and keep their height under the pointer', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-reminder-rows-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/bot-chat-width/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-reminder-rows/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, plugins: [NO_MICROPHONE], define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-reminder-rows/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_BOT_REMINDER_ROWS_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    if (process.env.MOUSSE_BOT_REMINDER_ROWS_CAPTURE) cpSync(directory, process.env.MOUSSE_BOT_REMINDER_ROWS_CAPTURE, { recursive: true, filter: (path) => !path.includes('electron-user-data') })
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    const all = JSON.stringify(evidence)
    expect(evidence.pageErrors, all).toEqual([])
    expect(evidence.rendererErrors, all).toEqual([])

    // On the last line, at its right: the short reply, the owner's message, and the long reply.
    for (const id of ['m3', 'm5', 'm6', 'm4']) {
      const { inline, time, lastLine } = evidence.times[id]!
      expect(inline, `${id}: ${all}`).toBe(true)
      expect(time.top, `${id}: ${all}`).toBeLessThan(lastLine!.bottom)
      expect(time.bottom, `${id}: ${all}`).toBeGreaterThan(lastLine!.top)
      expect(time.left, `${id}: ${all}`).toBeGreaterThanOrEqual(lastLine!.right)
    }
    // A reply's reminders are one line under its words: at their left edge, its time at the right of the same line.
    expect(evidence.closed, all).toBe(0)
    for (const [id, text] of [['m2', '4 reminders set'], ['m7', '4 reminder changes']] as const) {
      const { inline, time, toggle, lastLine } = evidence.times[id]!
      expect(inline, `${id}: ${all}`).toBe(false)
      expect(toggle!.text, `${id}: ${all}`).toBe(text)
      expect(toggle!.top, `${id}: ${all}`).toBeGreaterThanOrEqual(lastLine!.bottom - 1)
      expect(Math.abs(toggle!.icon.left - lastLine!.left), `${id}: ${all}`).toBeLessThanOrEqual(1.5)
      expect(Math.abs((toggle!.top + toggle!.bottom - time.top - time.bottom) / 2), `${id}: ${all}`).toBeLessThanOrEqual(1)
      expect(time.left, `${id}: ${all}`).toBeGreaterThan(toggle!.right)
    }
    // A full last line: its words stay, and the time takes a line of its own under them.
    expect(evidence.filled, all).toBeGreaterThan(0)
    const full = evidence.wrapped.m4!
    expect(full.inline, all).toBe(true)
    expect(full.time.top, all).toBeGreaterThanOrEqual(full.lastLine!.bottom - 1)
    // Never drawn over words, anywhere.
    for (const [where, times] of [['at rest', evidence.times], ['full line', evidence.wrapped]] as const) {
      for (const [id, time] of Object.entries(times)) expect(time.over, `${where} ${id}: ${all}`).toBe(0)
    }

    // The four rows: due within the hour (counting down), long, paused, daily.
    const [soon, long, paused, daily] = evidence.rest
    expect(evidence.rest.map((row) => row.state), all).toEqual(['on', 'on', 'paused', 'on'])
    expect(soon!.soon, all).toBe(true)
    expect(soon!.rest, all).toMatch(/^in \d{1,2}:\d\d$/)
    // Tomorrow when the test runs just before midnight.
    expect(soon!.hover, all).toMatch(/^(Today|Tomorrow) /)
    // Named by the start of its words; a press on it opens them in full.
    expect(long!.name, all).toMatch(/^Derma stamp time 🪡 .*…$/)
    expect(long!.detail, all).toBeNull()
    expect(evidence.worded[1]!.detail, all).toContain('so the skin can settle.')
    // The steps of its work, under the reminders; the line shuts all of it.
    expect(evidence.steps, all).toHaveLength(2)
    expect(evidence.shut, all).toBe(0)
    expect(long!.rest, all).toMatch(/^Thu /)
    expect(paused!.rest, all).toBe('paused')
    expect(daily!.rest, all).toMatch(/^Daily /)
    // One line each, lined up with the reply's words on the left and with each other on the right; no buttons at rest.
    for (const row of evidence.rest) {
      expect(row.height, all).toBeCloseTo(28, 0)
      expect(Math.abs(row.left - evidence.wordsLeft), all).toBeLessThanOrEqual(1.5)
      expect(Math.abs(row.right - soon!.right), all).toBeLessThanOrEqual(0.5)
      expect(row.actions, all).toBe(0)
      // All four were set, as the line says: no row repeats it.
      expect(row.change, all).toBeNull()
    }
    // What was done to each, where it was not the same to all: one removed and set again under its name has changed.
    expect(evidence.changes.map((row) => [row.name, row.change?.replace(/Daily .*?,/, 'Daily …,'), row.state]), all).toEqual([
      ['Water the balcony plants', 'Was Daily …, now', 'on'], ['Put the bins out', 'Set', 'on'], ['Drink a glass of water', 'Removed', 'gone'], ['Call the clinic about the new slot', 'Removed', 'gone']
    ])

    // Each of them on one line beside the name, and nothing drawn over anything: also in a narrow chat.
    for (const shown of [evidence.wide, evidence.narrow]) expect(shown, all).toEqual(evidence.changes.map(() => ({ lines: [1, 1, 1], over: 0, out: 0 })))

    // A real pointer on each row: its buttons, the time it goes off for the countdown, and no change in height.
    evidence.hover.forEach((row, index) => {
      const before = evidence.rest[index]!
      expect(row.height, `row ${index}: ${all}`).toBe(before.height)
      expect(row.bubble, `row ${index}: ${all}`).toBe(evidence.bubbleBefore)
      expect(row.timeWidth, `row ${index}: ${all}`).toBe(before.timeWidth)
      expect(row.actions, `row ${index}: ${all}`).toBe(1)
      // Each shown button is what the pointer finds at its centre (nothing hidden lies over it).
      expect(row.unreachable, `row ${index}: ${all}`).toEqual([])
    })
    expect(evidence.hover[0]!.hoverShown, all).toBe(1)
    expect(evidence.hover[0]!.restShown, all).toBe(0)
    // Off again.
    for (const row of evidence.after) expect(row.actions, all).toBe(0)
    // The countdown ticks.
    expect(evidence.ticked[0]!.rest, all).not.toBe(soon!.rest)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected reminder rows fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 90000)
