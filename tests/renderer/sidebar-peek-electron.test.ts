/**
 * The closed sidebar's hover peek in a real Chromium window, with the app's CSS: it opens flush against the rail, and
 * its edge strip starts there too. Both sit inside .app-workspace, which is positioned (for the Browser panel) and
 * already starts at the rail's right edge, so an offset of the rail's width once left a rail-wide gap of chat between them.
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

type Rect = { left: number; right: number; top: number; bottom: number }
type Evidence = { rail: Rect; trigger: Rect; pane: Rect; sidebar: Rect; besideRail: string | null; rendererErrors: string[] }

it('opens the hover peek flush against the rail, with its edge strip there too', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-sidebar-peek-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/sidebar-peek/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/sidebar-peek/entry.ts')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', logLevel: 'silent' })
    await build({ entryPoints: [resolve('tests/fixtures/sidebar-peek/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_SIDEBAR_PEEK_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    const all = JSON.stringify(evidence)
    expect(evidence.rail.right, all).toBeGreaterThan(0)
    expect(evidence.pane.left, all).toBe(evidence.rail.right)
    expect(evidence.sidebar.left, all).toBe(evidence.rail.right)
    expect(evidence.trigger.left, all).toBe(evidence.rail.right)
    expect(evidence.pane.right - evidence.pane.left, all).toBe(280)
    expect(evidence.besideRail, all).toContain('sliding-threads-pane--overlay')
    expect(evidence.rendererErrors).toEqual([])
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected sidebar peek fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 60000)
