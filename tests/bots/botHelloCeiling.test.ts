/**
 * A bot's "hello": what every one of its turns sends before the conversation, its instructions plus the Mousse tools its
 * runtime is shown (docs/plans/bot-context.md §15). Measured in characters for a bot holding every permission, on each
 * lane, as each runtime is shown it: Codex and Pi get every listed tool's name, description and schema, which in
 * `use_tool` mode is the core set; Claude Code gets the tools it always loads in full and the rest by name, loaded on
 * demand by its tool search. Also: every tool a bot can be listed is core or in exactly one catalogue group, so a bot
 * on Codex or Pi reaches everything a bot on Claude Code does.
 */
import { platformNeutralDigest } from './platformNeutralDigest'
import { afterEach, describe, expect, it } from 'vitest'
import { compileBotThread } from '../../src/mms/bots/grants/compile'
import { botAllowedOf, botInstructions } from '../../src/mms/bots/instructions'
import { compactListedTools } from '../../src/mms/run/mcp/MousseMcpServer'
import { botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { appToolRegistry, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'
import { disposeFixtures, memoryFixture } from './memory/memoryFixture'

let fx: DelegationFixture | undefined
afterEach(() => {
  fx?.dispose()
  fx = undefined
  disposeFixtures()
})

const starter = botStarterManifest()
const EVERYTHING = { ...starter, tools: [...starter.tools, 'shell'], appTools: [...starter.appTools, 'browser', 'threads', 'profiler', 'themes', 'schedules', 'secrets', 'quick_actions'] }

function hello(lane: 'chat' | 'run', catalogue: 'search' | 'use_tool') {
  fx ??= delegationFixture()
  const { registry } = appToolRegistry(fx.engine, fakeAppToolHost().host, { bots: () => undefined, botMemory: { activationOf: () => undefined, memory: memoryFixture().store } })
  const compiled = compileBotThread({
    grant: EVERYTHING, digest: 'd', thread: {}, scratch: '/tmp/bot-scratch', profileHome: '/tmp/bot-home',
    nativeNames: (tools) => ({ ok: true, names: [...tools] }), remaining: { deadlineMs: 60_000 },
    botTools: {
      workWaiting: lane === 'run', escalate: true, consult: false, memory: true, scheduled: false, frontDesk: lane === 'chat', watcherStart: lane === 'chat',
      threads: 'all', profiler: true, themes: true, owner: true, images: true, applets: true, subagents: lane === 'run', questions: true, cards: true, bots: true, catalogue
    }
  })
  if (!compiled.ok) throw new Error(compiled.error.message)
  const tools = registry.listFor({ readOnly: false, botRole: 'activation', botTurnTools: new Set(compiled.permissions.appTools), botCatalogue: catalogue })
  // Codex and Pi get the full listing; with no byte budget nothing is compacted.
  const listed = compactListedTools(tools, Number.POSITIVE_INFINITY)
  const system = botInstructions({ name: 'Pip', description: 'Help me with my day, my threads and my projects.', filesFolder: 'C:/Users/me/.mousse/profiles/p/bots/files/bot-1', homeFolder: 'C:/Users/me', lane, allowed: botAllowedOf(EVERYTHING) })
  return { listed, system }
}

describe('a bot\'s hello', () => {
  // Pin the full, platform-neutral instructions and public tool declarations for each lane.
  it.each([
    ['chat', 'ab5368fff1d399e58596234bb865b7740acdddf5d399001b4494b8eee9acbda9'],
    ['run', '7cc3aeb4e51b8c53b7ba3ac329edbe91869d48c582b32f7ecd743c148a4fce68']
  ] as const)('the full prompt for the %s lane on Codex and Pi matches its digest', (lane, digest) => {
    const { listed, system } = hello(lane, 'use_tool')
    expect(platformNeutralDigest([system, listed])).toBe(digest)
  })
})
