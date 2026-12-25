/**
 * Reminder rows under a bot's reply, and the time on each bubble's last line, in a real Chromium window with the app's
 * CSS (jsdom has no layout):
 * - A bubble's time sits on its last line, at the right, where the line has room (a short reply, the owner's message, a
 *   long reply); when the line is full it takes a line of its own; a reply that ends with rows has it under them. It is
 *   never drawn over any words.
 * - Each row lines up with the reply's words, its icon on their first line; a long one wraps in full. A real pointer on a
 *   row lights it and swaps its dot for its buttons, which the pointer reaches, and a countdown for the time it goes off:
 *   no row, and no reply, changes height, and the time keeps its width. The countdown ticks.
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
type Time = { inline: boolean; bubble: Box; time: Box; lastLine: Line | null; lastRow: Box | null; over: number }
type Row = { state: string; soon: boolean; height: number; text: string; rest: string; hover: string | null; timeWidth: number; dot: number | null; actions: number | null; restShown: number; hoverShown: number | null; iconTop: number; iconLeft: number; unreachable: string[]; bubble?: number }
type Evidence = { times: Record<string, Time>; rest: Row[]; wordsLeft: number; bubbleBefore: number; hover: Row[]; after: Row[]; ticked: Row[]; filled: number; wrapped: Record<string, Time>; pageErrors: string[]; rendererErrors: string[] }

it('puts a bubble\'s time on its last line or under it, never over words; reminder rows line up, light on hover with no height change, and count down', async () => {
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
    for (const id of ['m3', 'm5', 'm4']) {
      const { inline, time, lastLine } = evidence.times[id]!
      expect(inline, `${id}: ${all}`).toBe(true)
      expect(time.top, `${id}: ${all}`).toBeLessThan(lastLine!.bottom)
      expect(time.bottom, `${id}: ${all}`).toBeGreaterThan(lastLine!.top)
      expect(time.left, `${id}: ${all}`).toBeGreaterThanOrEqual(lastLine!.right)
    }
    // The reply that ends with rows has its time under the last one.
    const rows = evidence.times.m2!
    expect(rows.inline, all).toBe(false)
    expect(rows.time.top, all).toBeGreaterThanOrEqual(rows.lastRow!.bottom - 0.5)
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
    expect(long!.text, all).toContain('so the skin can settle.')
    expect(long!.text, all).not.toContain('…')
    expect(long!.rest, all).toMatch(/^Thu /)
    expect(paused!.rest, all).toBe('paused')
    expect(daily!.rest, all).toMatch(/^Daily /)
    // About 30px each; the long one wraps in full, with its icon on its first line as the others have.
    for (const row of [soon!, paused!, daily!]) expect(row.height, all).toBeCloseTo(30, 0)
    expect(long!.height, all).toBeGreaterThan(40)
    for (const row of evidence.rest) {
      expect(Math.abs(row.iconTop - 8), all).toBeLessThanOrEqual(1.5)
      // Lined up with the reply's words.
      expect(Math.abs(row.iconLeft - evidence.wordsLeft), all).toBeLessThanOrEqual(1.5)
    }
    // At rest: a dot on each one that is on, no buttons.
    for (const row of evidence.rest) {
      expect(row.actions, all).toBe(0)
      expect(row.dot, all).toBe(row.state === 'on' ? 1 : null)
    }

    // A real pointer on each row: buttons for the dot, the time it goes off for the countdown, and no change in height.
    evidence.hover.forEach((row, index) => {
      const before = evidence.rest[index]!
      expect(row.height, `row ${index}: ${all}`).toBe(before.height)
      expect(row.bubble, `row ${index}: ${all}`).toBe(evidence.bubbleBefore)
      expect(row.timeWidth, `row ${index}: ${all}`).toBe(before.timeWidth)
      expect(row.actions, `row ${index}: ${all}`).toBe(1)
      // Each shown button is what the pointer finds at its centre (nothing hidden lies over it).
      expect(row.unreachable, `row ${index}: ${all}`).toEqual([])
      expect(row.dot, `row ${index}: ${all}`).toBe(before.dot === null ? null : 0)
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
