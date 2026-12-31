/**
 * A narrow bot chat in a real Chromium window, with the app's CSS: replies whose bubbles fill their width never give the
 * transcript a sideways scrollbar. Their tools (reactions, Read aloud, Copy, Reply) hang off the bubble's right edge;
 * hidden they take no width, and shown (a real pointer on the reply, or Tab through them to Copy and Reply) they sit inside the
 * transcript, also when it narrows while they are open. The reaction row they open is drawn over the messages below it:
 * each emoji is what the pointer finds at its centre. A long status beside the typing dots, and the shimmer that crosses
 * it, stay inside the transcript too.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { build, type Plugin } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { build as viteBuild } from 'vite'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

/** The composer's microphone loads noise-suppression audio files this test never plays: its module is left out, as in the jsdom chat tests. */
const NO_MICROPHONE: Plugin = { name: 'no-microphone', setup(builder) {
  // Reached from dictation itself and from voice chat (`../dictation/microphone`).
  builder.onResolve({ filter: /^\.\.?\/.*microphone(\.ts)?$/ }, ({ path, importer }) => (/[\\/]src[\\/]renderer[\\/]dictation[\\/]microphone(\.ts)?$/.test(join(dirname(importer), path)) ? { path: 'microphone', namespace: 'no-microphone' } : undefined))
  builder.onLoad({ filter: /.*/, namespace: 'no-microphone' }, () => ({ contents: 'export function openMicrophone() { throw new Error("no microphone in this test") }\nexport async function finishMicrophone() { return new Float32Array(0) }', loader: 'js' }))
} }

type Measured = { width: number; scrollWidth: number; clientWidth: number; chatScrollWidth: number; chatClientWidth: number; open?: boolean; over?: number; inside?: boolean; underTime?: string[]; overSteps?: string[]; stepsReachable?: boolean | null; hasTime?: boolean; stepsFrom?: number | null; unreachable?: string[] }
type AppletWidth = { reply: number; applet: number; bubble: number; tableReply: number; table: number }
type Hits = { total: number; overLater: number; misses: string[] }
type Evidence = {
  hidden: Measured; hover: Record<string, Measured>; afterHover: Measured
  keyboard: Record<string, { focused: boolean; reached: string[]; measured: Record<string, Measured> }>
  roomy: Measured; narrowed: Measured; pageErrors: string[]; rendererErrors: string[]
  openedSteps: { under: boolean; open: boolean[]; tools: boolean[] }; openedMeasured: Measured
  appletNarrow: AppletWidth; appletRoomy: AppletWidth; quickReactions: Hits; allReactions: Hits
  typing: Record<string, { shown: boolean; shimmers: number; samples: Measured[]; notice: { text: string; scrollWidth: number; clientWidth: number } | null }>
}

it('keeps a narrow bot chat free of sideways scroll (tools hidden, shown by pointer or keyboard, open while it narrows), opens the reaction row above the messages below, with applets across the whole reply, and a long typing status inside it', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-chat-width-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    // The tools' buttons are styled with Tailwind classes: compile them as the renderer build does.
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/bot-chat-width/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-width/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, plugins: [NO_MICROPHONE], define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/bot-chat-width/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_BOT_CHAT_WIDTH_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    const all = JSON.stringify(evidence)
    expect(evidence.pageErrors).toEqual([])

    const noSidewaysScroll = (measured: Measured, where: string) => {
      expect(measured.scrollWidth, `${where}: ${all}`).toBeLessThanOrEqual(measured.clientWidth)
      // Nor the chat around it, with its composer.
      expect(measured.chatScrollWidth, `${where}, the chat: ${all}`).toBeLessThanOrEqual(measured.chatClientWidth)
    }
    // Nothing hovered or focused.
    noSidewaysScroll(evidence.hidden, 'tools hidden')
    // Tab walks each reply's tools to Copy, then Reply.
    for (const [id, { focused, reached }] of Object.entries(evidence.keyboard)) {
      expect(focused, `${id}: ${all}`).toBe(true)
      expect(reached.slice(-2), `${id}: ${all}`).toEqual(['Copy', 'Reply'])
    }
    const shown = [
      ...Object.entries(evidence.hover).map(([id, m]) => [`hover ${id}`, m] as const),
      ...Object.entries(evidence.keyboard).flatMap(([id, { measured }]) => Object.entries(measured).map(([label, m]) => [`Tab to ${label} in ${id}`, m] as const))
    ]
    expect(shown.length).toBe(12)
    for (const [where, measured] of shown) {
      // Shown, inside the transcript.
      expect(measured.open, `${where}: ${all}`).toBe(true)
      expect(measured.over, `${where}: ${all}`).toBeLessThanOrEqual(0)
      // The reply's time is never drawn over a shown tool, and each one is what the pointer finds at its centre.
      expect(measured.underTime, `${where}: ${all}`).toEqual([])
      expect(measured.unreachable, `${where}: ${all}`).toEqual([])
      // Nor do they cover a reply's Steps button: it stays what the pointer finds at its centre.
      expect(measured.overSteps, `${where}: ${all}`).toEqual([])
      expect(measured.stepsReachable, `${where}: ${all}`).not.toBe(false)
      noSidewaysScroll(measured, where)
    }
    // The table reply's tools are the ones moved into its corner, beside its time: the case above covers.
    expect(evidence.hover.m4.inside, all).toBe(true)
    // And the wide replies with steps, with and without their time.
    for (const [id, time] of [['m8', false], ['m9', true]] as const) {
      expect(evidence.hover[id].inside, `${id}: ${all}`).toBe(true)
      expect(evidence.hover[id].stepsReachable, `${id}: ${all}`).toBe(true)
      expect(evidence.hover[id].hasTime, `${id}: ${all}`).toBe(time)
      // At its left in both, where it stays as wider steps open.
      expect(evidence.hover[id].stepsFrom, `${id}: ${all}`).toBeLessThan(20)
    }
    noSidewaysScroll(evidence.afterHover, 'after the pointer left')
    // Open while the pane narrows: the control shows the tools fit at the roomy width, then they move in.
    expect(evidence.roomy.width).toBeGreaterThan(evidence.narrowed.width)
    noSidewaysScroll(evidence.roomy, 'open, roomy')
    // Left where they were, they would stick out of the narrowed transcript.
    expect(evidence.roomy.over! + (evidence.roomy.clientWidth - evidence.narrowed.clientWidth), all).toBeGreaterThan(0)
    expect(evidence.narrowed.open, all).toBe(true)
    expect(evidence.narrowed.over, all).toBeLessThanOrEqual(0)
    noSidewaysScroll(evidence.narrowed, 'open while it narrowed')

    // Its steps open under its time, and there the tools and a step's Open are each what the pointer finds.
    expect(evidence.openedMeasured.inside, all).toBe(true)
    expect(evidence.openedSteps.under, all).toBe(true)
    expect(evidence.openedSteps.open, all).toEqual([true])
    expect(evidence.openedSteps.tools.length, all).toBeGreaterThan(0)
    expect(evidence.openedSteps.tools.every(Boolean), all).toBe(true)
    noSidewaysScroll(evidence.openedMeasured, 'steps open')

    // The reaction row and its full grid lie over the next messages, and every emoji in them is on top: what the pointer
    // finds at its centre is that emoji's button.
    for (const [where, hits] of [['reaction row', evidence.quickReactions], ['every emoji', evidence.allReactions]] as const) {
      expect(hits.total, `${where}: ${all}`).toBeGreaterThan(0)
      expect(hits.overLater, `${where}: ${all}`).toBeGreaterThan(0)
      expect(hits.misses, `${where}: ${all}`).toEqual([])
    }

    // An applet takes the whole reply width, narrow or roomy; a text bubble that fills its width keeps the gutter on its right.
    for (const [where, widths] of [['narrow', evidence.appletNarrow], ['roomy', evidence.appletRoomy]] as const) {
      expect(widths.applet, `applet, ${where}: ${all}`).toBeGreaterThanOrEqual(widths.reply - 1)
      expect(widths.bubble, `bubble, ${where}: ${all}`).toBeLessThanOrEqual(widths.reply * 0.86 + 1)
    }
    expect(evidence.appletRoomy.applet, all).toBeGreaterThan(evidence.appletNarrow.applet)
    // A reply with a wide table takes the whole width, so the table shows more columns before it scrolls sideways.
    expect(evidence.appletNarrow.table, `table, narrow: ${all}`).toBeGreaterThanOrEqual(evidence.appletNarrow.tableReply - 1)

    // A long status beside the typing dots (prose, or one long path), narrow and wide, at points across the shimmer's whole pass.
    expect(Object.keys(evidence.typing)).toHaveLength(4)
    // Above it, an answered ask's quiet line that names one long path wraps inside its own pill.
    for (const [where, { shown, shimmers, samples, notice }] of Object.entries(evidence.typing)) {
      expect(shown, `typing ${where}: ${all}`).toBe(true)
      // The shimmer runs (its band and the copy in it), so the samples hold it across the whole pass.
      expect(shimmers, `typing ${where}: ${all}`).toBe(2)
      expect(notice?.text, `notice ${where}: ${all}`).toContain('You let alpha run')
      expect(notice!.scrollWidth, `notice ${where}: ${all}`).toBeLessThanOrEqual(notice!.clientWidth)
      for (const measured of samples) noSidewaysScroll(measured, `typing ${where}`)
    }
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected bot chat fixture cleanup path')
    if (!process.env.MOUSSE_BOT_CHAT_WIDTH_KEEP) rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 90000)
