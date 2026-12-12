/**
 * The hold rule for a bot's subagents (docs/bots.md, "Subagents of work", "How each runtime holds a subagent"): a
 * subagent is never held less tightly than its work. The work may run a subagent on another of the owner's entries, and
 * the runtimes hold a bot differently, so for the work's entry and the subagent's entry on this computer this compares,
 * power by power, what the facts the drivers and docs already hold say each runtime lets a bot's turn reach. Types and
 * pure functions only, browser-safe.
 */

/** A runtime that can hold a bot: Claude Code, Codex, Pi, Antigravity, OpenCode. */
export type BotRuntimeKind = 'claude' | 'codex' | 'pi' | 'antigravity' | 'opencode'

/**
 * How a provider entry holds a bot's turn here now: its runtime, how far its commands reach under the bot's command
 * sandbox as the resolver reads it for that entry (docs/plans/bot-sandbox-setting.md), and its hosted web search.
 */
export interface BotRuntimeHold {
  runtime: BotRuntimeKind
  /**
   * How far the entry's commands reach for this bot: open with the sandbox off (`BOT_COMMANDS_OPEN`), the sandbox's
   * reach when it holds them, or `none` when its sandbox is on but can't start here (no command runs).
   */
  commands: BotCommandHold | 'none'
  /**
   * Codex: whether its hosted web search can be switched off for a bot's turn without the web (`web_search = "disabled"`
   * in the thread's config, honoured by every Codex read so far), or is offered whatever the bot holds.
   */
  hostedSearch?: 'off_without_web' | 'always'
}

/**
 * How far a bot's commands reach on a runtime, each measure ordered from tightest:
 * - `reads`: 0 the system's own folders and the bot's folders; 1 everything but the home folder; 2 everything but
 *   Mousse's own data; 3 everything the computer's user can read.
 * - `writes`: 0 the bot's folders; 1 everything but Mousse's own data; 2 everything.
 * - `network`: whether a command reaches the network.
 */
export interface BotCommandHold {
  reads: 0 | 1 | 2 | 3
  writes: 0 | 1 | 2
  network: boolean
  /** Its network is the public web only (through Mousse's proxy), not this computer's network. */
  publicOnly?: boolean
  /** Restricted Claude Code on Linux also opens /tmp, which Codex closes. */
  sharedTemp?: boolean
}

/** No sandbox at all: commands with the sandbox off, and what an unknown runtime is taken to be (it fails closed). */
export const BOT_COMMANDS_OPEN: BotCommandHold = Object.freeze({ reads: 3, writes: 2, network: true })

/** The reach of `hold`'s commands: none when they can't run, and an unknown runtime's as open. */
export function commandReach(hold: BotRuntimeHold | undefined): BotCommandHold | 'none' {
  return hold ? hold.commands : BOT_COMMANDS_OPEN
}

/**
 * Whether commands held by `sub` reach no further than commands held by `work`, on every measure. A subagent whose
 * commands can't run is within anything; one whose commands run is never within work whose commands can't.
 */
export function commandsWithin(sub: BotCommandHold | 'none', work: BotCommandHold | 'none'): boolean {
  if (sub === 'none') return true
  if (work === 'none') return false
  return sub.reads <= work.reads && sub.writes <= work.writes && (!sub.network || (work.network && (!work.publicOnly || sub.publicOnly === true))) && (!sub.sharedTemp || work.sharedTemp === true || work.reads > 0)
}

/**
 * What a turn without the web still reaches of it on a runtime: nothing, or a hosted search the runtime offers whatever
 * the bot holds and no thread can switch off. With the web granted, every runtime reaches it only through Mousse's own
 * web tools and a hosted search beside them, which the grant already allows.
 */
export function webWithoutGrant(hold: BotRuntimeHold | undefined): 'none' | 'hosted' {
  if (!hold) return 'hosted'
  return hold.runtime === 'codex' && hold.hostedSearch !== 'off_without_web' ? 'hosted' : 'none'
}

/** A power the rule compares. The browser, the owner's MCP tools and skills are held the same on every runtime. */
export type BotHeldPower = 'shell' | 'web' | 'browser' | 'mcp' | 'skills'

/** What the rule decided for one power: the subagent has it as the work does, runs without it, or can't start there. */
export type BotHoldDecision = 'same' | 'withheld' | 'refused'

export interface BotSubagentHold {
  /** One decision per power the work's turn holds (and the web, which matters when it doesn't). */
  decisions: Partial<Record<BotHeldPower, BotHoldDecision>>
  /** The powers the subagent is compiled without. */
  withheld: BotHeldPower[]
  /** The power that can't be withheld on the subagent's runtime: nothing starts there. */
  refused?: BotHeldPower
}

/**
 * The rule, for one subagent: for the work's entry and the subagent's entry here, each power the work's turn holds is
 * kept when the subagent's runtime holds it at least as tightly, withheld when it holds it less tightly and can run
 * without it, and refuses the start when it can't. Commands can be withheld on every runtime (each runs with no command
 * tool). The web matters only when the work has none: a runtime whose hosted search can't be switched off refuses then.
 * The browser, MCP tools and skills (Mousse's own tools on every runtime) are the same everywhere. The same entry is always the same; an unknown runtime is held as tightly as nothing.
 */
export function subagentHold(input: {
  work: BotRuntimeHold | undefined
  sub: BotRuntimeHold | undefined
  sameEntry: boolean
  /** What the work's turn holds now. */
  holds: { shell: boolean; web: boolean; browser?: boolean; mcp?: boolean; skills?: boolean }
}): BotSubagentHold {
  const decisions: Partial<Record<BotHeldPower, BotHoldDecision>> = {}
  const { holds } = input
  for (const power of ['browser', 'mcp', 'skills'] as const) if (holds[power]) decisions[power] = 'same'
  if (input.sameEntry) {
    if (holds.shell) decisions.shell = 'same'
    decisions.web = 'same'
    return { decisions, withheld: [] }
  }
  if (holds.shell) {
    const within = commandsWithin(commandReach(input.sub), commandReach(input.work))
    decisions.shell = within ? 'same' : 'withheld'
  }
  decisions.web = holds.web || webWithoutGrant(input.sub) === 'none' || webWithoutGrant(input.work) === 'hosted' ? 'same' : 'refused'
  const withheld = (Object.entries(decisions) as Array<[BotHeldPower, BotHoldDecision]>).filter(([, decision]) => decision === 'withheld').map(([power]) => power)
  const refused = (Object.entries(decisions) as Array<[BotHeldPower, BotHoldDecision]>).find(([, decision]) => decision === 'refused')?.[0]
  return { decisions, withheld, ...(refused ? { refused } : {}) }
}

/** A power in the owner's words, as About and the asks name it. */
export const BOT_HELD_POWER_TEXT: Readonly<Record<BotHeldPower, string>> = {
  shell: 'run commands',
  web: 'the web',
  browser: 'use the browser',
  mcp: 'your MCP tools',
  skills: 'skills'
}
