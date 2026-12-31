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

type Cell = { className: string; text: string; width: number; lines: number; widestWord: number; brokenWords: boolean }
type Measured = { wrap: number; content: number; cells: Cell[] }

/** `an-md-td-long`'s min-width: 12rem at the app's 16px root size. */
const LONG_CELL_MIN = 192

it('wraps long paths, links and inline code inside a reply\'s table cells, in the main column and the side panel, and scrolls only when they cannot fit', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-table-wrap-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    // Table layout is app CSS over Streamdown's Tailwind classes: compile them as the renderer build does.
    await viteBuild({ configFile: false, logLevel: 'silent', root: resolve('src/renderer'), plugins: [tailwindcss()], build: { outDir: join(directory, 'css'), emptyOutDir: true, cssCodeSplit: false, assetsInlineLimit: Number.MAX_SAFE_INTEGER, lib: { entry: resolve('tests/fixtures/table-wrap/styles.ts'), formats: ['es'], fileName: 'styles' } } })
    await build({ entryPoints: [resolve('tests/fixtures/table-wrap/entry.tsx')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', logLevel: 'silent', loader: { '.svg': 'dataurl', '.png': 'dataurl', '.jpg': 'dataurl', '.webp': 'dataurl', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' }, define: { 'process.env.NODE_ENV': '"development"' } })
    await build({ entryPoints: [resolve('tests/fixtures/table-wrap/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_TABLE_WRAP_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const result = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as { cases: Record<string, Measured>; pageErrors: string[] }
    expect(result.pageErrors).toEqual([])

    // The tables fit: no sideways scroll, so each long path, link and inline code wrapped inside its cell.
    for (const name of ['unbroken', 'panel']) {
      const table = result.cases[name]!
      const where = `${name}: ${JSON.stringify(table)}`
      expect(table.content, where).toBeLessThanOrEqual(table.wrap + 1)
      const columns = name === 'unbroken' ? 4 : 2
      const column = (index: number) => table.cells.filter((_, cell) => cell % columns === index)
      // A short cell stays on one line.
      for (const cell of column(0)) expect(cell.lines, where).toBe(1)
      for (const cell of table.cells.filter((cell) => cell.className.includes('an-md-td-long') && !cell.text.includes(' '))) {
        expect(cell.lines, where).toBeGreaterThan(1)
        // A long cell keeps a readable width.
        expect(cell.width, where).toBeGreaterThanOrEqual(LONG_CELL_MIN - 1)
      }
      // Ordinary words are never cut: each lies on one line.
      if (name === 'unbroken') for (const cell of column(3)) expect(cell.brokenWords, where).toBe(false)
    }

    // Many short columns can't fit even after wrapping: that table still scrolls sideways, its cells on one line.
    const many = result.cases.many!
    expect(many.content, JSON.stringify(many)).toBeGreaterThan(many.wrap)
    for (const cell of many.cells) expect(cell.lines, JSON.stringify(many)).toBe(1)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected table wrap fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 60000)
