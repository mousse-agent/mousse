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

type Box = { left: number; top: number; right: number; bottom: number }
type Measured = {
  island: Box | null
  notices: { box: Box; text: string }[]
  composer: Box
  islandNotice: string | null
  islandText: string
  tryNow: Box | null
  noticeText: { width: number; scroll: number } | null
}

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

it('the background work island carries its paused subagents\' notice, and never covers another notice or the composer', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-island-notice-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    // The placement is app CSS: compile it as the renderer build does.
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/island-notice/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/island-notice/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/island-notice/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_ISLAND_NOTICE_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const result = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as { cases: Record<string, Measured>; pageErrors: string[]; rendererErrors: string[] }
    expect(result.pageErrors).toEqual([])
    expect(Object.keys(result.cases)).toHaveLength(8)
    for (const [name, at] of Object.entries(result.cases)) {
      const where = `${name}: ${JSON.stringify(at)}`
      const island = at.island!
      expect(island, where).not.toBeNull()
      // Never on the composer, nor on any notice row.
      expect(island.bottom, where).toBeLessThanOrEqual(at.composer.top)
      for (const notice of at.notices) expect(overlaps(island, notice.box), where).toBe(false)
      // Inside the window at every width.
      expect(island.left, where).toBeGreaterThanOrEqual(0)
      expect(island.right, where).toBeLessThanOrEqual(Number(name.split('-').at(-1)))
      // The paused subagents' notice is said once: on the island, never on a row of its own.
      for (const notice of at.notices) expect(notice.text, where).not.toMatch(/usage limit|still limited/i)
      if (name.startsWith('working')) {
        expect(at.islandNotice, where).toBeNull()
        expect(at.notices, where).toHaveLength(1)
        continue
      }
      expect(at.islandNotice, where).toBe('warning')
      expect(at.islandText, where).toMatch(/Hit a usage limit · resumes /)
      expect(at.tryNow, where).not.toBeNull()
      expect(at.tryNow!.right, where).toBeLessThanOrEqual(island.right)
      if (name.startsWith('paused-and-notice')) expect(at.notices, where).toHaveLength(1)
      if (name.startsWith('several')) expect(at.islandText, where).toMatch(/^2 subagents/)
      // At a wide window the whole notice fits beside the name.
      if (name === 'paused-900') expect(at.noticeText!.scroll, where).toBeLessThanOrEqual(Math.ceil(at.noticeText!.width))
    }
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected island notice fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 90000)
