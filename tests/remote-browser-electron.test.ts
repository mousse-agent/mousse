import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'
import { expect, it } from 'vitest'

/**
 * A browser tab of a thread on another computer, in real Chromium (issue #2706): its loopback addresses go through the
 * daemon's proxy for that computer and reach that computer's server, the page's WebSocket included; everything else is
 * direct; and this computer's own server on the same port is never reached, before the proxy is set, when the other
 * computer refuses, or when the proxy is gone.
 */
it('loads a remote tab\'s localhost from the other computer, and never from this one', async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'mousse-remote-browser-'))
  let child: ChildProcess | undefined
  try {
    await build({ entryPoints: [resolve('tests/fixtures/remote-browser/main.ts')], outfile: join(directory, 'main.mjs'), bundle: true, platform: 'node', format: 'esm', logLevel: 'silent', external: ['electron'] })
    const env: NodeJS.ProcessEnv = { ...process.env, MOUSSE_REMOTE_BROWSER_DIRECTORY: directory }
    delete env.ELECTRON_RUN_AS_NODE
    child = spawn(electron as unknown as string, [join(directory, 'main.mjs')], { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    child.stderr!.on('data', (bytes) => { output = (output + bytes.toString()).slice(-32768) })
    const exited = new Promise<number | null>((done, reject) => { child!.once('error', reject); child!.once('exit', done) })
    expect(await exited, output).toBe(0)
    const evidence = JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8'))
    // Before the proxy was set, the guard held the page (blocked by client) and nothing here was asked.
    expect(evidence.beforeProxy).toEqual({ failed: [-20], viewerHits: [] })
    // Then the page and its WebSocket came from the other computer.
    expect(evidence.title).toBe('owner ws:owner-pong')
    expect(evidence.ownerHits).toEqual(expect.arrayContaining(['GET /app', 'UPGRADE /hmr', 'GET /zero']))
    expect(evidence.resolved.localhost).toMatch(/^PROXY 127\.0\.0\.1:\d+$/)
    expect(evidence.resolved.ipv6).toMatch(/^PROXY 127\.0\.0\.1:\d+$/)
    expect(evidence.resolved.site).toBe('DIRECT')
    expect(evidence.resolved.lan).toBe('DIRECT')
    expect(evidence.zeroUrl).toMatch(/^http:\/\/localhost:\d+\/zero$/)
    expect(evidence.zeroTitle).toMatch(/^owner/)
    expect(evidence.refusedText).toContain('Nothing is listening on 127.0.0.1:')
    // A proxy that is gone fails the load (ERR_PROXY_CONNECTION_FAILED): Chromium does not go around it.
    expect(evidence.afterProxyGone.failed).toContain(-130)
    // The proxy's sign-in was answered by the app, for its own proxy only.
    expect(evidence.logins.length).toBeGreaterThan(0)
    expect(evidence.logins.every((line: string) => line.startsWith('true 127.0.0.1:') && line.endsWith('answered'))).toBe(true)
    // This computer's own server on the named port: never a connection.
    expect(evidence.viewerHits).toEqual([])
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    rmSync(directory, { recursive: true, force: true })
  }
}, 90_000)
