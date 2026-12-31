/** The window opens at the zoom it was last left at, from its first script on, though its page has a new address at each start. */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { OFF_THE_DESKTOP } from './support/offTheDesktop'

it('keeps the zoom of the keys, the menu and a reset when the app starts from another folder or the page loads again, and not a browser page\'s', async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-window-zoom-')))
  try {
    await build({ entryPoints: [resolve('tests/fixtures/window-zoom/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    await build({ entryPoints: [resolve('src/preload/index.ts')], outfile: join(directory, 'preload.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_WINDOW_ZOOM_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    const run = spawnSync(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { env, encoding: 'utf8', timeout: 30000 })
    expect(run.status, run.stdout + run.stderr).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Record<string, number[]> & { browserLevel: number; busy: number }
    // Each step of half a level is a factor of √1.2; relative to the screen's own pixel ratio.
    const zooms = (key: string) => evidence[key]!.map((ratio) => Number((ratio / evidence.start![0]!).toFixed(3)))
    expect({ keyAndMenu: zooms('afterKeyAndMenu'), reload: zooms('afterReload'), crash: zooms('afterCrash'), browserPage: zooms('afterBrowserPage'), reset: zooms('afterReset') })
      .toEqual({ keyAndMenu: [1.2, 1.2], reload: [1.2, 1.2], crash: [1.2, 1.2], browserPage: [1.2, 1.2], reset: [1, 1] })
    expect(evidence.browserLevel).toBe(-0.5)
    expect(evidence.busy).toBe(6)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 60000)
