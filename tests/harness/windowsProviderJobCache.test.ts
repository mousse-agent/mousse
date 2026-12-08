/**
 * On Windows every provider process (Claude Code, Codex) starts under a PowerShell supervisor that puts it in a job
 * (`src/mms/harness/windowsProviderProcess.ts`). The supervisor's job helper is compiled once and kept in Mousse's own
 * data; later starts load it instead of compiling it again. A kept helper that cannot be loaded is compiled again and
 * replaced, and the provider starts all the same. Real PowerShell, real processes.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawnProviderProcess, windowsProviderTree } from '../../src/mms/harness/windowsProviderProcess'

vi.setConfig({ testTimeout: 120_000 })

/** Starts a provider stand-in under the supervisor; resolves with what it printed once its job is empty. */
async function startProvider(): Promise<string> {
  const child = spawnProviderProcess(process.execPath, ['-e', 'process.stdout.write("up")'], {})
  let output = ''
  child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString() })
  await Promise.all([windowsProviderTree(child)!.exited, new Promise((resolve) => child.stdout.once('end', resolve))])
  return output
}

describe.runIf(process.platform === 'win32')('the Windows provider supervisor', () => {
  let home: string | undefined
  afterEach(() => {
    vi.unstubAllEnvs()
    if (home) rmSync(home, { recursive: true, force: true })
    home = undefined
  })

  it('keeps its compiled job helper, and replaces one it cannot load', async () => {
    home = mkdtempSync(join(tmpdir(), 'mousse-provider-job-'))
    vi.stubEnv('MOUSSE_HOME', home)
    const kept = () => readdirSync(join(home!, 'cache')).filter((name) => name.endsWith('.dll'))

    expect(await startProvider()).toBe('up')
    expect(kept()).toHaveLength(1)
    const helper = join(home, 'cache', kept()[0])
    const compiled = readFileSync(helper)
    // A .NET assembly: what later starts load.
    expect(compiled.subarray(0, 2).toString()).toBe('MZ')

    expect(await startProvider()).toBe('up')
    expect(readFileSync(helper).equals(compiled)).toBe(true)

    writeFileSync(helper, 'not an assembly')
    expect(await startProvider()).toBe('up')
    expect(readFileSync(helper).subarray(0, 2).toString()).toBe('MZ')
    // Nothing half-written is left beside it.
    expect(readdirSync(join(home, 'cache'))).toEqual(kept())
  })
})
