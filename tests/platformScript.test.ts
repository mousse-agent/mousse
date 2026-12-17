import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ScriptRunner } from '../src/mms/execution/ScriptRunner'
import { UnconfiguredSandboxAdapter, isSandboxUnavailable } from '../src/mms/execution/SandboxAdapter'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('ScriptRunner', () => {
  it('aborts descendants in the owned process tree', async () => {
    const dir = tempDir('mousse-script-tree-')
    const script = join(dir, 'tree.mjs')
    const marker = join(dir, 'descendant-ran.txt')
    const childCode = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'), 1200)`
    writeFileSync(script, `import { spawn } from 'node:child_process'; spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: 'ignore' }); await new Promise(r => setTimeout(r, 30000))\n`)
    const runner = new ScriptRunner()
    const controller = new AbortController()
    const pending = runner.run({
      runtime: 'node', scriptPath: script, scriptHash: 'x', argv: [], cwd: dir,
      env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '' }, stdin: '{}', timeoutMs: 20_000,
      maxStdoutBytes: 1024, maxStderrBytes: 1024, signal: controller.signal
    })
    setTimeout(() => controller.abort(), 150)
    await pending
    await new Promise((resolve) => setTimeout(resolve, 1500))
    expect(existsSync(marker)).toBe(false)
  })

  it('does not spawn when cancellation already happened', async () => {
    const dir = tempDir('mousse-script-preabort-')
    const script = join(dir, 'marker.mjs')
    const marker = join(dir, 'ran.txt')
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')\n`)
    const runner = new ScriptRunner()
    const controller = new AbortController()
    controller.abort()
    await expect(runner.run({
      runtime: 'node', scriptPath: script, scriptHash: 'x', argv: [], cwd: dir,
      env: { PATH: process.env.PATH ?? '' }, stdin: '{}', timeoutMs: 10_000,
      maxStdoutBytes: 1024, maxStderrBytes: 1024, signal: controller.signal
    })).rejects.toThrow(/cancelled/)
    expect(() => readFileSync(marker)).toThrow()
  })

  it('fails closed when sandboxed mode has no backend', async () => {
    const adapter = new UnconfiguredSandboxAdapter()
    await expect(
      adapter.execute({
        runtime: 'node',
        scriptPath: 'x.mjs',
        scriptHash: 'x',
        argv: [],
        cwd: tempDir('s-'),
        env: {},
        stdin: '{}',
        timeoutMs: 10,
        maxStdoutBytes: 10,
        maxStderrBytes: 10,
        signal: new AbortController().signal
      })
    ).rejects.toSatisfy((error: unknown) => isSandboxUnavailable(error))
  })
})
