import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'

/**
 * A page of the in-app browser opening new windows, in real Chromium: a sized sign-in popup opens as a window over the
 * app, in the page's session, posts back to its opener and closes itself; a `target=_blank` link and a plain
 * `window.open(url)` each open an in-app tab, shown, and never a window; the page itself stays where it was. A page
 * with no tab to open beside loads the address in its own tab instead.
 */
it('opens a sign-in popup as a window that keeps its opener, and a page\'s new tabs as in-app tabs', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-window-open-'))
  let child: ChildProcess | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/browser-window-open/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_WINDOW_OPEN_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs')], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    const exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8'))

    // The link and the plain window.open: in-app tabs next to the page's, shown.
    expect(evidence.tabs).toEqual([
      { url: `${evidence.origin}/tab`, activate: true, fromGuest: true },
      { url: `${evidence.origin}/plain`, activate: true, fromGuest: true }
    ])
    // The sign-in popup: one window, over the app and centered on it, in the page's session.
    expect(evidence.windowsCreated).toBe(1)
    expect(evidence.popup).toMatchObject({ parentIsApp: true, sameSession: true })
    const { bounds, appBounds } = evidence.popup
    expect(Math.abs(bounds.x + bounds.width / 2 - (appBounds.x + appBounds.width / 2))).toBeLessThanOrEqual(2)
    expect(Math.abs(bounds.y + bounds.height / 2 - (appBounds.y + appBounds.height / 2))).toBeLessThanOrEqual(40)
    // It reached its opener and closed itself.
    expect(evidence.received).toEqual([{ from: 'popup', signedIn: true }])
    expect(evidence.openerSeesClosed).toBe(true)
    expect(evidence.openWindows).toBe(0)
    expect(evidence.guestUrl).toBe(`${evidence.origin}/`)
    // With no tab to open beside, the address loads in the page's own tab: no new tab, no window.
    expect(evidence.sameTab).toEqual({ url: `${evidence.origin}/plain`, tabsAfter: 2, windowsAfter: 1 })
    expect(evidence.prompts).toEqual(['popup', 'tab'])
    expect(evidence.external).toEqual(['https://shop.example/', 'https://shop.example/'])
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)
