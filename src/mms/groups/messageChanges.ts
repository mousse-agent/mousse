import { isDeepStrictEqual } from 'node:util'
import { GROUP_CHANGE_HOLD_MS, type GroupChange, type GroupChangeCalls, type GroupChangeRequest } from '../../shared/groupChanges'
import type { GroupChangeResult, GroupMessage } from '../../shared/groupMessages'
import { GROUP_SEND_PASSING } from '../../shared/groups'
import { createSecretCodec, type SecretCodec } from '../providers/secretCodec'
import { nextOrder, onlyOwner, refusal, SealedFolder } from './sealedFolder'
import { validChange } from './validation'

type Kept = GroupChange & { v: 1; profile: string; owner: string }

/** The first pauses between two tries, then `LONGEST_MS` each. Anything that can make it work ends a pause (`wake`). */
const PAUSES_MS = [1000, 2000, 4000, 8000, 15_000, 30_000, 60_000]
const LONGEST_MS = 5 * 60_000
/** `wake` can come many times in a second, and a try costs a request. */
const SHORTEST_MS = 1000
/** How long windows are told of a change that the server has. */
const TOLD_MS = 60_000
/** Whether a message has what a change was to bring. */
const brings = (change: GroupChangeRequest, { text, answer }: GroupMessage): boolean =>
  change.kind === 'edit' ? text === change.input.text
  : change.kind === 'answer' && (change.input.answer
    ? answer?.state === 'chosen' && answer.message?.messageId === change.input.answer.messageId
    : answer?.state === 'none')
/** The Group's own server is behind, which its owner can change at any time. */
const passes = (code: unknown) => GROUP_SEND_PASSING.has(code) || code === 'server_update_required'

/**
 * Edits and removals of messages, and the answers people choose, from the moment a person asks for one until the
 * Group's server answered.
 *
 * - Each is on this disk before its first try (`SealedFolder`) and is repeated unchanged, so the server answers it with
 *   its first receipt and never does it again over something newer. Where the disk or the vault does not take it, it is
 *   sent all the same, and says so (`unkept`): a removal must not wait for that.
 * - The changes of one message go out one after the other. An edit made while another one waits builds on its words, so
 *   it goes out only once the server has those, naming them as the ones it changes. So does a choice after another one.
 * - It waits as long as it takes. A refusal is final and stays until the person decides: the words are nowhere else.
 */
export class MessageChanges {
  private readonly folder: SealedFolder<Kept>
  /** Those no try was made of since they were written here. Any other may have arrived. */
  private readonly untried = new Set<string>()
  /** Removals whose files a window still reads. */
  private readonly held = new Map<string, NodeJS.Timeout>()
  /** The messages whose changes are being sent, and those with a try that has no answer yet. */
  private readonly busy = new Set<string>()
  private readonly trying = new Set<string>()
  /** Ends the pause of a message. */
  private readonly wakes = new Map<string, () => void>()
  private closed = false

  constructor(
    root: string,
    private readonly profile: string,
    /** Whose Groups the client holds now. Undefined while that is not known. */
    private readonly owner: () => string | undefined,
    private readonly send: (change: GroupChangeRequest, still: () => boolean) => Promise<GroupChangeResult>,
    /** Every window reads them again. */
    private readonly changed: () => void,
    codec: () => SecretCodec = createSecretCodec
  ) {
    this.folder = new SealedFolder(root, 'message changes', (value, id) => this.opened(value as Kept, id), codec)
  }

  make({ owner, hold, ...request }: GroupChangeCalls['groups.changes.make'][0]): void {
    onlyOwner(this.owner(), owner)
    const entries = this.folder.load()
    const { opId, messageId } = request.input
    const before = entries.get(opId)
    if (before) {
      if (before.owner !== owner || before.kind !== request.kind || !isDeepStrictEqual({ ...before.input, seen: 0 }, { ...request.input, seen: 0 })) throw refusal('id_conflict')
      if (!hold) this.release(opId)
      return
    }
    const older = this.of(messageId, owner)
    if (request.kind !== 'remove') {
      // What was on screen came from the one before it, which stands on what that one had in front of it.
      const last = older.filter((one) => one.kind === request.kind && one.state === 'waiting').at(-1)
      if (last && last.kind !== 'remove') Object.assign(request, { input: { ...request.input, seen: last.input.seen } })
    }
    this.untried.add(opId)
    this.keep({ ...request, v: 1, profile: this.profile, owner, order: nextOrder(entries.values(), Date.now()), state: 'waiting' })
    for (const one of older) {
      if (one.kind === 'remove' || (request.kind !== 'remove' && request.kind !== one.kind)) continue
      if (one.state === 'refused' || this.untried.has(one.input.opId) || (request.kind === 'remove' && !this.trying.has(messageId))) this.forget(one)
    }
    if (hold) this.held.set(opId, setTimeout(() => this.release(opId), GROUP_CHANGE_HOLD_MS))
    this.changed()
    this.go(messageId)
  }

  list(owner: string): GroupChange[] {
    onlyOwner(this.owner(), owner)
    const changes = [...this.folder.load().values()].filter((one) => one.owner === owner).sort((a, b) => a.order - b.order)
    // A window asks when it connects: what an earlier run left goes on.
    this.wake()
    return changes.map(({ v: _v, profile: _profile, owner: _owner, ...change }) => structuredClone(change))
  }

  drop({ owner, opId }: GroupChangeCalls['groups.changes.drop'][0]): void {
    onlyOwner(this.owner(), owner)
    const entry = this.folder.load().get(opId)
    if (entry?.owner !== owner || entry.state !== 'refused') return
    if (!this.forget(entry)) throw refusal('storage_unavailable')
    this.changed()
  }

  /** Something changed that can make a failed try work, or it is known whose Groups these are. */
  wake(): void {
    for (const messageId of new Set([...(this.folder.known?.values() ?? [])].map((one) => one.input.messageId))) this.go(messageId)
  }

  close(): void {
    this.closed = true
    for (const timer of this.held.values()) clearTimeout(timer)
    for (const end of [...this.wakes.values()]) end()
  }

  /** The changes of a message that this account made, in their order. */
  private of(messageId: string, owner: string): Kept[] {
    return [...(this.folder.known?.values() ?? [])].filter((one) => one.input.messageId === messageId && one.owner === owner).sort((a, b) => a.order - b.order)
  }

  private go(messageId: string): void {
    this.wakes.get(messageId)?.()
    void this.deliver(messageId)
  }

  /** Sends what waits for this message, one change after the other. */
  private async deliver(messageId: string): Promise<void> {
    if (this.busy.has(messageId)) return
    this.busy.add(messageId)
    try {
      for (let tries = 0; ; ) {
        const owner = this.owner()
        const next = owner === undefined || this.closed ? undefined : this.of(messageId, owner).find((one) => one.state === 'waiting')
        if (!next || this.held.has(next.input.opId)) return
        if (await this.attempt(next)) tries = 0
        else tries = (await this.pause(messageId, PAUSES_MS[tries] ?? LONGEST_MS)) ? 0 : tries + 1
      }
    } finally {
      this.busy.delete(messageId)
    }
  }

  /** Whether the server answered it. */
  private async attempt(entry: Kept): Promise<boolean> {
    const { opId, messageId } = entry.input
    this.untried.delete(opId)
    this.trying.add(messageId)
    let result: GroupChangeResult
    try {
      result = await this.send(entry, () => !this.closed && this.owner() === entry.owner)
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'withdrawn' || passes(code)) return false
      this.refuse(entry, code!)
      return true
    } finally {
      this.trying.delete(messageId)
    }
    const message = result.state === 'gone' ? undefined : result.message
    const next = this.of(messageId, entry.owner).find((one) => one.order > entry.order && one.state === 'waiting' && (one.kind === entry.kind || one.kind === 'remove'))
    // Refused with the very thing that it brings: the same was done elsewhere, so nothing is lost.
    if (result.state === 'saved' || entry.kind === 'remove' || (message && brings(entry, message))) {
      if (entry.kind === 'edit' && next?.kind === 'edit') {
        if (message?.text === entry.input.text) this.keep({ ...next, input: { ...next.input, seen: message.version } })
        // Somebody changed them again since, and the next edit was not written on those.
        else this.refuse(next, 'changed', message)
      }
      if (next?.kind === 'answer' && message?.answer) this.keep({ ...next, input: { ...next.input, seen: message.answer.version } })
      this.settle(entry, message)
      return true
    }
    const why = result.state === 'gone' ? result.reason : 'changed'
    if (!next) this.refuse(entry, why, message)
    else {
      // The last words count.
      this.forget(entry)
      if (next.kind === 'edit') this.refuse(next, why, message)
      else this.changed()
    }
    return true
  }

  /** The server has it. Left on the disk it is sent once more after a restart, and answered with the same receipt. */
  private settle(entry: Kept, message: GroupMessage | undefined): void {
    const { opId } = entry.input
    this.folder.unlink(opId)
    this.folder.known!.set(opId, { ...entry, state: 'saved', ...(message ? { message } : {}) })
    setTimeout(() => this.folder.known!.delete(opId), TOLD_MS).unref()
    this.changed()
  }

  private refuse(entry: Kept, why: string, message?: GroupMessage): void {
    console.warn('[groups] a message change was refused', { kind: entry.kind, code: why })
    this.keep({ ...entry, state: 'refused', why, ...(message ? { message } : {}) })
    this.changed()
  }

  private keep(entry: Kept): void {
    const { opId } = entry.input
    const { unkept: _, ...whole } = entry
    try {
      this.folder.write(opId, whole)
    } catch {
      this.folder.load().set(opId, { ...whole, unkept: true })
    }
  }

  private forget({ input: { opId } }: Kept): boolean {
    if (!this.folder.unlink(opId)) return false
    this.folder.known!.delete(opId)
    this.untried.delete(opId)
    return true
  }

  private release(opId: string): void {
    const timer = this.held.get(opId)
    if (!timer) return
    clearTimeout(timer)
    this.held.delete(opId)
    const entry = this.folder.known?.get(opId)
    if (entry) this.go(entry.input.messageId)
  }

  /** Whether something ended it before its time. */
  private async pause(messageId: string, ms: number): Promise<boolean> {
    let woken = false
    await new Promise<void>((resolve) => {
      const since = Date.now()
      const over = () => {
        clearTimeout(timer)
        this.wakes.delete(messageId)
        resolve()
      }
      const end = () => {
        woken = true
        clearTimeout(timer)
        timer = setTimeout(over, this.closed ? 0 : Math.max(0, since + SHORTEST_MS - Date.now()))
      }
      let timer = setTimeout(over, ms)
      this.wakes.set(messageId, end)
    })
    return woken
  }

  private opened({ v, profile, owner, ...change }: Kept, id: string): Kept | undefined {
    if (v !== 1 || profile !== this.profile || typeof owner !== 'string' || !validChange(change) || change.input.opId !== id) return undefined
    return { v, profile, owner, ...change }
  }
}
