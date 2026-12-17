import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import { makeAttachedTempRoot, removeOwnedTempRoot } from './fixtures/agent-platform/electron-attached-browser/ownedTemp'

/**
 * A person on another computer or a phone watches and uses an in-app tab, on a real Electron window and `<webview>`
 * (`electron-viewer-main.ts`): pictures over the tab's one debugger, their clicks, typing and scrolling, and a hidden
 * window that answers at once that it is paused instead of hanging or detaching the agent's debugger.
 */

const roots: string[] = []
afterEach(() => { while (roots.length) removeOwnedTempRoot(roots.pop()!) })


describe('a person watches and uses an in-app tab from elsewhere', () => {
  it('waits for pictures within a bound, pauses and refuses input while the window is hidden, never detaches the agent, and with a painting window takes clicks, typing and scrolling', async () => {
    const root = makeAttachedTempRoot()
    roots.push(root)
    const fixtureDir = dirname(fileURLToPath(new URL('./fixtures/agent-platform/electron-attached-browser/electron-viewer-main.ts', import.meta.url)))
    const buildDir = resolve(root, 'build')
    const evidencePath = resolve(root, 'evidence.json')
    await mkdir(buildDir, { recursive: true })
    await mkdir(resolve(root, 'electron-user-data'), { recursive: true })
    await build({
      bundle: true, platform: 'node', format: 'esm', sourcemap: false, logLevel: 'warning', packages: 'external',
      banner: { js: "import { fileURLToPath as __f } from 'node:url'; import { dirname as __d } from 'node:path'; const __filename = __f(import.meta.url); const __dirname = __d(__filename);" },
      entryPoints: [resolve(fixtureDir, 'electron-viewer-main.ts')],
      outfile: resolve(buildDir, 'main.mjs'),
      external: ['electron']
    })
    const env = { ...process.env, MOUSSE_ATTACHED_EVIDENCE: evidencePath, MOUSSE_ATTACHED_USER_DATA: resolve(root, 'electron-user-data') }
    delete env.ELECTRON_RUN_AS_NODE
    const stderr: string[] = []
    const code = await new Promise<number>((resolveExit, reject) => {
      const child = spawn(electron as unknown as string, [resolve(buildDir, 'main.mjs')], { cwd: resolve(fixtureDir, '../../../..'), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stderr.on('data', (chunk) => stderr.push(String(chunk)))
      child.once('error', reject)
      child.once('exit', (exitCode) => resolveExit(exitCode ?? 1))
    })
    if (!existsSync(evidencePath)) throw new Error(`electron fixture produced no evidence (exit ${code}): ${stderr.join('').slice(-4000)}`)
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8')) as Record<string, unknown>
    expect(evidence.passed, String(evidence.error ?? JSON.stringify(evidence))).toBe(true)
    expect(code).toBe(0)
    // The fixture's window is never shown (CI and locked sessions paint nothing): a picture is checked when one came.
    if (evidence.picture) {
      expect(evidence.pictureChars as number).toBeLessThanOrEqual(700_000)
      expect(String(evidence.pictureDocument)).toMatch(/^doc_/)
    }
    expect(evidence.attachedAfterUnpainted).toBe(true)
    // The agent waits while the person holds the tab.
    expect(evidence.agentWhileHeld).toBe('human_controlled')
    // The person's reload from their view reloads the tab and leaves the window around it (and every other tab) alone.
    expect(evidence.personReload).toBe(true)
    expect(evidence.guestMarkAfterPersonReload).toBe('reloaded')
    expect(evidence.hostMarkAfterPersonReload).toBe('kept')
    if (process.env.MOUSSE_LIVE_WINDOW) {
      expect(evidence.inputResults).toEqual([true, true, true])
      expect(evidence.typed).toBe('Bo')
      expect(evidence.scrolled as number).toBeGreaterThan(0)
    }
    expect(evidence.inputWhileHidden).toBe('not_actionable')
    expect(evidence.inputRefusedMs as number).toBeLessThan(2_000)
    expect(evidence.paused).toBe(true)
    expect(evidence.pausedMs as number).toBeLessThan(4_000)
    expect(evidence.frameWhileHidden).toBe('not_actionable')
    expect(evidence.observeWhileHidden).toBe(true)
    expect(evidence.debuggerAttached).toBe(true)
    expect(evidence.resumed).toBe(true)
    expect(evidence.attachedAtEnd).toBe(true)
  }, 120_000)
})
