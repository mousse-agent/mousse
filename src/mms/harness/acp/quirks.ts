/**
 * How one agent departs from plain ACP. Presets carry their own quirks; an agent Mousse knows
 * nothing about gets none.
 */
export interface AcpQuirks {
  /** Offer client fs (`fs/read_text_file`, `fs/write_text_file`) inside the workspace, with write approval. */
  clientFs?: boolean
  /** Reopen a saved session with `session/resume` whatever the agent advertises (else load, then resume). */
  preferResume?: boolean
  /** Send the Mousse MCP server over the stdio bridge even when the agent advertises HTTP. */
  mcp?: 'auto' | 'stdio'
  /** Refuse an `initialize` answer of another protocol version (else it is read by its shape). */
  strictProtocol?: boolean
  /**
   * The model is always set through this select config option, and only a listed model runs
   * (else the model control the session offers, and the agent's default when it offers none).
   */
  modelConfigId?: string
  /** Its npm package needs its install scripts (Mousse installs npm agents with `--ignore-scripts`). */
  allowInstallScripts?: boolean
  /**
   * From this `agentInfo.version` on, the agent folds a `session/prompt` sent while another one runs into the running
   * work (Antigravity 1.5.0): the running prompt answers at once and the new one carries the rest of the turn. A steer
   * then goes in that way, with no cancel. An older version, or an agent that refuses the second prompt, is cut and
   * restarted as any other ACP agent.
   */
  nativeSteerFrom?: string
  /**
   * The agent runs background commands (`run_command` left open at `end_turn`) and background subagents
   * (`invoke_subagent` whose launch completes before the child does) after `session/prompt` returns, then wakes up
   * out-of-turn with updates and tool calls when they finish (Antigravity `agy acp`). Mousse tracks that pending work
   * (`LiveProcessHost.backgroundWork`) and runs each reactive wakeup as a `provider-continuation` turn. agy 1.6 ends the
   * prompt that way only for an `IsDaemon` command: for any other command it sent to the background it holds
   * `session/prompt` open, with no update, until the command ends, so such a prompt gets the longer
   * `COMMAND_SILENCE_MS` window.
   */
  backgroundWork?: boolean
  /**
   * The agent answers a prompt Google refused until the account is verified with "⚠ Verification Required" as its
   * reply (Antigravity `agy` 1.5): that reply is the verification error, and a prompt's reply that may still be it is
   * held back while it streams (`acpVerificationReply`, `mayBeNoticeReply`).
   */
  verificationNotice?: boolean
  /**
   * The agent answers a prompt whose model request failed mid-turn with its notice as the reply's last line
   * ("⚠ NOT_FOUND (code 404): Requested entity was not found.", Antigravity `agy` 1.5) and ends it normally: that
   * reply is the provider's failure (`acpErrorNoticeReply`).
   */
  errorNotice?: boolean
  /**
   * Attach Mousse and relay MCP servers under stable thread-derived names (`mousse_<12hex>`, `mousse-relay_<12hex>`)
   * instead of bare names: agy 1.6.1 appends a random 8-hex suffix when two sessions share a process and overwrites
   * `.json` schema files across processes.
   */
  threadScopedMcp?: boolean
}

export const NO_QUIRKS: Readonly<AcpQuirks> = Object.freeze({})

/** Quirks of agents Mousse may meet as a generic command, by agent id. */
const KNOWN_QUIRKS: Readonly<Record<string, AcpQuirks>> = {
  // They drop injected HTTP MCP servers.
  'codex-acp': { mcp: 'stdio' },
  'pi-acp': { mcp: 'stdio' }
}

/** The quirks of `agentId`; unknown agents get none. */
export function quirksFor(agentId: string | undefined): AcpQuirks {
  return (agentId && Object.prototype.hasOwnProperty.call(KNOWN_QUIRKS, agentId) ? KNOWN_QUIRKS[agentId] : undefined) ?? NO_QUIRKS
}
