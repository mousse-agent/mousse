/**
 * File choosers in a real Electron webview (`site/chooser.html`): the page's chooser is intercepted only while an agent's
 * step runs, so outside one a person's click opens the system's dialog.
 * - a click that opens a chooser closes it at once (the page hears `cancel`) and tells the agent to upload instead;
 * - an upload on the button that opens a chooser fills it with the staged file;
 * - interception ends after a step that succeeds, fails or is stopped, and the page is never left stuck.
 * Not covered here: the system's dialog itself, which a test cannot close (checked in the running app), and a chooser the
 * page opens after the step answered (it is the window's own again: `fileChooser.test.ts` covers the watch ending).
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import { makeAttachedTempRoot, removeOwnedTempRoot } from './fixtures/agent-platform/electron-attached-browser/ownedTemp'

interface Step {
  error: { code?: string; message?: string } | null
  outcome: string | null
  message: string | null
  switches: Array<{ enabled?: boolean; cancel?: boolean }>
  choosers: number
  chosen: string
  events: string
}
interface Evidence {
  passed?: boolean
  error?: string
  idleSwitches?: unknown[]
  click?: Step
  uploadButton?: Step
  refused?: Step
  stopped?: Step
  again?: Step
}

let evidence: Evidence = {}
let root = ''

beforeAll(async () => {
  root = makeAttachedTempRoot()
  const fixtureDir = dirname(fileURLToPath(new URL('./fixtures/agent-platform/electron-attached-browser/electron-chooser-main.ts', import.meta.url)))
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
    entryPoints: [resolve(fixtureDir, 'electron-chooser-main.ts')],
    outfile: resolve(buildDir, 'main.mjs'),
    external: ['electron']
  })
  const env = {
    ...process.env,
    MOUSSE_ATTACHED_EVIDENCE: evidencePath,
    MOUSSE_ATTACHED_ARTIFACTS: resolve(root, 'artifacts'),
    MOUSSE_ATTACHED_USER_DATA: resolve(root, 'electron-user-data'),
    MOUSSE_ATTACHED_HOST_HTML: resolve(fixtureDir, 'host.html'),
    MOUSSE_ATTACHED_PAGE_HTML: resolve(fixtureDir, 'site', 'chooser.html')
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

/** Interception is on for the step and off again when it ends: the person's own clicks open the system's dialog. */
function interceptedOnlyDuring(step: Step | undefined, cancel: boolean): void {
  expect(step?.switches.length).toBeGreaterThanOrEqual(2)
  expect(step?.switches[0]).toEqual(cancel ? { enabled: true, cancel: true } : { enabled: true })
  expect(step?.switches.at(-1)).toEqual({ enabled: false })
}

describe('a file chooser an agent\'s step opens', () => {
  it('is not intercepted before any step', () => {
    expect(evidence.idleSwitches).toEqual([])
  })

  it('is closed at once on a click, and the agent is told to upload', () => {
    const step = evidence.click
    expect(step?.error).toBeNull()
    expect(step?.choosers).toBe(1)
    expect(step?.events).toBe('cancel:hidden;')
    expect(step?.chosen).toBe('none')
    expect(step?.message).toMatch(/file chooser/i)
    expect(step?.message).toMatch(/upload/)
    interceptedOnlyDuring(step, true)
  })

  it('takes the staged file on an upload to the button that opens it', () => {
    const step = evidence.uploadButton
    expect(step?.error).toBeNull()
    // The page took the file (`chosen`); Mousse read nothing back, so the step says it was not checked.
    expect(step?.outcome).toBe('unverified')
    expect(step?.chosen).toBe('report.txt')
    expect(step?.events).toBe('cancel:hidden;change:hidden;')
    expect(step?.message).toMatch(/^Not checked/)
    interceptedOnlyDuring(step, false)
  })
})

describe('interception ends with the step', () => {
  it('after an upload the chooser\'s input refuses', () => {
    const step = evidence.refused
    expect(step?.error?.code).toBe('not_actionable')
    expect(step?.error?.message).toMatch(/accept/)
    expect(step?.chosen).toBe('report.txt')
    interceptedOnlyDuring(step, false)
  })

  it('after a step stopped while its click was under way', () => {
    const step = evidence.stopped
    expect(step?.error?.code ?? step?.outcome).toMatch(/cancelled|unknown-effect/)
    expect(step?.switches.at(-1)).toEqual({ enabled: false })
  })

  it('and leaves the page able to open its chooser again', () => {
    const step = evidence.again
    expect(step?.error).toBeNull()
    expect(step?.choosers).toBe(1)
    expect(step?.events.endsWith('cancel:hidden;')).toBe(true)
    interceptedOnlyDuring(step, true)
  })
})
