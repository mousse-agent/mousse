/**
 * Theme CSS in a real Chromium window (#1142): hostile rules, each a way to load a URL (escaped, nested, through var(),
 * @property, @keyframes, @font-face, @import, image-set(), attribute selectors), go through the app's own
 * `applyThemeCss` and make no request at all, while the safe rules in the same CSS still apply. The control puts the
 * same CSS on the page unchecked and sees it reach the leak server, so a leak would show. While a decision (an
 * approval's buttons) or a guarded page is on screen, only the theme's CSS is off; its colors stay.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'
import { OFF_THE_DESKTOP } from '../support/offTheDesktop'

type Evidence = {
  theme: { requested: string[]; leakHits: string[]; dropped: number; measured: Record<string, string> }
  decision: Record<'before' | 'during' | 'after', { sidebar: string; token: string; buttonAfter: string; paused: boolean }>
  guarded: Record<'during' | 'decision' | 'after', { sidebar: string; token: string; buttonAfter: string; paused: boolean }>
  plain: { during: boolean; after: boolean; off: boolean }
  control: { requested: string[]; leakHits: string[] }
  pageErrors: string[]
}

it('applies the safe rules of a hostile theme and makes no request, pauses it while a decision is on screen, while the same CSS unchecked does load', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-theme-css-'))
  let child: ChildProcess | undefined
  let exited: Promise<number | null> | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/theme-css/entry.ts')], outfile: join(directory, 'entry.js'), bundle: true, platform: 'browser', format: 'iife', logLevel: 'silent' })
    await build({ entryPoints: [resolve('tests/fixtures/theme-css/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_THEME_CSS_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs'), ...OFF_THE_DESKTOP], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', bytes => { output = (output + bytes.toString()).slice(-32768) })
    exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as Evidence
    expect(evidence.pageErrors).toEqual([])

    // Through the theme: not one request, to the leak server or anywhere else.
    expect(evidence.theme.requested).toEqual([])
    expect(evidence.theme.leakHits).toEqual([])
    expect(evidence.theme.dropped).toBeGreaterThan(0)
    // The safe rules in the same CSS apply, including the safe half of a rule that also tried to load.
    expect(evidence.theme.measured).toMatchObject({
      sidebar: 'rgb(1, 2, 3)',
      mixedColor: 'rgb(7, 8, 9)',
      mixedImage: 'none',
      brokenWidth: '10px',
      afterBad: 'rgb(13, 14, 15)',
      inMedia: 'rgb(16, 17, 18)',
      keyframes: 'fine',
      nested: 'rgb(19, 20, 21)'
    })
    expect(evidence.theme.measured.keepData).toContain('data:image/svg+xml')
    // An unquoted data: address and #id are dropped, declaration by declaration: the rule's color stays.
    expect(evidence.theme.measured).toMatchObject({ unquotedDataColor: 'rgb(22, 23, 24)', unquotedDataImage: 'none', idUrlImage: 'none' })
    // Strings around an unquoted address do not hide it; an escaped quote stays inside a quoted address; a brace in an
    // unquoted url() leaves the next rule a rule of its own.
    expect(evidence.theme.measured).toMatchObject({ stringHiddenColor: 'rgb(25, 26, 27)', stringHiddenImage: 'none', braceColor: 'rgb(28, 29, 30)', braceImage: 'none', afterBraceColor: 'rgb(31, 32, 33)' })
    expect(evidence.theme.measured.escapedSvg).toContain('data:image/svg+xml')

    // While a person is asked to decide, the theme's own CSS is off, so it cannot relabel Approve as Deny; its colors
    // stay, and the theme as a whole never goes off.
    expect(evidence.decision.before).toMatchObject({ sidebar: 'rgb(1, 2, 3)', token: '#010203', paused: false })
    expect(evidence.decision.during).toMatchObject({ token: '#010203', buttonAfter: 'none', paused: false })
    expect(evidence.decision.during.sidebar).not.toBe('rgb(1, 2, 3)')
    expect(evidence.decision.after).toMatchObject({ sidebar: 'rgb(1, 2, 3)', token: '#010203', paused: false })
    // A guarded page (Settings, the Automations page, a bot's About panel) does the same, with or without a decision.
    expect(evidence.guarded.during).toMatchObject({ token: '#010203', paused: false })
    expect(evidence.guarded.during.sidebar).not.toBe('rgb(1, 2, 3)')
    expect(evidence.guarded.decision).toMatchObject({ token: '#010203', paused: false })
    expect(evidence.guarded.after).toMatchObject({ sidebar: 'rgb(1, 2, 3)', token: '#010203', paused: false })
    // Nothing marks the theme as off, a theme with nothing but a wallpaper included (its wallpaper stays).
    expect(evidence.plain).toEqual({ during: false, after: false, off: false })

    // The control: unchecked, the same CSS fetches from the leak server, by each of these routes.
    const reached = new Set(evidence.control.leakHits.map((hit) => hit.replace(/^\/leak/, '')))
    for (const route of ['/import.css', '/plain', '/escaped', '/var', '/image-set', '/font.woff2', '/property', '/keyframes', '/nested', '/media', '/shorthand', '/attr-a', '/mixed'])
      expect(reached.has(route), `${route} in ${[...reached].join(' ')}`).toBe(true)
    // And relative paths, quoted or not, reach the page's own server.
    for (const file of ['relative-unquoted.png', 'relative-quoted.png'])
      expect(evidence.control.requested.some((url) => url.endsWith(`/${file}`)), file).toBe(true)
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      await exited?.catch(() => undefined)
    }
    const resolvedDirectory = resolve(directory)
    const resolvedTemp = realpathSync(tmpdir())
    if (!resolvedDirectory.startsWith(resolvedTemp + '\\') && !resolvedDirectory.startsWith(resolvedTemp + '/')) throw new Error('Unexpected theme CSS fixture cleanup path')
    rmSync(resolvedDirectory, { recursive: true, force: true })
  }
}, 60000)
