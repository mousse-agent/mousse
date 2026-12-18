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
import { listedTool } from '../../src/mms/run/mcp/MousseMcpServer'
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
  const listed = registry.listFor({ readOnly: false, botRole: 'activation', botTurnTools: new Set(compiled.permissions.appTools), botCatalogue: catalogue }).map(listedTool)
  const system = botInstructions({ name: 'Pip', description: 'Help me with my day, my threads and my projects.', filesFolder: 'C:/Users/me/.mousse/profiles/p/bots/files/bot-1', homeFolder: 'C:/Users/me', lane, allowed: botAllowedOf(EVERYTHING) })
  return { listed, system }
}

describe('a bot\'s hello', () => {
  // The full prompt profile (every connection's until the compact one is switched on) says hello exactly as before it:
  // these digests are the default branch's at 195f35b21 (#2935 reworded thread_create's kinds), with the voice group and
  // its tools added (#3013), and the browser shared with the owner (one tab list, a session per turn), platform-neutral (`platformNeutralDigest`), and
  // the owner-consent secrets sentence (#3133), and the browser guidance that states facts instead of steering (a page
  // that opened is never a failure; screenshots are saved, not sent by themselves).
  it.each([
    ['chat', 'e41cd456f5ab1172fa7e19fd77c21c069af63b646711ed55545a2290162dddcd'],
    ['run', '407da48a0536dde3f13e46d708269dda00057f66650fa6671fba8630dd557aff']
  ] as const)('with the full prompt profile, the %s lane on Codex and Pi says exactly what it did', (lane, digest) => {
    const { listed, system } = hello(lane, 'use_tool')
    expect(platformNeutralDigest([system, listed])).toBe(digest)
  })
})
