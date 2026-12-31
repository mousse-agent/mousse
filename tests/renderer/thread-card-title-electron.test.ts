/**
 * A private thread that archives itself, in a real Chromium window with the app's CSS: a thread link's hover card
 * shows the lock and the clock before the title, on the title's first line, and the title still wraps to three lines
 * at most. The Threads tab's card keeps them on its one line too, cut with an ellipsis.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { build as viteBuild } from 'vite'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

type Box = { top: number; bottom: number; left: number; right: number }
type Title = { lock: Box | null; clock: Box | null; text: Box | null; lines: number; clipped: { vertical: boolean; sideways: boolean } }
type Evidence = { cases: Record<string, { card: Title | null; row: Title | null }>; pageErrors: string[]; rendererErrors: string[] }

/** The lock, then the clock, then the text, all on the text's first line, a small gap apart. */
function expectIconsInline(title: Title | null, where: string) {
  expect(title, where).not.toBeNull()
  const { lock, clock, text } = title!
  expect(lock && clock && text, where).toBeTruthy()
  const middle = (part: Box) => (part.top + part.bottom) / 2
  for (const icon of [lock!, clock!]) {
    expect(middle(icon), where).toBeGreaterThan(text!.top)
    expect(middle(icon), where).toBeLessThan(text!.bottom)
    expect(Math.abs(middle(icon) - middle(text!)), where).toBeLessThanOrEqual(2)
  }
  for (const [before, after] of [[lock!, clock!], [clock!, text!]] as const) {
    expect(after.left - before.right, where).toBeGreaterThanOrEqual(2)
    expect(after.left - before.right, where).toBeLessThanOrEqual(8)
  }
}

it('shows a private, expiring thread\'s lock and clock before its title on one line, in a link\'s card and a Threads tab card', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-thread-card-title-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    // The title's layout is app CSS: compile it as the renderer build does.
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/thread-card-title/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/thread-card-title/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/thread-card-title/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_THREAD_CARD_TITLE_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const result = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    expect(result.pageErrors).toEqual([])
    const { long, short, provisional } = result.cases
    // A link's card: a title long enough for more lines shows three and cuts the rest; a short one is one line.
    expectIconsInline(long!.card, `long: ${JSON.stringify(long)}`)
    expect(long!.card!.lines, JSON.stringify(long)).toBe(3)
    expect(long!.card!.clipped.vertical, JSON.stringify(long)).toBe(true)
    expectIconsInline(short!.card, `short: ${JSON.stringify(short)}`)
    expect(short!.card!.lines, JSON.stringify(short)).toBe(1)
    // A title the model still works on is its own (dimmed) span: it stays on the icons' line too.
    expectIconsInline(provisional!.card, `provisional: ${JSON.stringify(provisional)}`)
    expect(provisional!.card!.lines, JSON.stringify(provisional)).toBe(1)
    // A Threads tab card keeps its title to one line, the icons first, cut with an ellipsis.
    expectIconsInline(long!.row, `row: ${JSON.stringify(long!.row)}`)
    expect(long!.row!.lines, JSON.stringify(long!.row)).toBe(1)
    expect(long!.row!.clipped.sideways, JSON.stringify(long!.row)).toBe(true)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected thread card title fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 90000)
