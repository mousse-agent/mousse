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

type View = { rowsInView: number; reserve: number; live: number | null; clientHeight: number; windowed: boolean; promptFolded: boolean; promptInNote: boolean }
type ShortStage = { bottom: number | null; top: number | null; width: number | null; distEnd: number; unfilled: boolean }
type Reopened = { left: number; windowed: boolean; samples: { top: number | null; distEnd: number }[] }
type Evidence = { opens: Record<string, View[]>; reopened: Record<'windowed' | 'short' | 'loading' | 'strict' | 'strictShort', Reopened>; newestPart: View[]; newestPartOpening: View[]; longPrompt: View[]; subagent: View[]; panelOpenClose: View[]; panelOpenCloseQueued: View[]; subagentPanelResize: View[]; shortEarlier: { initial: ShortStage; afterMid: ShortStage; afterFull: ShortStage; plainShort: ShortStage }; pageErrors: string[]; rendererErrors: string[] }

it('shows the end of a running thread when it opens, never a blank view', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-thread-open-blank-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    // The list's layout is app CSS and Tailwind utilities: compile them as the renderer build does.
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/thread-open-blank/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/thread-open-blank/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/thread-open-blank/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_THREAD_OPEN_BLANK_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const result = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    for (const samples of Object.values(result.opens)) expect(samples[0]!.windowed).toBe(true)
    expect(result.longPrompt.at(-1)?.promptFolded).toBe(true)
    expect(result.subagent.at(-1)?.promptInNote).toBe(true)
    for (const [name, samples] of Object.entries({ ...result.opens, newestPart: result.newestPart, newestPartOpening: result.newestPartOpening, longPrompt: result.longPrompt, subagent: result.subagent, subagentPanelResize: result.subagentPanelResize, panelOpenClose: result.panelOpenClose, panelOpenCloseQueued: result.panelOpenCloseQueued })) {
      // Every frame after the first paint: the reply in progress is on screen, near the bottom, and no empty space
      // stands in for the content.
      for (const sample of samples.slice(1)) {
        const where = `${name}: ${JSON.stringify(sample)}`
        expect(sample.rowsInView, where).toBeGreaterThan(0)
        expect(sample.live, where).not.toBeNull()
        expect(sample.live!, where).toBeGreaterThan(0)
        expect(sample.live!, where).toBeLessThanOrEqual(sample.clientHeight)
        expect(sample.reserve, where).toBe(0)
      }
    }
    // A thread read up in its history reopens with the turn that was at the top of the view at the same place, from
    // the first frame on: never at its end first, and not moved by its rows mounting.
    expect(result.reopened.windowed.windowed).toBe(true)
    expect(result.reopened.short.windowed).toBe(false)
    for (const [name, run] of Object.entries(result.reopened)) {
      const where = `${name}: ${JSON.stringify(run)}`
      expect(run.samples[0]!.distEnd, where).toBeGreaterThan(200)
      for (const sample of run.samples) {
        expect(sample.top, where).not.toBeNull()
        expect(Math.abs(sample.top! - run.left), where).toBeLessThanOrEqual(2)
      }
    }
    // A short first page with earlier messages opens anchored to the bottom so prepended pages fill above without jumping.
    const { initial, afterMid, afterFull, plainShort } = result.shortEarlier
    const shortInfo = JSON.stringify(result.shortEarlier)
    expect(initial.unfilled, shortInfo).toBe(true)
    expect(Math.abs(afterMid.bottom! - initial.bottom!), shortInfo).toBeLessThanOrEqual(2)
    expect(Math.abs(afterFull.bottom! - initial.bottom!), shortInfo).toBeLessThanOrEqual(2)
    expect(afterFull.distEnd, shortInfo).toBeLessThanOrEqual(2)
    expect(initial.width, shortInfo).toBe(plainShort.width)
    // A short thread with no earlier messages still opens at the top.
    expect(plainShort.top!, shortInfo).toBeLessThan(120)
    expect(result.pageErrors).toEqual([])
    expect(result.rendererErrors).toEqual([])
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected thread open fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 90000)
