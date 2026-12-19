/**
 * Stopping Antigravity ends both the agent and its helper.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { antigravityConnectionFactory } from '../../src/mms/harness/acp/presets/antigravity'
import { closeAcpConnection } from '../../src/mms/harness/acp/connection'

const dirs: string[] = []
const pids: number[] = []
afterEach(() => {
  for (const pid of pids.splice(0)) {
    try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(check: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return check()
}

/**
 * A stand-in agent: it starts a helper that outlives it unless its tree is ended, writes both pids,
 * and then waits on stdin like an ACP agent. Node runs the script named by the acp subcommand.
 */
function standInAgent(dir: string): string {
  const pidFile = join(dir, 'pids.json')
  writeFileSync(join(dir, 'acp.js'), [
    "const { spawn } = require('node:child_process')",
    "const { writeFileSync } = require('node:fs')",
    // Node puts its children in a job that dies with it on Windows; a real agent's helper is not in one.
    `const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: ${process.platform === 'win32'} })`,
    `writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ agent: process.pid, helper: helper.pid }))`,
    "process.stdin.resume()",
    "setInterval(() => {}, 1000)"
  ].join('\n'))
  return pidFile
}

describe('stopping Antigravity', () => {
  it('ends the agent and the helper it started, not only the launched process', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-agy-stop-'))
    dirs.push(dir)
    const pidFile = standInAgent(dir)
    const connect = antigravityConnectionFactory({
      profileDir: join(dir, 'profile'),
      profileHome: dir,
      runtime: () => ({ binary: process.execPath, source: 'manual' }),
      args: () => [],
      env: (base) => base
    })
    // The launcher inherits cwd. Let Node resolve the acp fixture without changing its launch arguments.
    const cwd = process.cwd()
    process.chdir(dir)
    let active: ReturnType<typeof connect>
    try {
      active = connect({ purpose: 'turn', handlers: { requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }) } })
    } finally {
      process.chdir(cwd)
    }
    expect(await until(() => existsSync(pidFile), 15_000)).toBe(true)
    const started = JSON.parse(readFileSync(pidFile, 'utf8')) as { agent: number; helper: number }
    pids.push(started.agent, started.helper)
    expect(alive(started.helper)).toBe(true)

    closeAcpConnection(active)

    expect(await until(() => !alive(started.agent), 10_000)).toBe(true)
    expect(await until(() => !alive(started.helper), 10_000)).toBe(true)
  }, 40_000)
})
