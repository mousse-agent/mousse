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
import { BOT_CATALOGUE, BOT_CORE_TOOLS } from '../../src/shared/bots/personal/catalogue'
import { botStarterManifest } from '../../src/shared/bots/personal/manifest'
import { appToolRegistry, fakeAppToolHost } from '../run/appToolsFixture'
import { delegationFixture, type DelegationFixture } from '../run/delegationFixture'
import { disposeFixtures, memoryFixture } from './memory/memoryFixture'

// Before the catalogue, a bot with the owner's usual permissions (commands, browser, threads, profiler) said hello in
// about 87,300 characters on Codex and Pi (57 tools in full) and 27,900 on Claude Code; with it, about 50,700 and 21,300
// (show_card is core: listed only in a group, Codex asked the owner instead of showing a card). The retry key every tool
// that changes something declares (clientRequestId) adds about 70 characters to each, about 170 to the tools Claude
// Code always loads.
// thread_send then grew by about 2,000 (its note intent, attention, runId and interrupt, with the delivery states a note
// reports) and thread_archive by about 360 (it unarchives, and archives another thread), so the chat lane on Codex and
// Pi now says hello in about 55,100 characters and the run lane in about 53,900.
// "Use the computer" (its catalogue group and its line in what the owner allows) adds about 100 to each.
// The open items (their three lines of instructions with the stages, and item_save and item_list in full on every
// provider), with report_bug and the thread-link line that came beside them, bring the chat lane to about 59,200 on
// Codex and Pi and 25,550 on Claude Code.
// The line that browser screenshots show to the owner by themselves, and Other… on question_ask, add about 150 to each.
// The chat's own quick calls (its line on the web, secret_fetch and MCP tools with their budgets, and what stays work's)
// add about 350 to the chat lane, escalate's card name about 75, and thread_create's hidden (a thread an agent starts
// stays out of the sidebar) about 560 on Codex and Pi: the chat lane there says hello in about 60,050 characters.
// thread_archive on another computer's threads (its qualified id, its busy retry and replay) adds about 610 on Codex and
// Pi, to about 60,660.
// memory_save's line on dates (without today's, each entry shows it) adds about 70, and thread_archive naming what
// archiving would stop (a turn, a background command, a wake-up, a question) about 170: the chat lane on Codex and Pi
// says hello in about 61,010 characters.
// Command approval and quiet-turn guidance bring the largest cases to 61,720 and 26,309.
// The power lines' own heading ("What you can ask for", so an owner's edit of Mousse's text never holds them) adds about
// 20: the chat lane on Codex and Pi says hello in about 62,015 characters, on Claude Code about 26,603.
// What bots call the owner (the base line on using only the situation's name, and save_owner_name, core so the chat on
// Codex and Pi has it without a lookup) adds about 650: the chat lane on Codex and Pi says hello in about 62,665 characters.
// Thread links carrying their computer (#2516, remote_thread_not_found and remote_thread_gone explanations in REMOTE_REACH)
// add about 566 across the core thread tools: the chat lane on Codex and Pi says hello in about 63,231 characters.
// Continuing an owner ask under assigned work (#2546), `#` thread tags (#2535), local server asks (#2538), Keep allowing
// allowances and public web tools (#2536), and `/secform` guidance (#2539) bring the chat lane on Codex and Pi to about
// 64,186 characters.
// asks_save in the core set (it was a lookup away in the memory group), thread_create's No project and asks_save words,
// and work's brief beside a thread's message bring the chat lane on Codex and Pi to about 64,874 characters.
// Waiting on a thread until it is done, its turn or its archive (#2665) added about 630; saying it once, in wake's on,
// rather than three times brings the chat lane on Codex and Pi back to about 64,980 characters.
// `claude` raised from 26_700 for the owner-consent secrets sentence (#3133), which is longer on purpose.
const CEILING = { codexPi: 65_000, claude: 26_850 } as const

let fx: DelegationFixture | undefined
afterEach(() => {
  fx?.dispose()
  fx = undefined
  disposeFixtures()
})

const starter = botStarterManifest()
const EVERYTHING = { ...starter, tools: [...starter.tools, 'shell'], appTools: [...starter.appTools, 'browser', 'threads', 'profiler', 'themes', 'schedules', 'secrets', 'quick_actions'] }
type Listed = ReturnType<typeof listedTool>
const size = (tools: readonly Listed[]) => tools.reduce((sum, tool) => sum + tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema ?? {}).length, 0)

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
  it.each(['chat', 'run'] as const)('on Codex and Pi, the %s lane lists only core tools', (lane) => {
    const { listed } = hello(lane, 'use_tool')
    expect(listed.map((tool) => tool.name).filter((name) => !BOT_CORE_TOOLS.includes(name))).toEqual([])
  })

  it.each(['chat', 'run'] as const)('on Codex and Pi, the %s lane stays under the ceiling', (lane) => {
    const { listed, system } = hello(lane, 'use_tool')
    expect(system.length + size(listed)).toBeLessThanOrEqual(CEILING.codexPi)
  })

  it.each(['chat', 'run'] as const)('on Claude Code, the %s lane stays under the ceiling: tool_catalogue and memory loaded, the rest by name', (lane) => {
    const { listed, system } = hello(lane, 'search')
    const loaded = listed.filter((tool) => tool._meta?.['anthropic/alwaysLoad'])
    expect(loaded.map((tool) => tool.name)).toContain('tool_catalogue')
    // A deferred tool is shown by its full name only (mcp__mousse__<name>).
    const names = listed.filter((tool) => !loaded.includes(tool)).reduce((sum, tool) => sum + `mcp__mousse__${tool.name}`.length, 0)
    expect(system.length + size(loaded) + names).toBeLessThanOrEqual(CEILING.claude)
  })

  it('every tool a bot can be listed is in the core set or in exactly one group', () => {
    const listed = new Set([...hello('chat', 'search').listed, ...hello('run', 'search').listed].map((tool) => tool.name))
    const homes = (name: string) => (BOT_CORE_TOOLS.includes(name) ? 1 : 0) + BOT_CATALOGUE.filter((group) => group.tools.includes(name)).length
    // request_answer has two homes, as the two tools it replaced had: answering an approval in a thread (threads) and
    // passing the owner's answer on to work (work). A bot reading either group finds it there.
    expect([...listed].filter((name) => homes(name) !== (name === 'request_answer' ? 2 : 1))).toEqual([])
  })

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
