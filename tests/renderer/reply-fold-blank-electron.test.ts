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

type View = { blank: number; reserve: number; scrollTop: number; distEnd: number; following: boolean; readTop: number | null }
type Run = { scenario: { at: 'end' | 'near' | 'far'; change: string; earlier: boolean }; before: View; samples: View[] }
type PillRun = { scenario: { from: number; to: number; up: number; leavesAt?: number; returnsAt?: number }; atStart: View; before: View; settled: View; after: View }
type Evidence = { runs: Run[]; pillRuns: PillRun[]; pageErrors: string[]; rendererErrors: string[] }

it('keeps a reply in view while it arrives and folds, never a blank transcript, and follows it for a reader the pill brings back to the end', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-reply-fold-blank-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/reply-fold-blank/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/reply-fold-blank/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/reply-fold-blank/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_REPLY_FOLD_BLANK_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const result = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    expect(result.runs.length).toBe(14)
    for (const run of result.runs) {
      const where = `${JSON.stringify(run.scenario)}: ${JSON.stringify(run.samples.map(({ blank, reserve, distEnd, readTop }) => ({ blank, reserve, distEnd, readTop })))}`
      expect(run.samples.length, where).toBeGreaterThan(30)
      // Every frame after the change: rows fill the transcript's view, never a stretch of empty space taller than a
      // gap between rows.
      for (const sample of run.samples) expect(sample.blank, where).toBeLessThanOrEqual(64)
      const last = run.samples.at(-1)!
      if (run.scenario.at === 'end') {
        // A reader at the end stays on it.
        expect(last.following, where).toBe(true)
        expect(last.distEnd, where).toBeLessThanOrEqual(1)
      } else {
        // A reader up in the thread is not moved: the turn they read stays where it was, from the first frame on.
        expect(last.following, where).toBe(false)
        expect(run.before.readTop, where).not.toBeNull()
        for (const sample of run.samples) expect(Math.abs(sample.readTop! - run.before.readTop!), where).toBeLessThanOrEqual(2)
      }
    }
    expect(result.pillRuns.length).toBe(7)
    for (const run of result.pillRuns) {
      const where = JSON.stringify(run)
      expect(run.atStart.reserve, where).toBe(run.scenario.from)
      expect(run.before.following, where).toBe(run.scenario.leavesAt !== undefined)
      expect(run.settled.reserve, where).toBe(run.scenario.to)
      if (run.scenario.returnsAt === undefined && run.scenario.up > run.scenario.from) {
        // Further up than the room that closed: the reader is not moved, and the reply goes on below them.
        expect(run.after.following, where).toBe(false)
        expect(run.after.scrollTop, where).toBe(run.before.scrollTop)
      } else {
        // On the end, by the room closing or their own scroll: they follow the reply as it goes on.
        for (const at of [run.settled, run.after]) {
          expect(at.following, where).toBe(true)
          expect(at.distEnd, where).toBeLessThanOrEqual(1)
        }
      }
    }
    expect(result.pageErrors).toEqual([])
    expect(result.rendererErrors).toEqual([])
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected reply fold fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 120000)
