import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { appBuild } from './support/build'

/**
 * The main window parses its whole entry chunk, and the chunks it shares with the renderer's other entries (React for
 * the pill page, for one), before the first paint; the budget covers them together. Pages and panels that are not on that
 * paint load as their own chunks (src/renderer/lib/lazySurfaces.tsx); an eager import of one of them, or of a
 * heavy library, pulls it back in. The budget sits about 10% above the entry's size when it was set (4.04 MB,
 * down from 7.31 MB): raise it only for something the first paint needs.
 *
 * It checks a production build of the current sources, made in the shared test build cache (support/build.ts).
 */
const ENTRY_BUDGET_BYTES = 4_500_000

let renderer: string
beforeAll(async () => {
  renderer = join(await appBuild(), 'renderer')
}, 5 * 60_000)

/** The chunks a page's HTML starts: its module script, then the chunks it preloads. */
function pageChunks(page: string): { entry: string; preloaded: string[] } {
  const html = readFileSync(join(renderer, page), 'utf8')
  const scripts = [...html.matchAll(/<script type="module"[^>]*src="\.\/([^"]+\.js)"/g)].map((match) => match[1])
  expect(scripts, page).toHaveLength(1)
  const preloaded = [...html.matchAll(/<link rel="modulepreload"[^>]*href="\.\/([^"]+\.js)"/g)].map((match) => match[1])
  return { entry: scripts[0], preloaded }
}

/** Every chunk `chunk` loads before it runs: its static imports, and theirs. Dynamic `import()`s are left out. */
function staticClosure(chunk: string, seen = new Set<string>()): Set<string> {
  if (seen.has(chunk)) return seen
  seen.add(chunk)
  const code = readFileSync(join(renderer, chunk), 'utf8')
  for (const [, file] of code.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)) staticClosure(`assets/${file}`, seen)
  return seen
}

it('keeps what the main window loads before its first paint within the budget', () => {
  const { entry, preloaded } = pageChunks('index.html')
  const size = [entry, ...preloaded].reduce((sum, chunk) => sum + statSync(join(renderer, chunk)).size, 0)
  expect(size, `${entry} and the ${preloaded.length} chunks it preloads are ${(size / 1e6).toFixed(2)} MB; the budget is ${ENTRY_BUDGET_BYTES / 1e6} MB`).toBeLessThanOrEqual(ENTRY_BUDGET_BYTES)

  // A chunk preloaded beside the entry is code the main window shares with another entry of the renderer build: the
  // other pages (pill.html) and the voice core emitted on its own (electron.vite.config.ts). Rollup splits such code
  // out of both. Anything else preloaded is a page, panel or library pulled into the startup path.
  const otherEntries = [
    ...readdirSync(renderer).filter((file) => file.endsWith('.html') && file !== 'index.html').map((page) => pageChunks(page).entry),
    ...readdirSync(join(renderer, 'assets')).filter((file) => /^VoiceSession-[^.]+\.js$/.test(file)).map((file) => `assets/${file}`)
  ]
  const shared = new Set(otherEntries.flatMap((other) => [...staticClosure(other)]))
  expect(preloaded.filter((chunk) => !shared.has(chunk)), 'preloaded chunks no other entry shares').toEqual([])
})

it('ships the split-out surfaces as chunks of their own', () => {
  const assets = readdirSync(join(renderer, 'assets'))
  const chunks = assets.filter((file) => file.endsWith('.js'))
  for (const name of ['SettingsPage', 'AutomationsPage', 'SubscriptionUsagePage', 'ChatWorkspace', 'FilesPanel',
    'ProjectTerminalPanel', 'BrowserPanel', 'ChangesPanel', 'PullRequestPanel', 'DocumentPanel', 'edit-diff']) {
    expect(chunks.some((file) => file.startsWith(`${name}-`)), name).toBe(true)
  }
  // Styles stay in the one stylesheet loaded at startup.
  expect(assets.filter((file) => file.endsWith('.css'))).toHaveLength(1)
})
