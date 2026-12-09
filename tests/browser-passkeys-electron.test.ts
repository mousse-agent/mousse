import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'

/**
 * A page of the in-app browser, in real Chromium: Electron has no passkey window on Linux and macOS, so the page is
 * told that phone sign-in and passkey autofill are not available (and sites offer another way at once instead of a
 * request that waits minutes with nothing on screen). Its very first script, the frames inside it (a sign-in in an
 * iframe, of the same site or another) and its pop-ups see the same. A page of a session without the browser preload
 * still gets Chromium's own answers, and capabilities the preload does not correct stay Chromium's.
 */
// Windows has no browser preload: Electron hands passkey requests to Windows' own window there.
it.skipIf(process.platform === 'win32')('tells in-app browser pages that phone sign-in and passkey autofill are not available', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-browser-passkeys-'))
  let child: ChildProcess | undefined
  try {
    const preload = join(directory, 'browserGuest.cjs')
    await build({ entryPoints: [resolve('src/preload/browserGuest.ts')], outfile: preload, bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent', external: ['electron'] })
    await build({ entryPoints: [resolve('tests/fixtures/browser-passkeys/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_BROWSER_PASSKEYS_DIRECTORY: directory, MOUSSE_BROWSER_PASSKEYS_PRELOAD: preload }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs')], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    const exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8'))

    expect(evidence.registered).toEqual(['mousse-browser-guest'])
    expect(Object.keys(evidence.correctedFrames).sort()).toEqual(['/other-site-frame', '/same-site-frame'])
    for (const page of [evidence.corrected, ...Object.values(evidence.correctedFrames) as typeof evidence.corrected[], evidence.popup]) {
      expect(page.early).toBe(false)
      expect(page.conditional).toBe(false)
      expect(page.capabilities).toMatchObject({
        hybridTransport: false,
        conditionalGet: false,
        conditionalCreate: false,
        passkeyPlatformAuthenticator: page.platform
      })
      if ('immediateGet' in page.capabilities) expect(page.capabilities.immediateGet).toBe(false)
    }
    // Chromium's own answers where the preload was not registered; the rest passes through unchanged.
    expect(evidence.plain.conditional).toBe(true)
    expect(Object.values(evidence.plainFrames).map((frame) => (frame as { conditional: boolean }).conditional)).toEqual([true, true])
    const untouched = (capabilities: Record<string, boolean>) => Object.fromEntries(Object.entries(capabilities).filter(([name]) =>
      !['hybridTransport', 'conditionalGet', 'conditionalCreate', 'immediateGet', 'passkeyPlatformAuthenticator'].includes(name)))
    expect(untouched(evidence.corrected.capabilities)).toEqual(untouched(evidence.plain.capabilities))
    expect(Object.keys(evidence.corrected.capabilities).sort()).toEqual(Object.keys(evidence.plain.capabilities).sort())
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    rmSync(directory, { recursive: true, force: true })
  }
}, 60_000)
