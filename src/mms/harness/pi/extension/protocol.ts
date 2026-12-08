import type { Api, Model } from '@earendil-works/pi-ai'
import type { BotSandboxUnavailable } from '../../../../shared/bots/personal/sandbox'

/**
 * What Mousse's Pi extension and the Pi RPC engine say to each other over the engine's local
 * bridge (`harness/pi/bridge.ts`): JSON over HTTP on `127.0.0.1`, every request with the
 * process's bearer. Type-only; shared by both sides.
 */

/** `MOUSSE_PI_BRIDGE` (set by the engine, deleted from the extension's `process.env` at load). */
export interface PiBridgeAddress {
  /** `http://127.0.0.1:<port>`; endpoints are `<url>/pi/<name>`. */
  url: string
  /** Bearer of this process; it names the process to the engine. */
  token: string
}

export const PI_BRIDGE_ENV = 'MOUSSE_PI_BRIDGE'

/** The instance's provider, as the factory registers it. */
export interface PiCatalogProvider {
  id: string
  name?: string
  /** A provider pi-ai ships (`builtinProviders()`); otherwise a Mousse custom provider built with the stock APIs. */
  builtin: boolean
  baseUrl?: string
  headers?: Record<string, string>
  /** The full Mousse catalogue of the provider (live lists, overlays, custom models). */
  models: Model<Api>[]
  /**
   * A local server (`pi:local-<slug>`): every request goes only to `origin`, never follows a redirect, carries no
   * `Authorization` when `keyless`, and gets `extraBody` merged into its chat body (`providers/local/http.ts`).
   */
  pin?: { origin: string; keyless: boolean; extraBody?: Record<string, unknown> }
}

/** `/pi/catalog`. */
export interface PiCatalogResponse {
  provider: PiCatalogProvider
  /**
   * The stored API key, answered to the first catalogue request of a process only (the factory's):
   * it never travels in the environment, the arguments or a file.
   */
  apiKey?: string
  catalogRevision: number
}

/** `/pi/ready`, posted at every `session_start` once every provider is guarded. */
export interface PiReadyRequest {
  /** Provider ids whose registration is a guarded one. */
  guarded: string[]
  /** `AWS_MAX_ATTEMPTS` and `AWS_RETRY_MODE` as the extension's own process sees them. */
  aws: { maxAttempts: string | null; retryMode: string | null }
  /** `session_start` reason (`startup`, `resume`, `fork`, …). */
  reason: string
}

/** A Mousse tool as Pi registers it for a turn. */
export interface PiTurnTool {
  name: string
  description: string
  /** JSON Schema of the tool's input. */
  parameters: Record<string, unknown>
  /** `delegation` tools register with `executionMode: 'sequential'`. */
  class: 'read' | 'mutation' | 'delegation'
  /**
   * A catalogue turn's catalogued tool (docs/plans/local-tool-catalogue.md): registered and active, so a direct call of
   * it runs, but its declaration is left out of every request (`use_tool`'s `prepareLoadout`).
   */
  hidden?: true
}

/** `/pi/turn`, fetched at `before_agent_start`. */
export interface PiTurnResponse {
  /** The turn's token: stamped on every Mousse MCP call as `_mousse_turn` and sent to the gate. */
  attemptToken: string
  /** Appended to Pi's system prompt for the turn. */
  sessionInstructions: string
  /** Replaces Pi's system prompt for the turn (an agent definition's, Mousse's tool instructions after it). */
  systemPrompt?: string
  tools: PiTurnTool[]
  /** Pi's built-in tools active this turn (read-only ones for read-only children). */
  activeBuiltins: string[]
  /** The Mousse MCP server and the thread's bearer; null: no Mousse tools. */
  mcp: { url: string; token: string } | null
  /** Re-register the instance provider when it changed since the factory's catalogue. */
  catalogRevision: number
  /** A bot's turn: how its `bash` runs (its command sandbox, read for the turn). Absent: not a bot's turn. */
  commandSandbox?: PiCommandSandbox
  /**
   * The thread's tool catalogue is on: `use_tool` hides the catalogued tools' declarations, runs one call at a time, and
   * a call Pi refuses before the gate is charged (`/pi/charge`) and its text answered by the catalogue.
   */
  catalogue?: true
  /**
   * A compact bot turn (docs/plans/bot-context.md §15): Pi's file tools are declared slim (`slimBuiltins.ts`), each
   * still checked and run by Pi's own definition. Absent: Pi's own declarations.
   */
  slimBuiltins?: true
  /**
   * The thread compacts its context: older tool results are cleared once the context passes half the window
   * (`toolOutputClearing.ts`). `sizeTokens`: the thread's Compact context size, which the clearing scales to when
   * it is smaller than the model's window. Absent: compaction is off, and every result stays.
   */
  toolOutputClearing?: { sizeTokens?: number }
  /**
   * The user turned compaction off: Pi does not compact when its threshold is passed. An overflow and `/compact` still
   * compact.
   */
  compactionOff?: true
}

/**
 * How a bot's `bash` runs this turn (docs/plans/bot-sandbox-setting.md, "Mousse's own runner"):
 * - `open`: the sandbox is off; as the owner's own commands run (the filtered environment still applies);
 * - `held`: in Mousse's sandbox (`mousseHeldSpawn`) with these folders and network; `computer` names the bot's computer
 *   for what the bot is told when the sandbox fails to start;
 * - `unavailable`: no command runs; `refusal` is what the bot is told.
 */
export type PiCommandSandbox =
  | { kind: 'open' }
  | { kind: 'held'; network: 'blocked' | 'open'; writable: string[]; readOnly: string[]; computer: string; local?: { enter: string[] } }
  | { kind: 'unavailable'; refusal: string }

/** `/pi/sandbox`: a bot's held command whose sandbox failed to start, before the command ran (`heldStartFailure`). */
export interface PiSandboxRequest {
  failed: BotSandboxUnavailable
}

/** `/pi/gate`, at every `tool_call`. */
export interface PiGateRequest {
  attemptToken: string
  toolCallId: string
  toolName: string
  input: Record<string, unknown>
}

/**
 * `quiesce`: the call is a delegation (a `use_tool` of one, judged as the tool it names): the tool waits on `/pi/quiesce`
 * before it runs, as a delegation tool does.
 * `input`: arguments the call must run with instead of its own (a read-only child's path, resolved
 * the way Pi resolves it and checked); the extension applies them before the tool runs.
 */
export type PiGateResponse = { allow: true; input?: Record<string, unknown>; quiesce?: true } | { allow: false; reason: string }

/**
 * `/pi/charge`, on a catalogue turn: a call Pi refused before the gate saw it (an unknown name, arguments that failed
 * its check or did not parse, a call of a message cut by the output limit), charged once to the run's tool-call limit
 * from Pi's `tool_execution_end`, which Pi awaits before it prepares the next call of the batch. `error` is Pi's text.
 */
export interface PiChargeRequest {
  attemptToken: string
  toolCallId: string
  toolName: string
  error: string
}

/** `rewrite`: the text the call's result gets instead of Pi's (the catalogue's answer); absent, Pi's stays. */
export interface PiChargeResponse {
  rewrite?: string
}

/**
 * `/pi/request`, before every model request the guarded wrapper lets through (agent requests,
 * compactions, summaries and Pi's own retries alike): Mousse charges it to the live turn's run and
 * may refuse it. Nothing is sent when it is refused or cannot be asked.
 */
export interface PiRequestRequest {
  /** The attempt token of the turn the extension last fetched ('' before the first); informational. */
  attemptToken: string
  kind: 'request'
  /**
   * What the request would spend (every `streamSimple` request; Mousse reserves it when the live
   * turn has token or USD limits). Prices and cap support are Mousse's own, from its catalogue.
   */
  spend?: PiSpendRequest
}

/** One request's reservation ask (`harness/pi/reservation.ts` computes every number). */
export interface PiSpendRequest {
  /** Upper bound of the input tokens. */
  inputBound: number | null
  /** The output cap pi-ai would send as Pi asked for the request; null when it would send none. */
  wireCap: number | null
  /** The thinking budget pi-ai adds to the cap (0 when none). */
  thinkingBudget: number
  /** The request's model: it must be the turn's. */
  model: { provider: string; id: string; api: string }
}

/**
 * `reason`: one of the fixed request-path texts (`messages.ts`), never a number. `reservation`: the
 * request is reserved, and must go with exactly `cap` as its wire cap. `spendRequired`: the live
 * turn reserves and the request came without `spend`; nothing was charged, and it may ask again
 * with it.
 */
export type PiRequestResponse = { ok: true; reservation?: { id: string; cap: number } } | { ok: false; reason: string; spendRequired?: true }

/**
 * `/pi/settle`, once a reserved request ended: `released` when nothing was sent (refused before
 * the HTTP call), `used` with its usage (`partial` when it failed or stopped after being sent).
 */
export interface PiSettleRequest {
  reservationId: string
  outcome: { kind: 'released' } | { kind: 'used'; input: number; output: number; usd: number; partial?: boolean }
}

/** `/pi/quiesce`: a delegation tool waits here before it runs (no parent mutation authorized or running). */
export interface PiQuiesceRequest {
  attemptToken: string
  toolCallId: string
}

export type PiQuiesceResponse = { ok: true } | { ok: false; reason: string }

/** `/pi/group`: a shell's process group, recorded before its command runs (POSIX). */
export interface PiGroupRequest {
  pgid: number
  /** The group's command ended (the group is retired once empty). */
  ended?: boolean
}

/** `/pi/fatal`: the extension cannot keep the process safe (a failed provider registration after bind). */
export interface PiFatalRequest {
  reason: 'register_provider' | 'catalog'
  message: string
}

/**
 * An OAuth credential as Pi stores it in its private `auth.json` (PR 2 §5 "OAuth broker"). `refresh`
 * is Mousse's opaque handle, never the real refresh token; the other fields are what pi-ai's stock
 * `toAuth`/`filterModels` read (Copilot's `enterpriseUrl` and `availableModelIds`).
 */
export interface PiOAuthCredential {
  type: 'oauth'
  access: string
  /** `mousse:<instanceId>:<nonce>`. */
  refresh: string
  expires: number
  [field: string]: unknown
}

/** `/pi/credential`: Pi's `refresh` of an OAuth provider; Mousse is the only refresher. */
export interface PiCredentialRequest {
  providerId: string
  /** The `refresh` value Pi holds for the provider. */
  handle: string
}

/** Any refusal or failure is a non-2xx answer with no detail. */
export interface PiCredentialResponse {
  credential: PiOAuthCredential
}
