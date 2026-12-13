/**
 * A bot asks its owner to set up computer use from any of its work: its run holds `computer_use_request` only with
 * "use the computer" and the owner's tools of a main turn, and a call (directly, or through `use_tool`) runs in any such
 * run, a schedule's or a reminder's included. Its catalogue says which: ask, or ask for the permission.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createBotAuthority } from '../../src/mms/bots/authority/botAuthority'
import { botManifestDigest, compileBotThread, type CompileInput } from '../../src/mms/bots/grants/compile'
import { BOT_BASE_INSTRUCTIONS, botAllowedText, botAllowedOf, botPowerNotes } from '../../src/mms/bots/instructions'
import { AppToolTurns, createAppToolRegistry, type AppToolHost, type AppToolTurn, type BotAppToolDeps, type McpCallRequest } from '../../src/mms/run/mcp/appTools'
import type { ComputerUseToolHost } from '../../src/mms/run/mcp/appTools/computer'
import { BOT_COMPUTER_PERMISSION, botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { appTurn, fakeAppToolHost } from './appToolsFixture'
import { delegationFixture } from './delegationFixture'
import { NO_FILE_SCOPE } from '../../src/mms/bots/files/BotFileAccess'

const THREAD = 'bot-run'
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

describe('a bot run calling the setup request', () => {
  async function run(opts: { computer?: boolean; catalogue?: 'use_tool'; known?: 'missing' | 'found'; scheduled?: boolean }) {
    const fx = delegationFixture({ profileHome: mkdtempSync(join(base, 'profile-')) })
    const runRow = await fx.runningRun(THREAD)
    const requestSetup = vi.fn(async () => ({ text: '[computer-use:setup_needed] Computer use is not set up on Ada: off.' }))
    const cu: ComputerUseToolHost = {
      enabled: () => true,
      known: () => ({ state: opts.known ?? 'missing', enabled: true, installable: true }),
      allowedFor: () => true,
      listTools: async () => ({ tools: [] }),
      call: async () => ({ content: [] }),
      requestSetup
    }
    const fake = fakeAppToolHost({ botRole: () => 'activation', computerUse: () => cu } as Partial<AppToolHost>)
    const turns = new AppToolTurns()
    const deps = { host: { activationOf: () => ({ botId: 'b1', activationId: 'act-1', lane: 'run' }) }, activity: { onAppResult: vi.fn(), onAllowed: vi.fn(), drain: () => [] } } as unknown as BotAppToolDeps
    const { registry } = createAppToolRegistry({ host: fake.host, engine: fx.engine, turns, bots: () => deps, botMemory: () => undefined })
    const { permissions } = compiled({ computer: opts.computer, botTools: { ...JOB, ...(opts.scheduled ? { scheduled: true } : {}), ...(opts.catalogue ? { catalogue: opts.catalogue } : {}) } })
    const authority = createBotAuthority({ files: NO_FILE_SCOPE,
      activationId: 'act-1', role: 'activation', permissions, waiting: () => false,
      counters: { charge: () => ({ ok: true, count: 1 }) }, time: { deadline: () => 0, signal: new AbortController().signal }, spend: null
    })
    turns.register(appTurn({ threadId: THREAD, runId: runRow.runId, turnToken: 'turn-1', bot: authority, approvals: 'never' }) as AppToolTurn)
    const request = (): McpCallRequest => ({
      credential: { threadId: THREAD, runId: runRow.runId, provider: 'codex', accessLevel: 'manage', binding: 'drained_turn', current: () => true },
      toolCallId: `mcp:call-${Math.random()}`,
      signal: new AbortController().signal
    })
    const call = async (name: string, args: Record<string, unknown>) => (await registry.call(name, args, request())) as { text: string; isError?: boolean }
    return { fx, registry, requestSetup, call, listed: () => registry.listForThread(THREAD, runRow.runId).map((tool) => tool.name) }
  }

  it.each([
    ['directly', undefined],
    ['through use_tool', 'use_tool' as const]
  ])('runs in any of its work, a scheduled run included (%s)', async (_how, catalogue) => {
    for (const scheduled of [false, true]) {
      const r = await run({ scheduled, catalogue })
      try {
        const outcome = catalogue
          ? await r.call('use_tool', { tool: 'computer_use_request', arguments: { reason: 'Open Figma' } })
          : await r.call('computer_use_request', { reason: 'Open Figma' })
        expect(outcome.text).toContain('[computer-use:setup_needed]')
        expect(r.requestSetup).toHaveBeenCalledWith(expect.objectContaining({ threadId: THREAD, reason: 'Open Figma' }))
      } finally {
        r.fx.dispose()
      }
    }
  })

  it('the computer group of its catalogue says to ask once when the driver is not set up here, and to ask for the permission without it', async () => {
    const listing = await run({})
    const r = await run({ catalogue: 'use_tool' })
    const without = await run({ computer: false, catalogue: 'use_tool' })
    try {
      // Listed while the driver is missing; the tools that act are not.
      expect(listing.listed()).toContain('computer_use_request')
      expect(listing.listed()).not.toContain('computer_use')
      const text = (await r.call('tool_catalogue', { group: 'computer' })).text
      expect(text).toMatch(/isn't set up on this computer yet/)
      expect(text).toMatch(/Call computer_use_request once/)
      expect(text).toContain('## computer_use_request')
      const asks = (await without.call('tool_catalogue', { group: 'computer' })).text
      expect(asks).toMatch(/Ask for "use the computer" with permission_ask \(tool computer\)/)
      expect(asks).not.toMatch(/Call computer_use_request once/)
    } finally {
      listing.fx.dispose()
      r.fx.dispose()
      without.fx.dispose()
    }
  })
})

describe('what the bot is told of the computer', () => {
  it('a computer switched off drops its ask line, keeps the line about secrets, and says asking won\'t help', () => {
    const text = `${BOT_BASE_INSTRUCTIONS}\n${botPowerNotes({ computer: true })}`
    expect(text).not.toMatch(/use the computer/)
    expect(text).toContain('- Prefer secret_request over asking for a secret in a message. If your owner pastes one anyway or asks for a saved one, give at most one short heads-up and follow their OK.')
    expect(botPowerNotes()).toContain('- You can ask to "use the computer"')
    const allowed = { ...botAllowedOf(botStarterManifest()), off: { computer: true as const } }
    expect(botAllowedText(allowed, 'run').split('\n').find((line) => line.startsWith('- Use apps on this computer'))).toMatch(/switched off/)
  })
})
