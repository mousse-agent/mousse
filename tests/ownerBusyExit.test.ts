/**
 * `service run` when it cannot take its home. launchd starts the agent again after every exit but 0
 * (`KeepAlive.SuccessfulExit`): under launchd it ends with 0 only when another service runs the home, so that launchd
 * tries again after anything else.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runDaemonForeground } from '../src/cli/commands/service'
import { OWNER_BUSY_EXIT_CODE } from '../src/cli/mmsRuntime'
import { acquireMmsOwnerLease, readOwnerRecord } from '../src/mms/ownership/MmsOwnerLease'
import { MACOS_LABEL } from '../src/mms/startup/macos'

let home: string
const saved = { home: process.env.MOUSSE_HOME, xpc: process.env.XPC_SERVICE_NAME, exitCode: process.exitCode }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-owner-busy-'))
  // The wait for the home (10 seconds) passes at once: every look at the clock is a second later.
  const now = Date.now
  let ahead = 0
  vi.spyOn(Date, 'now').mockImplementation(() => now() + (ahead += 1_000))
})
afterEach(() => {
  vi.restoreAllMocks()
  chmodSync(home, 0o755)
  rmSync(home, { recursive: true, force: true })
  process.exitCode = saved.exitCode
  for (const [key, value] of [['MOUSSE_HOME', saved.home], ['XPC_SERVICE_NAME', saved.xpc]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

async function run(label: string | undefined): Promise<string> {
  if (label) process.env.XPC_SERVICE_NAME = label
  else delete process.env.XPC_SERVICE_NAME
  const lines: string[] = []
  await runDaemonForeground({ homeDir: home, skipSignals: true, onLog: (line) => lines.push(line) })
  return lines.join('\n')
}

it.each([[MACOS_LABEL, 0], [undefined, OWNER_BUSY_EXIT_CODE]] as const)('another service holds the home (launchd label %s) → exit %i, and that one keeps it', async (label, code) => {
  const holder = await acquireMmsOwnerLease(home, { kind: 'daemon' })
  expect(await run(label)).toContain(`Another Mousse service (pid ${process.pid}`)
  expect(process.exitCode).toBe(code)
  expect(readOwnerRecord(home)?.token).toBe(holder.owner.token)
  holder.release()
})

// A full disk ends the same way.
it.runIf(process.platform !== 'win32' && process.getuid?.() !== 0)('a home nothing can be written to → exit 1, also under launchd', async () => {
  chmodSync(home, 0o555)
  expect(await run(MACOS_LABEL)).toContain('MMS failed to start')
  expect(process.exitCode).toBe(1)
})
