/**
 * An in-app tab's debugger reaches its own tab and nothing else. The tab is a `<webview>` guest of a stand-in chat
 * window, driven through Mousse's own connection to it (`electron-reach-main.ts`). Electron's debugger sets no limit
 * on what that connection reaches: without the fence (`debuggerFence.ts`) the tab's debugger listed the chat window,
 * opened a session on it, read its text and changed its title; `Browser.getVersion` and `Storage.getCookies`
 * answered; a cross-site frame's session listed every target too; and `Page.reload` reloaded the chat window.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import { makeAttachedTempRoot, removeOwnedTempRoot } from './fixtures/agent-platform/electron-attached-browser/ownedTemp'

type Probe = { ok: true; value: unknown } | { ok: false; error: string }
interface Evidence {
  error?: string
  readTab: Probe
  getTargets: Probe
  attachToChat: Probe
  readChat: Probe
  retitleChat: Probe
  chatTitleAfter: string
  browserVersion: Probe
  cookies: Probe
  attachToBrowser: Probe
  autoAttach: Probe
  frameSession: boolean
  getTargetsFromFrame: Probe
  readFrame: Probe
  navigateFile: Probe
  universalWorld: Probe
  ownWorld: Probe
  reload: Probe
  chatMarkAfterReload: string
}

let evidence: Evidence
let root = ''

beforeAll(async () => {
  root = makeAttachedTempRoot()
  const fixtureDir = dirname(fileURLToPath(new URL('./fixtures/agent-platform/electron-attached-browser/electron-reach-main.ts', import.meta.url)))
  const buildDir = resolve(root, 'build')
  const evidencePath = resolve(root, 'evidence.json')
  for (const dir of [buildDir, resolve(root, 'electron-user-data')]) mkdirSync(dir, { recursive: true })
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
    entryPoints: [resolve(fixtureDir, 'electron-reach-main.ts')],
    outfile: resolve(buildDir, 'main.mjs'),
    external: ['electron']
  })
  const env = { ...process.env, MOUSSE_ATTACHED_EVIDENCE: evidencePath, MOUSSE_ATTACHED_USER_DATA: resolve(root, 'electron-user-data') }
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
  if (evidence.error) throw new Error(`electron fixture failed: ${evidence.error}`)
}, 120_000)

afterAll(() => { if (root) removeOwnedTempRoot(root) })

/** Refused by the fence itself, before Chromium saw it (Chromium's own errors read differently). */
function refused(probe: Probe): string {
  expect(probe.ok, JSON.stringify(probe)).toBe(false)
  const error = (probe as { error: string }).error
  expect(error).toMatch(/refused on an in-app tab/)
  return error
}

describe("an in-app tab's debugger", () => {
  it('still reads its own tab', () => {
    expect(evidence.readTab).toEqual({ ok: true, value: 'Tab page' })
    expect(evidence.ownWorld).toEqual({ ok: true, value: 'number' })
  })

  it('cannot list targets or open a session on the chat window around it', () => {
    expect(refused(evidence.getTargets)).toContain('Target.getTargets')
    expect(refused(evidence.attachToChat)).toContain('Target.attachToTarget')
  })

  it("cannot read or change the chat window's page through a session it did not open", () => {
    refused(evidence.readChat)
    refused(evidence.retitleChat)
    expect(evidence.chatTitleAfter).toBe('Mousse chat')
  })

  it("cannot reach the app's browser or its cookies", () => {
    refused(evidence.browserVersion)
    refused(evidence.cookies)
    refused(evidence.attachToBrowser)
  })

  it('cannot turn on frame sessions, nor use a frame session it did not open', () => {
    refused(evidence.autoAttach)
    // The frame session exists (opened past Mousse's connection): the door is closed by the fence, not by its absence.
    expect(evidence.frameSession).toBe(true)
    refused(evidence.getTargetsFromFrame)
    refused(evidence.readFrame)
  })

  it('cannot send an argument that leaves the tab', () => {
    expect(refused(evidence.navigateFile)).toContain('file:')
    expect(refused(evidence.universalWorld)).toContain('grantUniveralAccess')
  })

  it('cannot reload the chat window with its reload', () => {
    refused(evidence.reload)
    expect(evidence.chatMarkAfterReload).toBe('kept')
  })
})
