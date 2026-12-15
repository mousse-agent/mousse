/**
 * An agent reads and drives a dense page in a real Electron webview (`site/dense.html`): a table of 120 rows past the
 * observation budget, then a marker text at the end.
 * - find and a text wait search the whole page, not the first 12 KB of it;
 * - a control with no name of its own is named by its row; a checkbox says checked or unchecked; a select lists its
 *   options with the chosen one marked; a hidden file input is still listed;
 * - short plain text is typed as key presses, long text in one insert;
 * - a select step picks an option by its label, and one the select lacks fails with the options it has;
 * - a click on a button's words that lands on another part of the same button goes through; a real overlay stops it;
 * - a scroll may name one delta and ends once the page has moved; a ref stays usable a dozen readings later;
 * - a check is read back after its click and fails, never clicking twice, when the page refused it or moved the box;
 *   when the page replaced the box or left for another page, it says it could not confirm the check;
 * - waiting for the page's frames runs out of reach of the page's own scripts.
 * The page draws two frames a second, as a hidden window on a busy computer can.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import { makeAttachedTempRoot, removeOwnedTempRoot } from './fixtures/agent-platform/electron-attached-browser/ownedTemp'

interface Step { error: { code?: string; message?: string } | null }
interface Brief { role?: string; name?: string; text?: string; states: string[] }
interface Evidence {
  passed?: boolean
  error?: string
  fullTruncated?: boolean
  find?: Step & { names: string[] }
  findAcross?: Step & { names: string[] }
  waitText?: Step
  rowCheckbox?: Brief | null
  rowStar?: Brief | null
  agree?: Brief | null
  news?: Brief | null
  colour?: Brief | null
  attachVisibleOnly?: Brief | null
  uploadHidden?: Step & { file: string }
  typeShort?: Step & { value: string; keydowns: string; inserts: number }
  typeLong?: Step & { valueLength: number; inserts: number; chars: number }
  selectLabel?: Step & { value: string }
  selectMissing?: Step & { value: string }
  clickInner?: Step & { outcome: string | null; clicks: string }
  clickOverlay?: Step & { clicks: string }
  scrollOneDelta?: Step & { scrollY: number }
  oldRef?: Step & { agree: boolean; rowsChecked: number }
  checkRefused?: Step & { checked: boolean; toggles: string }
  checkMoved?: Step & { checked: boolean; toggles: string }
  checkSwitch?: Step & { ariaChecked: string }
  uncheckRadio?: Step & { checked: boolean }
  pageFrameRequests?: number
  checkReplaced?: Step & { outcome: string | null; message: string | null; ariaChecked: string | null }
  checkAway?: Step & { outcome: string | null; message: string | null }
}

let evidence: Evidence = {}
let root = ''

beforeAll(async () => {
  root = makeAttachedTempRoot()
  const fixtureDir = dirname(fileURLToPath(new URL('./fixtures/agent-platform/electron-attached-browser/electron-reading-main.ts', import.meta.url)))
  const buildDir = resolve(root, 'build')
  const evidencePath = resolve(root, 'evidence.json')
  for (const dir of [buildDir, resolve(root, 'artifacts'), resolve(root, 'electron-user-data')]) mkdirSync(dir, { recursive: true })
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
    entryPoints: [resolve(fixtureDir, 'electron-reading-main.ts')],
    outfile: resolve(buildDir, 'main.mjs'),
    external: ['electron']
  })
  const env = {
    ...process.env,
    MOUSSE_ATTACHED_EVIDENCE: evidencePath,
    MOUSSE_ATTACHED_ARTIFACTS: resolve(root, 'artifacts'),
    MOUSSE_ATTACHED_USER_DATA: resolve(root, 'electron-user-data'),
    MOUSSE_ATTACHED_HOST_HTML: resolve(fixtureDir, 'host.html'),
    MOUSSE_ATTACHED_PAGE_HTML: resolve(fixtureDir, 'site', 'dense.html')
  }
  delete env.ELECTRON_RUN_AS_NODE
  const stderr: string[] = []
  const code = await new Promise<number>((resolveExit, reject) => {
    const child = spawn(electron as unknown as string, [resolve(buildDir, 'main.mjs')], {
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
}, 120_000)

afterAll(() => { if (root) removeOwnedTempRoot(root) })

describe('an agent reads a dense page whole', () => {
  it('finds and waits for text that sits past the observation budget', () => {
    expect(evidence.fullTruncated).toBe(true)
    expect(evidence.find?.error).toBeNull()
    expect(evidence.find?.names.join(' ')).toContain('quarterly report')
    expect(evidence.waitText?.error).toBeNull()
  })

  it('finds text that runs from an element\'s name into its value', () => {
    expect(evidence.findAcross?.error).toBeNull()
    expect(evidence.findAcross?.names.join(' | ')).toContain('Total $5')
  })

  it('names unnamed controls by their row, and says what checkboxes, selects and file inputs hold', () => {
    expect(evidence.rowCheckbox?.name).toContain('Message 1 from')
    expect(evidence.rowStar).not.toBeNull()
    expect(evidence.agree?.states).toContain('unchecked')
    expect(evidence.agree?.states).not.toContain('checked')
    expect(evidence.news?.states).toContain('checked')
    expect(evidence.colour?.text).toMatch(/Red/)
    expect(evidence.colour?.text).toMatch(/\[selected\] Green/)
    expect(evidence.colour?.text).toMatch(/Blue/)
    // `display: none` gives it no layout box, yet a page that hides its file input still takes an upload there.
    expect(evidence.attachVisibleOnly?.states).toContain('hidden')
    expect(evidence.attachVisibleOnly?.name).toContain('Attach a file')
    expect(evidence.uploadHidden?.error).toBeNull()
    expect(evidence.uploadHidden?.file).toBe('notes.txt:5')
  })
})

describe('an agent types, picks and clicks on a dense page', () => {
  it('types short plain text as key presses and long text in one insert', () => {
    expect(evidence.typeShort?.error).toBeNull()
    expect(evidence.typeShort?.value).toBe('hello world')
    expect(evidence.typeShort?.keydowns).toBe('11')
    expect(evidence.typeShort?.inserts).toBe(0)
    expect(evidence.typeLong?.error).toBeNull()
    expect(evidence.typeLong?.valueLength).toBe(240)
    expect(evidence.typeLong?.inserts).toBe(1)
    expect(evidence.typeLong?.chars).toBe(0)
  })

  it('picks an option by its label, and names the options when none matches', () => {
    expect(evidence.selectLabel?.error).toBeNull()
    expect(evidence.selectLabel?.value).toBe('b')
    expect(evidence.selectMissing?.error?.code).toBe('not_actionable')
    expect(evidence.selectMissing?.error?.message).toMatch(/Purple/)
    expect(evidence.selectMissing?.error?.message).toMatch(/Red.*Green.*Blue/)
    expect(evidence.selectMissing?.value).toBe('b')
  })

  it('clicks a button through its own inner span, and is still stopped by a real overlay', () => {
    expect(evidence.clickInner?.error).toBeNull()
    expect(evidence.clickInner?.clicks).toBe('archived')
    expect(evidence.clickOverlay?.error?.code).toBe('not_actionable')
    expect(evidence.clickOverlay?.error?.message).toMatch(/overlay/i)
    expect(evidence.clickOverlay?.clicks).toBe('archived')
  })

  it('scrolls with one delta named, and acts on a ref a dozen readings old', () => {
    expect(evidence.scrollOneDelta?.error).toBeNull()
    expect(evidence.oldRef?.error).toBeNull()
    expect(evidence.oldRef?.agree).toBe(true)
  })

  it('ends a scroll once the page has moved, so the next step clicks where the box is now', () => {
    // The page takes a wheel only on its next frame: read back at once, it had not moved, and a check measured the box
    // where it had been, clicked a table row's box instead and still said it had checked the box asked for.
    expect(evidence.scrollOneDelta?.scrollY).toBe(200)
    expect(evidence.oldRef?.rowsChecked).toBe(0)
  })
})

describe('an agent checks a box and reads that it took', () => {
  it('fails, and does not click again, when the page refuses the click', () => {
    expect(evidence.checkRefused?.error?.code).toBe('not_actionable')
    expect(evidence.checkRefused?.error?.message).toMatch(/unchecked/)
    expect(evidence.checkRefused?.checked).toBe(false)
    expect(evidence.checkRefused?.toggles).toBe('1 0')
  })

  it('fails, and does not click again, when the page moved the box from under the click', () => {
    expect(evidence.checkMoved?.error?.code).toBe('not_actionable')
    expect(evidence.checkMoved?.error?.message).toMatch(/moved/)
    expect(evidence.checkMoved?.checked).toBe(false)
    expect(evidence.checkMoved?.toggles).toBe('1 1')
  })

  it('reads a switch\'s aria-checked, and does not try to uncheck a radio button by clicking it', () => {
    expect(evidence.checkSwitch?.error).toBeNull()
    expect(evidence.checkSwitch?.ariaChecked).toBe('true')
    expect(evidence.uncheckRadio?.error?.code).toBe('not_actionable')
    expect(evidence.uncheckRadio?.error?.message).toMatch(/radio button/)
    expect(evidence.uncheckRadio?.checked).toBe(true)
  })

  it('says it could not confirm a check when the page replaced the box, or the click opened another page', () => {
    expect(evidence.checkReplaced?.error).toBeNull()
    expect(evidence.checkReplaced?.outcome).toBe('unverified')
    expect(evidence.checkReplaced?.message).toMatch(/replaced/)
    expect(evidence.checkReplaced?.ariaChecked).toBe('true')
    // A new document fences a step still running in its tab: the click went, and its effect is unknown.
    expect(evidence.checkAway?.error).toBeNull()
    expect(['unverified', 'unknown-effect']).toContain(evidence.checkAway?.outcome)
    expect(evidence.checkAway?.message).toMatch(/page/)
    expect(evidence.checkAway?.message).not.toMatch(/context|object|still moving/i)
  })
})

describe('an agent\'s waits stay out of the page\'s reach', () => {
  it('waits for frames in a world of its own, never calling the page\'s requestAnimationFrame', () => {
    expect(evidence.pageFrameRequests).toBe(0)
  })
})
