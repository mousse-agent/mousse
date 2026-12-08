/**
 * The hold rule for a bot's subagents (docs/bots.md, "How each runtime holds a subagent"): a subagent is never held less
 * tightly than its work. Each entry's commands reach as far as the bot's command sandbox lets them on that entry here
 * (docs/plans/bot-sandbox-setting.md): open with the sandbox off, the sandbox's reach when it holds them, or none when it
 * is on but can't start. Power by power, a subagent's power is kept as the work has it, withheld (its entry would hold it
 * less tightly and can run without it), or refused (it can't run without it there).
 *
 * The inputs, listed first (test-the-claim §4):
 * - commands on an entry: off (open), held on Linux by Claude Code (with its shared /tmp) or by Codex / Mousse's runner,
 *   held on macOS by Claude Code (everything but the home folder), held on Windows by Codex (reads everything), each with
 *   the network blocked or open, and unavailable (none);
 * - powers: run commands, the web granted or not (Codex's hosted search switched off for a bot without the web, or
 *   offered whatever it holds), the browser, MCP tools, skills;
 * - the same entry, another entry, an entry with no sandbox adapter.
 */
import { describe, expect, it } from 'vitest'
import { BOT_COMMANDS_OPEN, commandsWithin, subagentHold, type BotCommandHold, type BotHoldDecision, type BotRuntimeHold } from '../../src/shared/bots/personal/subagentHold'

const reach = (reads: BotCommandHold['reads'], network: boolean, sharedTemp?: true): BotCommandHold => ({ reads, writes: 0, network, ...(sharedTemp ? { sharedTemp } : {}) })
const ENTRIES = {
  off: BOT_COMMANDS_OPEN,
  'linux claude, blocked': reach(0, false, true),
  'linux claude, open': reach(0, true, true),
  'linux codex, blocked': reach(0, false),
  'linux codex, open': reach(0, true),
  'mac claude, blocked': reach(1, false),
  'windows codex, blocked': reach(3, false),
  'windows codex, open': reach(3, true),
  unavailable: 'none'
} as const satisfies Record<string, BotCommandHold | 'none'>
type Entry = keyof typeof ENTRIES
const hold = (entry: Entry): BotRuntimeHold => ({ runtime: 'claude', commands: ENTRIES[entry] })

const S: BotHoldDecision = 'same'
const W: BotHoldDecision = 'withheld'

/** Commands: what a subagent on the column's entry gets when its work, on the row's entry, may run commands. */
const COMMANDS: Array<[work: Entry, sub: Entry, decision: BotHoldDecision]> = [
  // The sandbox off for the bot: every entry is open, so a subagent is never looser.
  ['off', 'off', S],
  ['off', 'linux codex, open', S],
  ['off', 'unavailable', S],
  // A held work: a subagent held at least as tightly keeps commands; an open one, or one with the network, loses them.
  ['linux codex, blocked', 'linux codex, blocked', S],
  ['linux codex, blocked', 'linux codex, open', W],
  ['linux codex, blocked', 'off', W],
  ['linux codex, open', 'linux codex, blocked', S],
  ['linux codex, open', 'linux claude, open', W],
  ['linux claude, blocked', 'linux codex, blocked', S],
  ['linux claude, open', 'linux codex, open', S],
  ['mac claude, blocked', 'linux codex, blocked', S],
  ['linux codex, blocked', 'mac claude, blocked', W],
  ['windows codex, blocked', 'mac claude, blocked', S],
  ['windows codex, open', 'windows codex, blocked', S],
  ['windows codex, blocked', 'windows codex, open', W],
  // A sandbox that can't start runs no command: below it nothing may run one, and it is within anything.
  ['unavailable', 'linux codex, blocked', W],
  ['unavailable', 'off', W],
  ['unavailable', 'unavailable', S],
  ['linux codex, blocked', 'unavailable', S]
]

describe('a subagent is never held less tightly than its work', () => {
  it.each(COMMANDS)('commands: work %s, subagent %s: %s', (work, sub, decision) => {
    const decided = subagentHold({ work: hold(work), sub: hold(sub), sameEntry: false, holds: { shell: true, web: true } })
    expect(decided.decisions.shell).toBe(decision)
    expect(decided.withheld.includes('shell')).toBe(decision === W)
    // Commands are never what refuses a start: every runtime runs with no command tool.
    expect(decided.refused).toBeUndefined()
  })

  it('the browser, MCP tools and skills are kept, and the web whether the work has it or not', () => {
    for (const work of Object.keys(ENTRIES) as Entry[])
      for (const sub of Object.keys(ENTRIES) as Entry[])
        for (const web of [true, false]) {
          const decided = subagentHold({ work: hold(work), sub: hold(sub), sameEntry: false, holds: { shell: false, web, browser: true, mcp: true, skills: true } })
          expect(decided.decisions).toEqual({ browser: S, mcp: S, skills: S, web: S })
          expect(decided.withheld).toEqual([])
        }
  })

  it("a runtime that searches the web whatever the bot holds refuses a subagent of work without the web, unless the work's own runtime does too", () => {
    const alwaysSearches: BotRuntimeHold = { runtime: 'codex', commands: ENTRIES['linux codex, blocked'], hostedSearch: 'always' }
    for (const work of [hold('linux claude, blocked'), { runtime: 'pi', commands: BOT_COMMANDS_OPEN } as BotRuntimeHold, { runtime: 'codex', commands: ENTRIES['linux codex, blocked'], hostedSearch: 'off_without_web' } as BotRuntimeHold]) {
      expect(subagentHold({ work, sub: alwaysSearches, sameEntry: false, holds: { shell: false, web: false } }), work.runtime).toMatchObject({ refused: 'web', decisions: { web: 'refused' } })
      // The control: with the web granted, it starts.
      expect(subagentHold({ work, sub: alwaysSearches, sameEntry: false, holds: { shell: false, web: true } }).refused).toBeUndefined()
    }
    expect(subagentHold({ work: alwaysSearches, sub: alwaysSearches, sameEntry: false, holds: { shell: false, web: false } }).refused).toBeUndefined()
  })

  it('the same entry is always the same', () => {
    for (const entry of Object.keys(ENTRIES) as Entry[])
      expect(subagentHold({ work: hold(entry), sub: hold(entry), sameEntry: true, holds: { shell: true, web: false } }).withheld).toEqual([])
  })

  it('an entry with no sandbox adapter is held as tightly as nothing: commands withheld under a held work, and no start without the web', () => {
    expect(subagentHold({ work: hold('linux claude, blocked'), sub: undefined, sameEntry: false, holds: { shell: true, web: false } })).toMatchObject({ withheld: ['shell'], refused: 'web' })
    // Within open work it runs as the work does.
    expect(commandsWithin(BOT_COMMANDS_OPEN, BOT_COMMANDS_OPEN)).toBe(true)
  })
})
