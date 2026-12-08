import { randomUUID } from 'node:crypto'
import { int, json, str, type Row } from './db/rows'
import { stableStringify } from './json'
import type { RunStore } from './RunStore'

/**
 * How far one chain of agent messages goes without a person (issue #1442, Settings → Agents → Guardrails). Every
 * participant counts, at any depth and in any order; a person's message in the chain, or Continue on its hold, starts the
 * count again. `nudgeAt`: at that many messages, and each time as many again, the sender is reminded to check that it is
 * not looping; nothing waits. `pauseAt`: at that many, the chain's next message waits for the person's Continue or Stop.
 * 0 turns either off. By default nothing pauses: a chain is only nudged.
 */
export interface ChainLimits {
  nudgeAt: number
  pauseAt: number
}

export const DEFAULT_CHAIN_LIMITS: ChainLimits = { nudgeAt: 50, pauseAt: 0 }

/** Whether the chain's `used`th message since a person is one its sender is nudged at (`ChainLimits.nudgeAt`). */
export function chainNudgeDue(used: number, nudgeAt: number): boolean {
  return nudgeAt > 0 && used > 0 && used % nudgeAt === 0
}

/** The nudge its sender reads in the send's result: nothing was held, only a reminder to check for a loop. */
export function chainNudgeNote(used: number): string {
  return `This chain of agent messages has now sent ${used} messages without a word from a person. Nothing was held and the message went. Check whether you are looping (the same ask or answer going back and forth, or work that is not moving); if you are stuck, wrap up and tell the person where things stand.`
}

/**
 * The receipt of a repeat that joined the first copy of its message (issue #2044): its key replays that copy's request
 * (`joinedKey`), and `fingerprint` names the message it was, so the key used for another message is a conflict.
 */
export const JOINED_SEND_COMMAND = 'send_joined'

/** What a held message is: a `thread_send` of work, or a note that asks for attention. */
export type ChainHoldKind = 'work' | 'note'

export type ChainHoldStatus = 'held' | 'continued' | 'stopped' | 'failed'

export interface AgentChainRecord {
  chainId: string
  /** Where the chain started: the thread of the run no agent message started. */
  rootThreadId: string
  rootRunId: string
  /** Messages counted since the budget began. */
  used: number
  /** Messages counted since the chain began. */
  total: number
}

export interface ChainHoldRecord {
  holdId: string
  chainId: string
  requestKey: string
  kind: ChainHoldKind
  senderThreadId: string
  senderRunId: string | null
  targetThreadId: string
  /** What sending it again needs, as its sender wrote it. */
  payload: unknown
  status: ChainHoldStatus
  /** What settling it recorded: a failed Continue's `reason`. */
  result?: unknown
}

export interface ChainMessage {
  chainId: string
  senderThreadId: string
  senderRunId: string | null
  targetThreadId: string
  kind: ChainHoldKind
  /** The sender's request: a retry finds the hold its first try made. */
  requestKey: string
  payload: unknown
  /** False for a message that cannot wait (a steer, a queue change on another thread): refused at the budget. */
  holdable?: boolean
  /**
   * The same message again (issue #2044): a held message of the chain it matches becomes this one too, and `join` records
   * that, in the transaction that finds it, instead of a second hold.
   */
  sameAs?: { matches(hold: ChainHoldRecord): boolean; join(hold: ChainHoldRecord): void }
  /**
   * A sender on another computer (issue #2045), whose chain this computer names `remote:<computer>:<hash>` (`remoteChainId`) and keeps no
   * record of until the sender's own count passes the limit (`over`). Then the chain starts here at its budget, on the
   * thread the message is for (`rootThreadId`, where the card shows), so the message is held; after Continue the chain
   * counts its later messages in this computer's budget, as a chain of this computer does.
   */
  remote?: { rootThreadId: string; over: boolean }
}

export type ChainAdmission =
  | { status: 'go'; chainId: string; seq: number; nudge?: number }
  | { status: 'held'; chainId: string; hold: ChainHoldRecord; replayed: boolean; joined?: true }

/** The chain a run's messages belong to: the one its run carries, or for a run nothing carried on, its own. */
export function chainIdOf(store: RunStore, runId: string): string {
  return store.getRun(runId)?.outcome?.agentChain ?? `chain:${runId}`
}

/**
 * The chain record (issues #1442, #1443): one row per chain counting its agent messages, and the messages held at its
 * budget. While a chain holds anything, its later messages wait behind it, so one decision covers them all.
 */
export class AgentChains {
  private limitsOf: () => ChainLimits = () => DEFAULT_CHAIN_LIMITS

  constructor(private readonly store: RunStore) {}

  /** Where the limits come from: the profile's settings, read at each message, so a change applies at once. */
  useLimits(limits: () => ChainLimits): void {
    this.limitsOf = limits
  }

  /** The limits now: a broken source reads as the defaults. */
  limits(): ChainLimits {
    try {
      return this.limitsOf()
    } catch {
      return DEFAULT_CHAIN_LIMITS
    }
  }

  /** Whether a chain that has sent `used` messages since a person waits for one now: never while pausing is off. */
  paused(used: number): boolean {
    const { pauseAt } = this.limits()
    return pauseAt > 0 && used >= pauseAt
  }

  get(chainId: string): AgentChainRecord | null {
    const row = this.db.statement('SELECT * FROM agent_chains WHERE chain_id = ?').get(chainId)
    return row ? toChain(row) : null
  }

  /** The hold a request made, whatever became of it. */
  holdByRequestKey(requestKey: string): ChainHoldRecord | null {
    const row = this.db.statement('SELECT * FROM agent_chain_holds WHERE request_key = ?').get(requestKey)
    return row ? toHold(row) : null
  }

  /** Holds sent by Continue whose notify watches are not made yet (`holdAsksNotify`): a restart makes them. */
  pendingWatchHolds(): ChainHoldRecord[] {
    return this.db.statement("SELECT * FROM agent_chain_holds WHERE status = 'continued' AND json_extract(result, '$.watches') = 'pending' ORDER BY settled_at, rowid").all().map(toHold)
  }

  /** Records that a sent hold's watches were made; false when that was recorded already. */
  watchesMade(holdId: string): boolean {
    const changed = this.db.statement("UPDATE agent_chain_holds SET result = ? WHERE hold_id = ? AND json_extract(result, '$.watches') = 'pending'").run(stableStringify({ watches: 'made' }), holdId)
    return Number(changed.changes) === 1
  }

  getHold(holdId: string): ChainHoldRecord | null {
    const row = this.db.statement('SELECT * FROM agent_chain_holds WHERE hold_id = ?').get(holdId)
    return row ? toHold(row) : null
  }

  /** The chains that started in `rootThreadId` and hold something, the one held longest first. */
  heldChains(rootThreadId: string): AgentChainRecord[] {
    return this.db
      .statement(`SELECT c.* FROM agent_chains c JOIN agent_chain_holds h ON h.chain_id = c.chain_id
        WHERE c.root_thread_id = ? AND h.status = 'held' GROUP BY c.chain_id ORDER BY MIN(h.created_at), MIN(h.rowid)`)
      .all(rootThreadId)
      .map(toChain)
  }

  /** The threads a chain that holds something started in. */
  heldRoots(): string[] {
    return this.db
      .statement(`SELECT DISTINCT c.root_thread_id AS root FROM agent_chains c JOIN agent_chain_holds h ON h.chain_id = c.chain_id WHERE h.status = 'held'`)
      .all()
      .map((row) => String(row.root))
  }

  /** The latest holds for `targetThreadId` of chains whose ids start with `chainPrefix`, newest first, whatever became of them. */
  holdsTo(targetThreadId: string, chainPrefix: string, limit = 50): ChainHoldRecord[] {
    return this.db
      .statement('SELECT * FROM agent_chain_holds WHERE target_thread_id = ? AND substr(chain_id, 1, ?) = ? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(targetThreadId, chainPrefix.length, chainPrefix, limit)
      .map(toHold)
  }

  /** What is held now of chains whose ids start with `chainPrefix`, oldest first. */
  heldWithPrefix(chainPrefix: string): ChainHoldRecord[] {
    return this.db
      .statement("SELECT * FROM agent_chain_holds WHERE status = 'held' AND substr(chain_id, 1, ?) = ? ORDER BY created_at, rowid")
      .all(chainPrefix.length, chainPrefix)
      .map(toHold)
  }

  /** The chain's held messages, oldest first. */
  heldFor(chainId: string): ChainHoldRecord[] {
    return this.db.statement("SELECT * FROM agent_chain_holds WHERE chain_id = ? AND status = 'held' ORDER BY created_at, rowid").all(chainId).map(toHold)
  }

  /**
   * One more message of the chain. Under the pause limit (or with pausing off), with nothing held, it goes and is
   * counted, and `nudge` says when its sender is due a reminder (`ChainLimits.nudgeAt`). Otherwise a holdable message
   * is kept (a retry of the same request finds its hold) and one that cannot wait throws `ChainBudgetReached`. The same
   * message as one the chain holds joins that hold (`sameAs`).
   */
  admit(message: ChainMessage): ChainAdmission {
    return this.db.transaction((): ChainAdmission => {
      const earlier = this.db.statement('SELECT * FROM agent_chain_holds WHERE request_key = ?').get(message.requestKey)
      if (earlier) return { status: 'held', chainId: message.chainId, hold: toHold(earlier), replayed: true }
      if (message.remote && !message.remote.over && !this.get(message.chainId)) return { status: 'go', chainId: message.chainId, seq: 0 }
      const chain = this.ensure(message.chainId, message.senderThreadId, message.remote?.rootThreadId)
      const held = this.heldFor(chain.chainId)
      if (!this.paused(chain.used) && !held.length) {
        const seq = this.count(chain.chainId)
        return { status: 'go', chainId: chain.chainId, seq, ...(chainNudgeDue(seq, this.limits().nudgeAt) ? { nudge: seq } : {}) }
      }
      if (message.holdable === false) throw new ChainBudgetReached()
      const same = message.sameAs && held.find((hold) => message.sameAs!.matches(hold))
      if (same) {
        message.sameAs!.join(same)
        return { status: 'held', chainId: chain.chainId, hold: this.getHold(same.holdId) ?? same, replayed: true, joined: true }
      }
      const hold: ChainHoldRecord = {
        holdId: `hold:${randomUUID()}`,
        chainId: chain.chainId,
        requestKey: message.requestKey,
        kind: message.kind,
        senderThreadId: message.senderThreadId,
        senderRunId: message.senderRunId,
        targetThreadId: message.targetThreadId,
        payload: message.payload,
        status: 'held'
      }
      this.db
        .statement(`INSERT INTO agent_chain_holds(hold_id, chain_id, request_key, kind, sender_thread_id, sender_run_id, target_thread_id, payload, status, created_at)
          VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'held', ?)`)
        .run(hold.holdId, hold.chainId, hold.requestKey, hold.kind, hold.senderThreadId, hold.senderRunId, hold.targetThreadId, stableStringify(hold.payload ?? null), this.now())
      // Where the chain started hears of it: the card (S3b) reads this.
      this.store.appendEvent({ threadId: chain.rootThreadId, runId: null, type: 'chain.held', payload: { chainId: chain.chainId, holdId: hold.holdId, used: chain.used, targetThreadId: hold.targetThreadId } })
      return { status: 'held', chainId: chain.chainId, hold, replayed: false }
    })
  }

  /** Throws `ChainBudgetReached`, counting nothing, when the chain could not send one more message now. */
  assertOpen(chainId: string): void {
    const chain = this.get(chainId)
    if (chain && (this.paused(chain.used) || this.heldFor(chainId).length)) throw new ChainBudgetReached()
  }

  /** Counts one message past any hold: one Continue sends. Returns its place in the budget. */
  count(chainId: string): number {
    this.db.statement('UPDATE agent_chains SET used = used + 1, total = total + 1, updated_at = ? WHERE chain_id = ?').run(this.now(), chainId)
    return this.get(chainId)?.used ?? 1
  }

  /** Replaces what a message still held keeps for Continue; false when it is not held any more. */
  updateHeld(holdId: string, payload: unknown): boolean {
    const changed = this.db.statement("UPDATE agent_chain_holds SET payload = ? WHERE hold_id = ? AND status = 'held'").run(stableStringify(payload ?? null), holdId)
    return Number(changed.changes) === 1
  }

  /** Gives back a message's count when its send failed after it was admitted. */
  release(chainId: string): void {
    this.db.statement('UPDATE agent_chains SET used = MAX(used - 1, 0), total = MAX(total - 1, 0), updated_at = ? WHERE chain_id = ?').run(this.now(), chainId)
  }

  /** A new budget: a person wrote in the chain, or pressed Continue. What is held stays held until Continue sends it. */
  renew(chainId: string): void {
    const at = this.now()
    this.db.statement('UPDATE agent_chains SET used = 0, budget_started_at = ?, updated_at = ? WHERE chain_id = ?').run(at, at, chainId)
  }

  /**
   * Moves a hold from `from` to `to`, once: false when it was not in `from` any more. Continue claims a hold (`held` to
   * `continued`) before sending it, so a second Continue never sends it twice; a send that then fails ends `failed`.
   */
  settleHold(holdId: string, to: Exclude<ChainHoldStatus, 'held'>, from: ChainHoldStatus = 'held', result?: unknown): boolean {
    const changed = this.db
      .statement('UPDATE agent_chain_holds SET status = ?, result = ?, settled_at = ? WHERE hold_id = ? AND status = ?')
      .run(to, result === undefined ? null : stableStringify(result), this.now(), holdId, from)
    return Number(changed.changes) === 1
  }

  /** The chain's record, made when missing. A remote sender's (`remoteRoot`) starts at the pause limit, on that thread. */
  private ensure(chainId: string, senderThreadId: string, remoteRoot?: string): AgentChainRecord {
    const existing = this.get(chainId)
    if (existing) return existing
    const rootRunId = chainId.startsWith('chain:') ? chainId.slice('chain:'.length) : chainId
    const rootThreadId = remoteRoot ?? this.store.getRun(rootRunId)?.threadId ?? senderThreadId
    const used = remoteRoot ? this.limits().pauseAt : 0
    const at = this.now()
    this.db
      .statement('INSERT INTO agent_chains(chain_id, root_thread_id, root_run_id, used, total, budget_started_at, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
      .run(chainId, rootThreadId, rootRunId, used, used, at, at, at)
    return this.get(chainId)!
  }

  private now(): string {
    return new Date(this.store.db.clock()).toISOString()
  }

  private get db() {
    return this.store.db
  }
}

/** Whether a held message's sender, or a repeat that joined it, asked to be told when it settles (`watchKey`, `watchers`). */
export function holdAsksNotify(hold: ChainHoldRecord): boolean {
  const payload = hold.payload as { watchKey?: unknown; watchers?: unknown } | null
  return Boolean(payload?.watchKey) || (Array.isArray(payload?.watchers) && payload.watchers.length > 0)
}

/** What its sender is told of a held message the person answered (`outcome`), with where it was going and how it began. */
export function holdOutcomeNote(target: string, outcome: string, text: string): string {
  return `Your message to ${target} was held when its chain of agent messages reached its pause limit. ${outcome} It began: "${text.length > 300 ? `${text.slice(0, 300)}…` : text}"`
}

/** A message kept at its chain's budget, as its sender learns of it. */
export interface HeldMessage {
  holdId: string
  chainId: string
  rootThreadId: string
  targetThreadId: string
  /** The same request was held before: this is that hold. */
  replayed: boolean
  /** The same message was held before under another request, and this one joined it (issue #2044). */
  joined?: true
}

/** The send stopped at the chain's budget: the message is held, not refused. */
export class AgentMessageHeld extends Error {
  constructor(readonly held: HeldMessage) {
    super(`Not sent yet: this chain of agent messages reached its pause limit without a person in between, so the message is kept for the person to Continue or Stop. Nothing was dropped. End your turn; do not send it again.`)
  }
}

export function isAgentMessageHeld(error: unknown): error is AgentMessageHeld {
  return error instanceof AgentMessageHeld
}

/**
 * A message that cannot wait reached a chain at its budget, or one with messages held. Its code is the refusal agents
 * already know (`agent_hops_exceeded`).
 */
export class ChainBudgetReached extends Error {
  readonly code = 'agent_hops_exceeded'
  constructor() {
    super('This chain of agent messages reached its pause limit without a person in between; a person decides whether it goes on. End your turn and let a person reply.')
  }
}

function toChain(row: Row): AgentChainRecord {
  return {
    chainId: String(row.chain_id),
    rootThreadId: String(row.root_thread_id),
    rootRunId: String(row.root_run_id),
    used: int(row.used) ?? 0,
    total: int(row.total) ?? 0
  }
}

function toHold(row: Row): ChainHoldRecord {
  return {
    holdId: String(row.hold_id),
    chainId: String(row.chain_id),
    requestKey: String(row.request_key),
    kind: row.kind as ChainHoldKind,
    senderThreadId: String(row.sender_thread_id),
    senderRunId: str(row.sender_run_id),
    targetThreadId: String(row.target_thread_id),
    payload: json<unknown>(row.payload),
    status: row.status as ChainHoldStatus,
    ...(row.result ? { result: json<unknown>(row.result) } : {})
  }
}
