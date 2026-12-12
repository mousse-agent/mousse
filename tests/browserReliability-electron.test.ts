/**
 * The in-app browser's reliability in a real Electron webview of a hidden window, against a local site on 127.0.0.1 at
 * a random port (`electron-reliability-main.ts`, `site/reliability.html`). Its session is readied as the app readies a
 * profile's, with the built browser preload.
 * - identity: the site gets Chrome's reduced User-Agent and Sec-CH-UA headers that name the same Chrome, and the page
 *   reads the same User-Agent; a passkey request with nothing to answer it ends by its deadline;
 * - a hidden tab still paints: an agent's screenshot and the chat's thumbnail show the page's colours, not a blank;
 * - typing non-ASCII text, newlines and long text lands exactly, and a click hits its button;
 * - a second run is refused the tab while the first drives it, and gets the same tab once the first closed;
 * - the debugger detached under the session: the same session attaches it again and its next steps work;
 * - a cross-site navigation, and a renderer crash then reload: the same session's next steps work (Electron keeps the
 *   debugger across both, so these do not show a re-attach);
 * - a tab the person takes back ends the session that drove it.
 *
 * The rest of the overhaul's behaviour has its own files: loaded tabs and their limit (`renderer/loadedBrowserTabs`),
 * dense pages, selects, checkboxes and clicks (`attachedPageReading-electron`), pop-up routing
 * (`browser-window-open-electron`), the shared tab list (`bots/botTabs`, `renderer/botSharedTabs`), file choosers
 * (`attachedFileChooser-electron`), and no background browser while the window is alive (`bots/botTabs`).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import { chromeClientHintHeaders, reducedChromeUserAgent } from '../src/shared/browser/chromeIdentity'
import { PASSKEY_REQUEST_DEADLINE_MS } from '../src/shared/browser/passkeyCapabilities'
import { makeAttachedTempRoot, removeOwnedTempRoot } from './fixtures/agent-platform/electron-attached-browser/ownedTemp'

interface Failure { code?: string; message?: string }
type Rgb = [number, number, number]
interface Evidence {
  passed?: boolean
  error?: string
  identity?: { chromeVersion: string; platform: string; userAgent: string | null; secChUa: string | null; secChUaMobile: string | null; secChUaPlatform: string | null; navigatorUserAgent: string }
  passkey?: { outcome?: string; elapsed?: number }
  windowVisible?: boolean
  guestOffscreen?: boolean
  screenshot?: { error: Failure | null; png?: string; width?: number; red?: Rgb; blue?: Rgb }
  thumbnail?: { width: number; red: Rgb; blue: Rgb } | null
  typing?: {
    title: { error: Failure | null; exact: boolean }
    multiLine: { error: Failure | null; exact: boolean }
    long: { error: Failure | null; exact: boolean; length: number; expected: number }
    click: { error: Failure | null; saved: string }
  }
  secondRun?: { whileFirst: Failure | null; afterFirst: Failure | null; sameTab: boolean }
  reattach?: {
    detachedWas: boolean
    observe: Failure | null
    fill?: { error: Failure | null; value: string }
    attachedAgain: boolean
    crossSiteOpen: Failure | null
    crossSiteDetached: boolean
    crossSiteSameSession: boolean
    crossSite?: { error: Failure | null; url: string; value: string }
    crashReason: string
    crashDetached: boolean
    crashObserve: Failure | null
    crashSameSession: boolean
    crashFill?: { error: Failure | null; value: string }
  }
  takenBack?: Failure | null
}

let evidence: Evidence = {}
let root = ''

beforeAll(async () => {
  root = makeAttachedTempRoot()
  const fixtureDir = dirname(fileURLToPath(new URL('./fixtures/agent-platform/electron-attached-browser/electron-reliability-main.ts', import.meta.url)))
  const buildDir = resolve(root, 'build')
  const evidencePath = resolve(root, 'evidence.json')
  for (const dir of [buildDir, resolve(root, 'artifacts'), resolve(root, 'electron-user-data')]) mkdirSync(dir, { recursive: true })
  const preload = resolve(buildDir, 'browserGuest.cjs')
  await build({ entryPoints: [resolve(fixtureDir, '../../../../src/preload/browserGuest.ts')], outfile: preload, bundle: true, platform: 'node', format: 'cjs', logLevel: 'warning', external: ['electron'] })
  await build({
    bundle: true,
    platform: 'node',
    format: 'esm',
    sourcemap: false,
    logLevel: 'warning',
    packages: 'external',
    banner: {
      js: "import { fileURLToPath as __fixtureFileURLToPath } from 'node:url'; import { dirname as __fixtureDirname } from 'node:path'; const __filename = __fixtureFileURLToPath(import.meta.url); const __dirname = __fixtureDirname(__filename);"
    },
    entryPoints: [resolve(fixtureDir, 'electron-reliability-main.ts')],
    outfile: resolve(buildDir, 'main.mjs'),
    external: ['electron']
  })
  const env = {
    ...process.env,
    MOUSSE_ATTACHED_EVIDENCE: evidencePath,
    MOUSSE_ATTACHED_ARTIFACTS: resolve(root, 'artifacts'),
    MOUSSE_ATTACHED_USER_DATA: resolve(root, 'electron-user-data'),
    MOUSSE_ATTACHED_HOST_HTML: resolve(fixtureDir, 'host.html'),
    MOUSSE_ATTACHED_PAGE_HTML: resolve(fixtureDir, 'site', 'reliability.html'),
    MOUSSE_ATTACHED_PRELOAD: preload
  }
  delete env.ELECTRON_RUN_AS_NODE
  const stderr: string[] = []
  const args = [...(process.platform === 'linux' ? ['--ozone-platform=headless', '--ozone-override-screen-size=1280,900'] : []), resolve(buildDir, 'main.mjs')]
  const code = await new Promise<number>((resolveExit, reject) => {
    const child = spawn(electron as unknown as string, args, {
      cwd: resolve(fixtureDir, '../../../..'),
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
    child.once('error', reject)
    child.once('exit', (exitCode) => resolveExit(exitCode ?? 1))
  })
  if (!existsSync(evidencePath)) throw new Error(`electron fixture produced no evidence (exit ${code}): ${stderr.join('').slice(-4000)}`)
  evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as Evidence
  if (!evidence.passed) throw new Error(`electron fixture failed: ${evidence.error}`)
}, 150_000)

afterAll(() => { if (root) removeOwnedTempRoot(root) })

/** A colour close to `expected`: a picture's encoding moves each channel a little. */
const near = (actual: Rgb | undefined, expected: Rgb) => !!actual && actual.every((value, index) => Math.abs(value - expected[index]!) <= 40)
const RED: Rgb = [220, 20, 20]
const BLUE: Rgb = [20, 40, 220]

describe('what sites see of the in-app browser', () => {
  it('sends Chrome\'s reduced User-Agent, and Sec-CH-UA headers that name the same Chrome', () => {
    const identity = evidence.identity!
    const expected = reducedChromeUserAgent(identity.chromeVersion, identity.platform)!
    const hints = chromeClientHintHeaders(identity.chromeVersion, identity.platform)!
    expect(identity.userAgent).toBe(expected)
    expect(identity.navigatorUserAgent).toBe(expected)
    expect(identity.userAgent).not.toMatch(/Electron|Mousse/)
    expect(identity.secChUa).toBe(hints['Sec-CH-UA'])
    expect(identity.secChUaMobile).toBe(hints['Sec-CH-UA-Mobile'])
    expect(identity.secChUaPlatform).toBe(hints['Sec-CH-UA-Platform'])
    // The brand's major version is the User-Agent's.
    const major = /Chrome\/(\d+)\./.exec(expected)![1]
    expect(identity.secChUa).toContain(`"Chromium";v="${major}"`)
  })

  it.skipIf(process.platform === 'win32')('ends a passkey request nothing can answer by its deadline, as a declined one', () => {
    expect(evidence.passkey?.outcome).toBe('NotAllowedError')
    // It waited for the deadline (nothing answered it sooner), and no longer.
    expect(evidence.passkey?.elapsed).toBeGreaterThanOrEqual(PASSKEY_REQUEST_DEADLINE_MS - 500)
    expect(evidence.passkey?.elapsed).toBeLessThanOrEqual(PASSKEY_REQUEST_DEADLINE_MS + 3_000)
  })
})

describe('a tab out of sight', () => {
  it('is pictured with its page for an agent\'s screenshot and the chat\'s thumbnail', () => {
    expect(evidence.windowVisible).toBe(false)
    expect(evidence.guestOffscreen).toBe(false)
    expect(evidence.screenshot?.error).toBeNull()
    expect(evidence.screenshot?.png).toBe('89504e470d0a1a0a')
    expect(near(evidence.screenshot?.red, RED), JSON.stringify(evidence.screenshot)).toBe(true)
    expect(near(evidence.screenshot?.blue, BLUE), JSON.stringify(evidence.screenshot)).toBe(true)
    expect(evidence.thumbnail).not.toBeNull()
    expect(near(evidence.thumbnail?.red, RED), JSON.stringify(evidence.thumbnail)).toBe(true)
    expect(near(evidence.thumbnail?.blue, BLUE), JSON.stringify(evidence.thumbnail)).toBe(true)
  })
})

describe('an agent types and clicks', () => {
  it('types non-ASCII text, newlines and long text exactly, and clicks its button', () => {
    const typing = evidence.typing!
    expect(typing.title).toEqual({ error: null, exact: true })
    expect(typing.multiLine).toEqual({ error: null, exact: true })
    expect(typing.long.error).toBeNull()
    expect(typing.long.length).toBe(typing.long.expected)
    expect(typing.long.exact).toBe(true)
    expect(typing.click.error).toBeNull()
    expect(typing.click.saved).toMatch(/^saved:Zoë’s café — 日本語 ✓ 😀$/)
  })
})

describe('runs sharing one tab', () => {
  it('refuses a second run while the first drives the tab, and gives it the same tab once the first closed', () => {
    expect(evidence.secondRun?.whileFirst?.code).toBe('human_controlled')
    expect(evidence.secondRun?.whileFirst?.message).toMatch(/another agent execution/)
    expect(evidence.secondRun?.afterFirst).toBeNull()
    expect(evidence.secondRun?.sameTab).toBe(true)
  })

  it('ends the session of a tab the person takes back', () => {
    expect(evidence.takenBack?.code).toMatch(/session_closed|worker_disconnected/)
  })
})

describe('the debugger going away under a session', () => {
  it('is attached again after it was detached, and the next step works', () => {
    const reattach = evidence.reattach!
    expect(reattach.detachedWas).toBe(true)
    expect(reattach.observe).toBeNull()
    expect(reattach.fill).toEqual({ error: null, value: 'after detach' })
    expect(reattach.attachedAgain).toBe(true)
  })

  it('goes on after a cross-site navigation', () => {
    const reattach = evidence.reattach!
    expect(reattach.crossSiteOpen).toBeNull()
    // The run's own session takes its next step there: it was not ended and replaced. Electron keeps the debugger across
    // the renderer swap (`crossSiteDetached` is false), so this shows the session goes on, not that it attached again.
    expect(reattach.crossSiteSameSession).toBe(true)
    expect(reattach.crossSite?.error).toBeNull()
    expect(reattach.crossSite?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/reliability\.html$/)
    expect(reattach.crossSite?.value).toBe('other site')
  })

  it('goes on after the renderer crashed and the tab reloaded', () => {
    const reattach = evidence.reattach!
    expect(reattach.crashReason).toMatch(/crashed|killed/)
    // The run's own session takes its next step (not a new session). Electron keeps the debugger across the crash
    // (`crashDetached` is false), so this shows the session goes on, not that it attached again.
    expect(reattach.crashObserve).toBeNull()
    expect(reattach.crashSameSession).toBe(true)
    expect(reattach.crashFill).toEqual({ error: null, value: 'after crash' })
  })
})
