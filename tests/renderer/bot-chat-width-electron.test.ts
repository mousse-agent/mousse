/**
 * A narrow bot chat in a real Chromium window, with the app's CSS: replies whose bubbles fill their width never give the
 * transcript a sideways scrollbar. The menu of a reply, opened with a real pointer on the arrow in its bubble, stays inside
 * the transcript, beside a bubble with room next to it, and each of its emoji and items (every emoji too) is what the
 * pointer finds; Tab, Enter and Escape reach it as well. A long status beside the typing dots, and the shimmer that crosses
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

type Measured = { width: number; scrollWidth: number; clientWidth: number; chatScrollWidth: number; chatClientWidth: number }
type AppletWidth = { reply: number; applet: number; bubble: number; tableReply: number; table: number }
type Menu = { buttons: number; inside: boolean; beside: boolean; missed: string[]; focused: boolean } | null
type Evidence = {
  hidden: Measured; pageErrors: string[]; rendererErrors: string[]
  menus: Record<string, { quick: Menu; all: Menu; measured: Measured }>
  keyboard: { focused: boolean; reached: (string | null)[]; opened: Menu; closed: Menu; after: string | null }
  openedSteps: { under: boolean; open: boolean[] }; openedMeasured: Measured; stepsFrom: number[]
  appletNarrow: AppletWidth; appletRoomy: AppletWidth
  typing: Record<string, { shown: boolean; shimmers: number; samples: Measured[]; notice: { text: string; scrollWidth: number; clientWidth: number } | null }>
}

it('keeps a narrow bot chat free of sideways scroll, opens each reply’s menu inside it by pointer and keyboard, with applets across the whole reply, and a long typing status inside it', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-bot-chat-width-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    // Some buttons are styled with Tailwind classes: compile them as the renderer build does.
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
    noSidewaysScroll(evidence.hidden, 'nothing open')
    // Six emoji and "+", then every emoji in their place; Reply, Copy and Read aloud under them.
    expect(Object.keys(evidence.menus)).toHaveLength(5)
    for (const [where, { quick, all: every, measured }] of Object.entries(evidence.menus)) {
      expect(quick, `${where}: ${all}`).toMatchObject({ buttons: 10, inside: true, missed: [], focused: true })
      expect(every, `${where}, every emoji: ${all}`).toMatchObject({ buttons: 43, inside: true, missed: [], focused: true })
      noSidewaysScroll(measured, where)
    }
    expect(evidence.menus['m5 at 1000']!.quick!.beside, all).toBe(true)
    expect(evidence.keyboard, all).toMatchObject({ focused: true, opened: { inside: true, focused: true }, closed: null, after: 'Message actions' })
    expect(evidence.keyboard.reached.at(-1), all).toBe('Message actions')
    // The time it worked is at its bubble's left, with and without its own time beside it, and stays there as wider steps open.
    for (const from of evidence.stepsFrom) expect(from, all).toBeLessThan(20)

    // A reply's steps open under its time, and there a step's Open is what the pointer finds.
    expect(evidence.openedSteps, all).toEqual({ under: true, open: [true] })
    noSidewaysScroll(evidence.openedMeasured, 'steps open')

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
