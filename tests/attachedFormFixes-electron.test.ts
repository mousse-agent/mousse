/**
 * An agent fills a sign-up form (`tests/fixtures/browser/site/agent-form.html`) in the sidebar's browser: a real
 * Electron webview driven through the attached backend (`electron-form-main.ts`). The page shows what it took:
 * - an empty fill clears the field;
 * - typed text goes after the text already in a field the agent had not put its caret in;
 * - key combinations reach the page's handlers with their modifiers (Control+A selects the field, Control+Enter sends);
 * - a rich editor gets the text once and is read back by its text; a masked field reports what the page made of it;
 * - a fill aimed at a label's words goes to the field the label names;
 * - a navigation's result, and opening the tab with an address, say how the page went and what it shows;
 * - custom checkboxes, radios, a switch and a file input made of invisible real inputs are ticked (`customControls.ts`).
 * Mousse's own Chrome runs the same steps in `platformBrowserWorker.formFixes.test.ts`.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import { makeAttachedTempRoot, removeOwnedTempRoot } from './fixtures/agent-platform/electron-attached-browser/ownedTemp'
import { PASSWORD_READS, passwordParts, type PasswordRead } from './fixtures/browser/passwordReads'
import type { ControlStep, ControlStepName } from './fixtures/browser/customControls'
import { CUSTOM_CONTROL_CLAIMS } from './fixtures/browser/customControlClaims'

interface FormState { name: string; phone: string; notes: string; bio: string; submittedVia: string; combos: string[] }
interface Step { error: { code?: string; message?: string } | null; outcome: string | null; message: string | null; state: FormState }
interface Navigated { outcome?: string; navigation?: { url: string; state: string; notes?: unknown[] } | null; error?: unknown }
type Evidence = {
  passed?: boolean; error?: string; agentCommands?: unknown[]; personCommands?: unknown[]; secretFill?: { ok: boolean; result: string }
  checkNavigate?: Navigated; checkOpen?: Navigated; plainOpen?: Navigated; passwordReads?: Record<PasswordRead, string>
  customControls?: Record<ControlStepName, ControlStep>
} & Partial<Record<string, Step>>

let evidence: Evidence = {}
let root = ''

beforeAll(async () => {
  root = makeAttachedTempRoot()
  const fixtureDir = dirname(fileURLToPath(new URL('./fixtures/agent-platform/electron-attached-browser/electron-form-main.ts', import.meta.url)))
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
    entryPoints: [resolve(fixtureDir, 'electron-form-main.ts')],
    outfile: resolve(buildDir, 'main.mjs'),
    external: ['electron']
  })
  const env = {
    ...process.env,
    MOUSSE_ATTACHED_EVIDENCE: evidencePath,
    MOUSSE_ATTACHED_ARTIFACTS: resolve(root, 'artifacts'),
    MOUSSE_ATTACHED_USER_DATA: resolve(root, 'electron-user-data'),
    MOUSSE_ATTACHED_HOST_HTML: resolve(fixtureDir, 'host.html'),
    MOUSSE_ATTACHED_PAGE_HTML: resolve(fixtureDir, '../../browser/site/agent-form.html')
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
}, 180_000)

afterAll(() => { if (root) removeOwnedTempRoot(root) })

const step = (name: string): Step => {
  const found = evidence[name] as Step | undefined
  if (!found) throw new Error(`no evidence for ${name}`)
  return found
}

describe("an agent fills a form in the sidebar's browser", () => {
  it('fills a field, then clears it with an empty fill', () => {
    expect(step('fillName').error).toBeNull()
    expect(step('fillName').state.name).toBe('Ada Lovelace')
    expect(step('clearName').error).toBeNull()
    expect(step('clearName').outcome).toBe('verified')
    expect(step('clearName').state.name).toBe('')
  })

  it('types after the text already in a field, not where the click landed', () => {
    expect(step('typeNotes').error).toBeNull()
    expect(step('typeNotes').state.notes).toBe('First line of the notes\nSecond line of the notes\nThird line of the notes The end.')
  })

  it('presses Control+A as a combination the page sees, so typing replaces the field', () => {
    expect(step('selectAllName').error).toBeNull()
    expect(step('selectAllName').state.combos).toContain('Control+a in #name')
    expect(step('typeName').error).toBeNull()
    expect(step('typeName').state.name).toBe('Grace Hopper')
  })

  it('presses Control+Z, Shift+Tab and Control+Enter with their modifiers', () => {
    expect(step('undoName').state.combos).toContain('Control+z in #name')
    // Undone, by as much as Chromium groups the typing into one step.
    expect(step('undoName').state.name).not.toBe('Grace Hopper')
    expect(step('shiftTab').state.combos).toContain('Shift+Tab in #phone')
    expect(step('ctrlEnter').error).toBeNull()
    expect(step('ctrlEnter').state.combos).toContain('Control+Enter in #bio')
    expect(step('ctrlEnter').state.submittedVia).toBe('Ctrl+Enter')
  })

  it('fills a rich editor once and reads it back by its text, then types at its end and clears it', () => {
    expect(step('fillBio').error).toBeNull()
    expect(step('fillBio').outcome).toBe('verified')
    expect(step('fillBio').state.bio).toBe('Hello world')
    expect(step('refillBio').outcome).toBe('verified')
    expect(step('refillBio').state.bio).toBe('Second text')
    expect(step('typeBio').error).toBeNull()
    expect(step('typeBio').state.bio).toBe('Second text and more')
    expect(step('clearBio').outcome).toBe('verified')
    expect(step('clearBio').state.bio).toBe('')
  })

  // The window's chords are wired as the app wires them. In this offscreen window the debugger's keys raise no
  // `before-input-event`, so the agent's side of the gate is proven in `platformAttachedBrowserHost.test.ts`; here the
  // page gets the key and the person's own chord still runs its command through the same handler.
  it("keeps an agent's Control+K in the page: the page gets it, and no Mousse command runs, while the person's still does", () => {
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    expect(step('agentCtrlK').error).toBeNull()
    expect(step('agentCtrlK').state.combos).toContain(`${mod}+k in #name`)
    expect(evidence.agentCommands).toEqual([])
    expect(evidence.personCommands).toEqual([{ id: 'palette.open', source: 'guest' }])
  })

  it("never quotes a saved password back, even when its field tells the page's scripts it shows other text", () => {
    expect(evidence.secretFill?.ok, evidence.secretFill?.result).toBe(true)
    expect(evidence.secretFill?.result).toContain('"outcome":"unverified"')
    expect(evidence.secretFill?.result).not.toMatch(/hunter|unter2/)
  })

  // Mousse's own Chrome runs the same reads in `platformBrowserWorker.passwordReads.test.ts`.
  it.each(PASSWORD_READS)("shows no part of any password, and no length, in the agent's %s of a sign-in page", (read) => {
    expect(passwordParts(evidence.passwordReads?.[read] ?? 'missing')).toEqual([])
    expect(evidence.passwordReads?.[read], read).toBeDefined()
  })

  it("never meets a wait for a password's text, and still lists each password field by its name", () => {
    for (const read of ['fillTyped', 'fillFlipped', 'clickShow'] as const) expect(JSON.parse(evidence.passwordReads![read]).ok, read).toBe(true)
    for (const read of ['waitTyped', 'waitFlipped', 'waitScripted'] as const) expect(JSON.parse(evidence.passwordReads![read]).met, read).toBe(false)
    const observation = JSON.parse(evidence.passwordReads!.observeAll) as { elements: Array<{ role?: string; name?: string; states: string[] }> }
    // The sidebar does not read a page's frames (its observation says so), so the frame's field is not listed there.
    for (const name of ['Typed code', 'Scripted code', 'Shadow code', 'Passphrase', 'Current code']) {
      const field = observation.elements.find((element) => element.role === 'textbox' && element.name === name)
      expect(field?.states, name).toContain('secret')
    }
    // An ordinary field in a form kept out of autofill with autocomplete=new-password is listed with its text.
    const street = observation.elements.find((element) => element.role === 'textbox' && element.name === 'Street') as { text?: string; states: string[] } | undefined
    expect(street?.text).toBe('12 Main St')
    expect(street?.states).not.toContain('secret')
  })

  it("fills the field a label names when the fill is aimed at the label's words", () => {
    expect(step('fillByLabel').error).toBeNull()
    expect(step('fillByLabel').outcome).toBe('verified')
    expect(step('fillByLabel').state.name).toBe('Label Target')
  })

  it('says a human check covers a page it navigated to or opened, as facts beside a page that loaded', () => {
    expect(evidence.checkNavigate?.error).toBeUndefined()
    expect(evidence.checkNavigate?.outcome).toBe('verified')
    expect(evidence.checkNavigate?.navigation).toMatchObject({ state: 'ready', notes: [{ kind: 'human-check', covers: true }] })
    expect(evidence.checkNavigate?.navigation?.url).toContain('/signs-human-check.html')
    expect(evidence.checkOpen?.error).toBeUndefined()
    expect(evidence.checkOpen?.navigation).toMatchObject({ state: 'ready', notes: [{ kind: 'human-check', covers: true }] })
    // A plain page has no notes.
    expect(evidence.plainOpen?.navigation).toMatchObject({ state: 'ready' })
    expect(evidence.plainOpen?.navigation?.notes).toBeUndefined()
  })

  it('reports what a masked field shows instead of failing the fill', () => {
    expect(step('fillPhone').error).toBeNull()
    expect(step('fillPhone').outcome).toBe('unverified')
    expect(step('fillPhone').message).toContain('"(555) 123-4567"')
    expect(step('fillPhone').state.phone).toBe('(555) 123-4567')
  })

  // Mousse's own Chrome runs the same steps in `platformBrowserWorker.customControls.test.ts`.
  it.each(CUSTOM_CONTROL_CLAIMS)('custom controls: %s', (_claim, check) => {
    if (!evidence.customControls) throw new Error('no evidence for the custom controls')
    check(evidence.customControls)
  })
})
