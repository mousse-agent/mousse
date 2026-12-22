/**
 * `service run` when it cannot take its home. launchd starts the agent again after every exit but 0
 * (`KeepAlive.SuccessfulExit`): under launchd it ends with 0 only when another service runs the home, so that launchd
 * tries again after anything else.
 */
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { runDaemonForeground } from '../src/cli/commands/service'
import { acquireMmsOwnerLease, getMmsOwnerPath, releaseMmsOwnerLease, type MmsOwnerHandle } from '../src/mms/ownership/MmsOwnerLease'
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
  chmodSync(home, 0o755)
  releaseMmsOwnerLease(home, holder.owner.token)
  rmSync(home, { recursive: true, force: true })
  process.exitCode = saved.exitCode
  for (const [key, value] of [['MOUSSE_HOME', saved.home], ['XPC_SERVICE_NAME', saved.xpc]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const file = () => getMmsOwnerPath(home)
const rewrite = (change: object) => writeFileSync(file(), JSON.stringify({ ...holder.owner, ...change }))
/** A home nothing can be written to or removed from (no permission; a full disk gives the same error). */
const readOnly = () => chmodSync(home, 0o555)
const canDenyWrites = process.platform !== 'win32' && process.getuid?.() !== 0

it.each([
  { row: 'a running service holds it', label: MACOS_LABEL, code: 0, prepare: () => undefined },
  { row: 'a running service holds it, not under launchd', label: undefined, code: 1, prepare: () => undefined },
  { row: 'the owner file is half written', label: MACOS_LABEL, code: 1, prepare: () => writeFileSync(file(), '{"pid":') },
  ...(canDenyWrites
    ? [
        { row: 'no owner file can be written', label: MACOS_LABEL, code: 1, prepare: () => { rmSync(file()); readOnly() } },
        { row: "an ended service's owner file cannot be removed", label: MACOS_LABEL, code: 1, prepare: () => { rewrite({ pid: 2 ** 30 }); readOnly() } }
      ]
    : []),
  {
    row: 'the owner is from before this boot, its pid now another program',
    label: MACOS_LABEL,
    code: 1,
    prepare: () => rewrite({ acquiredAt: new Date(Date.now() - (uptime() + 60) * 1000).toISOString() })
  },
  { row: "the owner's date cannot be read", label: MACOS_LABEL, code: 1, prepare: () => rewrite({ acquiredAt: 'yesterday' }) }
])('$row → exit $code, and the home is left as it was', async ({ label, code, prepare }) => {
  prepare()
  const read = () => {
    try {
      return readFileSync(file(), 'utf8')
    } catch {
      return 'no file'
    }
  }
  const before = read()
  if (label) process.env.XPC_SERVICE_NAME = label
  else delete process.env.XPC_SERVICE_NAME
  vi.spyOn(process, 'exit').mockImplementation(((status?: number) => {
    throw new Error(`process.exit(${status})`)
  }) as typeof process.exit)
  const lines: string[] = []
  await runDaemonForeground({ homeDir: home, skipSignals: true, onLog: (line) => lines.push(line) })
  expect(process.exitCode).toBe(code)
  expect(lines.join('\n')).toMatch(/MMS home (is already owned|owner lease)/u) // not another failure
  expect(read()).toBe(before)
})
