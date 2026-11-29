import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, expect, it } from 'vitest'
import { appBuild } from './support/build'

/**
 * The main window parses its whole entry chunk, and every chunk the entry statically imports, before the first paint;
 * the budget covers them together. Those other chunks hold code the main window shares with the renderer's other
 * entries (React with the pill page, for one), which Rollup splits out of both. Pages and panels that are not on that
 * paint load as their own chunks (src/renderer/lib/lazySurfaces.tsx); an eager import of one of them, or of a heavy
 * library, pulls it back in. The budget sits about 10% above the entry's size when it was set (4.04 MB, down from
 * 7.31 MB): raise it only for something the first paint needs.
 *
 * It checks a production build of the current sources, made in the shared test build cache (support/build.ts).
 */
const ENTRY_BUDGET_BYTES = 4_500_000

let renderer: string
beforeAll(async () => {
  renderer = join(await appBuild(), 'renderer')
}, 5 * 60_000)

/** The chunks `chunk` imports: statically (`import … from "./x.js"`, `import "./x.js"`) and lazily (`import("./x.js")`). */
function imports(chunk: string): { eager: string[]; lazy: string[] } {
  const code = readFileSync(join(renderer, chunk), 'utf8')
  return {
    eager: [...code.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)].map((match) => `assets/${match[1]}`),
    lazy: [...code.matchAll(/import\(\s*"\.\/([^"]+\.js)"\s*\)/g)].map((match) => `assets/${match[1]}`)
  }
}

/**
 * What the main window loads before its first paint: its module script, every chunk the page preloads, and everything
 * those statically import. Also every chunk the window can load later, through `import()` from any chunk it reaches.
 */
function startup(): { chunks: Set<string>; lazy: Set<string> } {
  const html = readFileSync(join(renderer, 'index.html'), 'utf8')
  const scripts = [...html.matchAll(/<script\b[^>]*\btype="module"[^>]*>/g)].map((tag) => /\bsrc="\.\/([^"]+\.js)"/.exec(tag[0])?.[1])
  expect(scripts).toHaveLength(1)
  expect(scripts[0]).toBeDefined()
  const preloaded = [...html.matchAll(/<link\b[^>]*>/g)]
    .filter((tag) => /\brel="modulepreload"/.test(tag[0]))
    .map((tag) => /\bhref="\.\/([^"]+\.js)"/.exec(tag[0])?.[1])
  expect(preloaded.every(Boolean), 'every preload names a chunk of the build').toBe(true)
  const chunks = new Set<string>()
  const eager = (chunk: string): void => {
    if (chunks.has(chunk)) return
    chunks.add(chunk)
    for (const next of imports(chunk).eager) eager(next)
  }
  for (const chunk of [scripts[0]!, ...(preloaded as string[])]) eager(chunk)
  // Everything reachable at all, lazily or not, and what each of those chunks loads with `import()`.
  const lazy = new Set<string>()
  const reached = new Set<string>()
  const reach = (chunk: string): void => {
    if (reached.has(chunk)) return
    reached.add(chunk)
    const { eager: next, lazy: later } = imports(chunk)
    for (const target of later) lazy.add(target)
    for (const target of [...next, ...later]) reach(target)
  }
  for (const chunk of chunks) reach(chunk)
  return { chunks, lazy }
}

it('keeps what the main window loads before its first paint within the budget', () => {
  const { chunks, lazy } = startup()
  const size = [...chunks].reduce((sum, chunk) => sum + statSync(join(renderer, chunk)).size, 0)
  expect(size, `${[...chunks].join(', ')} are ${(size / 1e6).toFixed(2)} MB; the budget is ${ENTRY_BUDGET_BYTES / 1e6} MB`).toBeLessThanOrEqual(ENTRY_BUDGET_BYTES)
  // Nothing the main window loads lazily is already loaded at startup: a page, panel or library that another entry
  // (the pill page, the voice core) imports eagerly lands in a chunk both share, and the main window would load it
  // before the first paint.
  expect([...lazy].filter((chunk) => chunks.has(chunk)), 'lazily loaded chunks already loaded at startup').toEqual([])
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
