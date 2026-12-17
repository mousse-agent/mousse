/**
 * A bot asks its owner to set up computer use from any of its work: its run holds `computer_use_request` only with
 * "use the computer" and the owner's tools of a main turn, and a call (directly, or through `use_tool`) runs in any such
 * run, a schedule's or a reminder's included. Its catalogue says which: ask, or ask for the permission.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { BOT_COMPUTER_PERMISSION, botStarterManifest } from '../../src/shared/bots/personal/manifest'

const base = mkdtempSync(join(tmpdir(), 'mousse-bot-computer-request-'))
afterAll(() => rmSync(base, { recursive: true, force: true }))

const JOB: CompileInput['botTools'] = {
  workWaiting: false, escalate: true, consult: false, memory: true, scheduled: false, frontDesk: false, watcherStart: false, threads: 'read', profiler: false,
  themes: false, owner: true, tasks: true, images: false, applets: false, subagents: true, questions: false, cards: false, bots: false
}

function compiled(opts: { computer?: boolean; botTools?: CompileInput['botTools'] }) {
  const starter = botStarterManifest()
  const grant = { ...starter, appTools: [...starter.appTools, ...(opts.computer === false ? [] : [BOT_COMPUTER_PERMISSION])] }
  const scratch = join(base, 'scratch', Math.random().toString(36).slice(2))
  mkdirSync(scratch, { recursive: true })
  const result = compileBotThread({
    grant, digest: botManifestDigest(grant), thread: {}, scratch, profileHome: base,
    nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 600_000 }, botTools: opts.botTools ?? JOB
  })
  if (!result.ok) throw new Error(result.error.message)
  return result
}

describe('which bot turns hold the setup request', () => {
  it.each([
    ['a main run with "use the computer"', { computer: true }, true],
    ['a main run without it', { computer: false }, false],
    ['the chat (its computer is its work\'s)', { botTools: { ...JOB, frontDesk: true } }, false],
    ['a subagent', { botTools: { escalate: false, consult: false, subagent: true, tasks: true } as CompileInput['botTools'] }, false],
    ['a consult', { botTools: { escalate: false, consult: false } as CompileInput['botTools'] }, false]
  ] as const)('%s: %s', (_name, opts, holds) => {
    const { permissions, policy } = compiled(opts)
    expect(permissions.appTools.includes('computer_use_request')).toBe(holds)
    expect((policy.tools?.allow ?? []).includes('computer_use_request')).toBe(holds)
  })
})
