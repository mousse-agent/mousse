/**
 * `.asar` files in a worktree, in Electron as Node, which is what the service runs in. There `node:fs` shows such a file
 * as a folder: a trim of a `node_modules` with Electron in it stopped at its `default_app.asar` for good, and a save would
 * have held what is inside a tracked or untracked archive instead of the file. In plain Node none of that shows.
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'
import { build } from 'esbuild'
import { expect, test } from 'vitest'

test('a worktree with .asar files is measured, trimmed, saved, deleted and brought back whole in Electron', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-asar-')))
  try {
    const entry = join(root, 'entry.mjs')
    await build({ entryPoints: [join(import.meta.dirname, 'fixtures', 'asar-worktree', 'entry.ts')], outfile: entry, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent', banner: { js: "import { createRequire as fixtureRequire } from 'node:module'; const require = fixtureRequire(import.meta.url);" } })
    const printed = execFileSync(electron as unknown as string, [entry, root], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', MOUSSE_HOME: join(root, 'home') }, encoding: 'utf8', timeout: 60_000 })
    expect(JSON.parse(printed.trim().split('\n').at(-1)!)).toEqual({
      measured: 1, trimmed: { left: [], pending: 0, sameContent: true }, swept: 'saved', removed: true, back: [true, true], status: '?? packed/untracked.asar'
    })
  } finally { rmSync(root, { recursive: true, force: true }) }
}, 90_000)
