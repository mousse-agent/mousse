/**
 * `service run` on a home another live service holds. launchd starts the agent again after every exit but 0
 * (`KeepAlive.SuccessfulExit`), so under launchd it must end with 0; anywhere else it is an error.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runDaemonForeground } from '../src/cli/commands/service'
import { acquireMmsOwnerLease, readOwnerRecord, releaseMmsOwnerLease, type MmsOwnerHandle } from '../src/mms/ownership/MmsOwnerLease'
import { MACOS_LABEL } from '../src/mms/startup/macos'

let home: string
let holder: MmsOwnerHandle
const saved = { home: process.env.MOUSSE_HOME, xpc: process.env.XPC_SERVICE_NAME, exitCode: process.exitCode }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'mousse-owner-busy-'))
  holder = acquireMmsOwnerLease(home, { kind: 'daemon' })
})
afterEach(() => {
  vi.restoreAllMocks()
  releaseMmsOwnerLease(home, holder.owner.token)
  rmSync(home, { recursive: true, force: true })
  process.exitCode = saved.exitCode
  for (const [key, value] of [['MOUSSE_HOME', saved.home], ['XPC_SERVICE_NAME', saved.xpc]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

it.each([
  { row: 'under launchd', label: MACOS_LABEL, code: 0 },
  { row: 'started any other way', label: undefined, code: 1 }
])('$row, a second service ends with $code and leaves the first one its home', async ({ label, code }) => {
  if (label) process.env.XPC_SERVICE_NAME = label
  else delete process.env.XPC_SERVICE_NAME
  vi.spyOn(process, 'exit').mockImplementation(((status?: number) => {
    throw new Error(`process.exit(${status})`)
  }) as typeof process.exit)
  const lines: string[] = []
  await runDaemonForeground({ homeDir: home, skipSignals: true, onLog: (line) => lines.push(line) })
  expect(process.exitCode).toBe(code)
  expect(lines.join('\n')).toContain(`pid ${process.pid}`)
  expect(readOwnerRecord(home)?.token).toBe(holder.owner.token)
})
