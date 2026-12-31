import { createStore } from 'zustand/vanilla'
import type { GroupDraftFile } from '../../shared/groupFiles'
import type { GroupMessage } from '../../shared/groupMessages'
import type { PrivateMessage } from '../../shared/groupPermissions'
import { GROUP_SEND_MENTIONS, GROUP_SEND_NOT_TAKEN, GROUP_SEND_PASSING, type GroupReceipt, type GroupSend, type GroupUnsentList } from '../../shared/groups'

/** Any message of a transcript. When it was written, and when the server took it; a private one does not say. */
type Message = PrivateMessage & Partial<Pick<GroupMessage, 'created' | 'committed' | 'parentId' | 'alsoInChannel' | 'people' | 'everyone'>>

/**
 * A message written in this window, from the moment it is sent until the channel's own history shows it.
 * `queued` covers waiting, being sent and being tried again: the person sees the message with a small clock.
 */
export type Outgoing = {
  input: GroupSend
  state: 'queued' | 'failed' | 'sent'
  /** When it was sent, or tried again by hand: it fails visibly once this is too long ago. */
  since: number
  /** The channel's newest sequence known when it was written: the server's copy comes after it. */
  after?: string
  /** An attempt went out without a clear answer, so the message may have arrived. */
  maybe?: boolean
  /**
   * It had to wait for more than its turn: held back, offline, between attempts, or its profile was left. Past its time
   * it then goes out only when the person asks again.
   */
  waited?: boolean
  /** Its Group's server, or this Mousse, needs an update first: it waits for that as long as it takes (`updated`). */
  behind?: true
  /** The server's own ID, sequence and time, once it confirmed the message. */
  messageId?: string
  sequence?: string
  committed?: number
  /** A later message was delivered first, at this sequence: this one stays above it. */
  before?: string
  /** Kept on this computer until it is confirmed (`groups.unsent`), so it outlives this window. Otherwise only here. */
  saved?: true
  /** It was given up, and what is kept does not say so yet: after a restart it would be sent by itself. */
  loose?: true
  /** The list of its files does not fit one signed record: the same message never goes. */
  tooManyFiles?: true
  /** Refused because it names more bots than this Group accepts right now; Retry works once the Group takes them. */
  tooManyMentions?: true
  /** Its place among the messages of its channel. */
  order: number
  /** Whose Groups these were when it was written, and what its Group and channel were called. */
  owner?: string
  /** Written while that was not known: whose they were when it last was. Nobody else gets it. */
  from?: string
  groupName?: string
  channelName?: string
}
/** Where a message was written, for its owner when its Group is not listed any more. `saved`: its order as it is kept. */
export type Written = Pick<Outgoing, 'groupName' | 'channelName'> & { saved?: number }

/** Tried again quietly for this long before the message says it was not sent. */
export const GIVE_UP_MS = 30_000
const RETRY_MS = [1000, 2000, 4000, 8000]
/** For what waits for an update, which can take days. The live updates of its Group end the pause (`updated`). */
const BEHIND_LONGEST_MS = 5 * 60_000
/** How long until MMS is asked once more to keep that a message was given up. */
const REMARK_MS = 30_000
const WRITTEN_LIMIT = 500

/**
 * Sends each channel's messages in order, one at a time, in the background. A message keeps its `clientMessageId` for
 * every attempt, and the Group's client answers a repeated one with the first receipt, so trying again never sends it
 * twice. One that is `saved` is kept by MMS too, which has the last word on whether it still waits: a later window goes
 * on with it (`restore`). Any other is in memory only, and ends with the window.
 */
export function createGroupOutbox(
  port: {
    online(): boolean
    send(input: GroupSend, saved: boolean): Promise<GroupReceipt>
    sent(channel: string): void
    denied(channel: string): void
    /** Its server is too old for Mousse, or Mousse for it: its messages wait for the update as long as it takes. */
    behind?(groupId: string): boolean
    /** A message was given up. The channel may not be on screen. */
    failed(channel: string, maybe: boolean, input: GroupSend): void
    /** A saved message was given up, or its owner sends it again: it counts once this worked. */
    mark?(id: string, state: 'queued' | 'failed', maybe: boolean): Promise<unknown>
    /** That could not be kept: a message given up (`failed`) may be sent after a restart, or one is not sent again. */
    unmarked?(state: 'queued' | 'failed', error: unknown, clientMessageId: string): void
    /** Its owner takes a saved message back. It is gone once this worked. */
    remove?(id: string): Promise<unknown>
  },
  /** What an earlier outbox of this profile still held (`park`). It waits for the Groups to be listed. */
  parked: ParkedMessages = new Map(),
  /** Nothing goes out before the Groups were listed once: an earlier message may still wait. */
  waits = parked.size > 0
) {
  // Whose Groups these are, undefined while that is not known, and whose they were when it last was.
  let whose: string | undefined
  let last: string | undefined
  /** The messages of anyone else, out of sight. None is sent before its owner is back (`own`). */
  let aside: { channel: string; message: Outgoing }[] = [...parked].flatMap(([channel, messages]) =>
    messages.map((m) => ({ channel, message: { ...m, waited: true } }))
  )
  const byChannel = (all: typeof aside) => {
    const channels = new Map<string, Outgoing[]>()
    for (const { channel, message } of all) channels.set(channel, [...(channels.get(channel) ?? []), message])
    return channels
  }
  const first = aside.filter(({ message }) => nobodys(message))
  aside = aside.filter(({ message }) => !nobodys(message))
  const store = createStore(() => ({
    channels: byChannel(first) as Map<string, readonly Outgoing[]>,
    /** The messages this window sent, by the server's ID: their rows and mentions stay the same once read back. */
    written: new Map<string, GroupSend>(),
    /**
     * Channels known before that the newest complete list left out. Their messages wait: a Group can be missing from one
     * list and be back. A channel that no list had yet is not one of them: it can be new.
     */
    missing: new Set<string>() as ReadonlySet<string>
  }))
  const running = new Set<string>()
  const heads = new Map<string, string>()
  /** The channels of the newest complete list. */
  let allowed: ReadonlySet<string> = new Set()
  /** Ends what each channel waits for now: an answer, or the pause before the next attempt. */
  const wakes = new Set<() => void>()
  /** Ends the pause of each channel that waits before its next attempt. */
  const pauses = new Map<string, () => void>()
  // After an interruption nothing goes out until the Groups were listed again: access or the account may have changed.
  let held = waits
  // Groups and channels that refuse this device now. Being listed is not enough: their messages wait until some are read.
  const refusing = new Set<string>()
  let stopped = false

  const list = (channel: string) => store.getState().channels.get(channel) ?? []
  const find = (channel: string, id: string) => list(channel).find((m) => m.input.clientMessageId === id)
  function put(channel: string, messages: readonly Outgoing[]) {
    const channels = new Map(store.getState().channels)
    if (messages.length) channels.set(channel, messages)
    else channels.delete(channel)
    store.setState({ channels })
  }
  /** One written after a message that waits for an update waits with it: the server is away while it is replaced. */
  const behind = (channel: string) => (list(channel).some((m) => m.state === 'queued' && m.behind) ? { behind: true as const } : {})
  const change = (channel: string, id: string, next: Partial<Outgoing>) =>
    put(
      channel,
      list(channel).map((m) => (m.input.clientMessageId === id ? { ...m, ...next } : m))
    )
  const drop = (channel: string, id: string) =>
    put(
      channel,
      list(channel).filter((m) => m.input.clientMessageId !== id)
    )
  // Saved messages whose owner sends them again, until MMS knows.
  const again = new Set<string>()
  const remarks = new Map<string, ReturnType<typeof setTimeout>>()
  /** Has MMS keep that a saved message was given up, until it is: it would send it after a restart otherwise. */
  function giveUp(channel: string, id: string, maybe: boolean) {
    if (!port.mark) return
    clearTimeout(remarks.get(id))
    remarks.delete(id)
    change(channel, id, { loose: true })
    port.mark(id, 'failed', maybe).then(
      () => change(channel, id, { loose: undefined }),
      (error) => {
        if ((error as { code?: string } | null)?.code === 'not_found') lost(channel, id)
        else {
          port.unmarked?.('failed', error, id)
          remark(channel, id, maybe)
        }
      }
    )
  }
  function remark(channel: string, id: string, maybe: boolean) {
    clearTimeout(remarks.get(id))
    const timer = setTimeout(() => {
      remarks.delete(id)
      if (!find(channel, id)?.loose) return
      if (again.has(id)) remark(channel, id, maybe)
      else giveUp(channel, id, maybe)
    }, REMARK_MS)
    remarks.set(id, timer)
  }
  /** Confirmed or removed meanwhile, or another window has it now: the channel's own history says which. */
  function lost(channel: string, id: string) {
    if (!find(channel, id) || find(channel, id)!.state === 'sent') return
    drop(channel, id)
    port.sent(channel)
  }
  /** Of the channels known before and these, those the newest list lacks. */
  const without = (channels: Iterable<string>) => new Set([...store.getState().missing, ...channels].filter((id) => !allowed.has(id)))
  const waitedAll = (channel: string) =>
    put(
      channel,
      list(channel).map((m) => (m.state === 'queued' && !m.waited ? { ...m, waited: true } : m))
    )
  function wake() {
    for (const end of [...wakes]) end()
  }
  function pause(channel: string, ms: number) {
    return new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer)
        wakes.delete(end)
        pauses.delete(channel)
        resolve()
      }
      const timer = setTimeout(end, ms)
      wakes.add(end)
      pauses.set(channel, end)
    })
  }
  /** One attempt. An interruption ends it as `offline`, without waiting for an answer that may never come. */
  function attempt(input: GroupSend, saved: boolean) {
    return new Promise<GroupReceipt>((resolve, reject) => {
      const end = () => {
        wakes.delete(end)
        reject(Object.assign(new Error(), { code: 'offline' }))
      }
      wakes.add(end)
      port
        .send(input, saved)
        .then(resolve, reject)
        .finally(() => wakes.delete(end))
    })
  }
  function confirm(channel: string, input: GroupSend, { messageId, sequence, committed }: Pick<GroupReceipt, 'messageId' | 'sequence' | 'committed'>) {
    const written = note(messageId, input)
    let passed = false
    const messages = list(channel).map((m): Outgoing => {
      if (m.input.clientMessageId === input.clientMessageId) {
        passed = true
        return { ...m, state: 'sent', messageId, sequence, committed, before: undefined }
      }
      return !passed && m.state === 'failed' && !m.before ? { ...m, before: sequence } : m
    })
    store.setState({ written, channels: new Map(store.getState().channels).set(channel, messages) })
  }
  /** Who wrote it is known by the server's ID from now on. */
  function note(messageId: string, input: GroupSend) {
    const written = new Map(store.getState().written).set(messageId, input)
    while (written.size > WRITTEN_LIMIT) written.delete(written.keys().next().value!)
    return written
  }
  async function run(channel: string) {
    if (running.has(channel)) return
    running.add(channel)
    let tries = 0
    try {
      for (;;) {
        const message = list(channel).find((m) => m.state === 'queued')
        if (!message || stopped) return
        const { input, maybe, saved } = message
        const id = input.clientMessageId
        let code: string | undefined = 'offline'
        // It failed while its files were uploaded: the message itself never went out.
        let before = false
        const expired = () => !message.behind && Date.now() - message.since >= GIVE_UP_MS
        if (!held && !store.getState().missing.has(channel) && !refusing.has(input.groupId) && !refusing.has(channel) && port.online() && !(message.waited && expired())) {
          change(channel, id, { maybe: true })
          const started = Date.now()
          try {
            const receipt = await attempt(input, !!saved)
            if (find(channel, id)?.state !== 'queued') continue
            if (
              receipt.clientMessageId === id &&
              receipt.groupId === input.groupId &&
              receipt.channelId === input.channelId
            ) {
              confirm(channel, input, receipt)
              port.sent(channel)
              tries = 0
              continue
            }
          } catch (error) {
            code = (error as { code?: string } | null)?.code
            before = (error as { uploading?: boolean } | null)?.uploading === true
          } finally {
            // However it ended, no attempt takes this long: the computer slept meanwhile.
            if (Date.now() - started >= 2 * GIVE_UP_MS) waitedAll(channel)
          }
          // Found on a page meanwhile (`arrived`): it stays confirmed, however this attempt ended.
          if (find(channel, id)?.state !== 'queued') {
            tries = 0
            continue
          }
          if (saved && code === 'not_found') {
            lost(channel, id)
            tries = 0
            continue
          }
          // A conflict says nothing about the first attempt, not even when the message is there without its mention. One
          // that MMS holds (`held`) was refused in an attempt whose answer did not come here.
          if (before || GROUP_SEND_NOT_TAKEN.has(code) || !(GROUP_SEND_PASSING.has(code) || code === 'id_conflict' || code === 'held')) change(channel, id, { maybe })
        }
        // `update_required` alone can also mean only this message, which an older server can't take.
        if (code === 'server_update_required' || (GROUP_SEND_PASSING.has(code) && port.behind?.(input.groupId))) {
          if (!message.behind) put(channel, list(channel).map((m) => (m.state === 'queued' ? { ...m, behind: true } : m)))
        } else if (!GROUP_SEND_PASSING.has(code) || expired()) {
          const reason = code === 'limit' && input.files
            ? { tooManyFiles: true as const }
            : code === 'invalid_params' && input.mentions.length > GROUP_SEND_MENTIONS
              ? { tooManyMentions: true as const }
              : {}
          change(channel, id, { state: 'failed', ...reason })
          tries = 0
          const unclear = !!find(channel, id)?.maybe
          if (saved) giveUp(channel, id, unclear)
          port.failed(channel, unclear, input)
          if (code === 'access_denied') {
            // What is kept waits for access: it goes out once the channel could be read again (`admit`).
            if (saved) refusing.add(channel)
            port.denied(channel)
          }
          continue
        }
        const longest = RETRY_MS.length - 1
        await pause(channel, find(channel, id)?.behind ? Math.min(RETRY_MS[longest]! * 2 ** tries++, BEHIND_LONGEST_MS) : RETRY_MS[Math.min(tries++, longest)]!)
        // Every message here waited, also one written meanwhile.
        waitedAll(channel)
      }
    } finally {
      running.delete(channel)
    }
  }
  // A message handed over keeps its time, also while the Groups are not listed yet.
  for (const channel of store.getState().channels.keys()) void run(channel)
  return {
    store,
    /** Shows the message at once and sends it when its turn comes. */
    add(channel: string, input: GroupSend, { saved, ...written }: Written = {}) {
      if (stopped || find(channel, input.clientMessageId)) return
      const place = saved === undefined ? { order: Date.now() } : { order: saved, saved: true as const }
      put(channel, [...list(channel), { ...written, ...place, owner: whose, ...(whose === undefined && last !== undefined ? { from: last } : {}), input, state: 'queued', since: Date.now(), after: heads.get(channel), ...behind(channel) }])
      void run(channel)
    },
    /** The channel's newest sequence known here. */
    head: (channel: string) => heads.get(channel),
    /** The messages that are kept beyond this window, as far as it knows. */
    saved: () =>
      [...store.getState().channels.values()].flat().flatMap((m) => (m.saved && m.state !== 'sent' ? [m.input.clientMessageId] : [])),
    /**
     * What MMS keeps for this account and window: messages of an earlier window, or from before a restart, take their
     * places. `known`: what was kept here when it was asked. Those it does not have any more were confirmed or removed,
     * or another window has them, so they are not sent from here. The newest list decides which of them can go out.
     */
    restore(messages: readonly (GroupUnsentList['messages'][number] & { channel: string })[], unreadable: readonly string[], known: readonly string[]) {
      const kept = new Set([...messages.map((m) => m.input.clientMessageId), ...unreadable])
      const gone = new Set(known.filter((id) => !kept.has(id)))
      const channels = new Map(store.getState().channels)
      for (const [id, waiting] of channels) {
        const left = waiting.filter((m) => m.state === 'sent' || !gone.has(m.input.clientMessageId))
        if (left.length) channels.set(id, left)
        else channels.delete(id)
      }
      const back = new Set<string>()
      const unkept: Outgoing[] = []
      for (const { channel, input, order, state, maybe, after, groupName, channelName, unwritten } of messages) {
        const waiting = channels.get(channel) ?? []
        const here = waiting.find((m) => m.input.clientMessageId === input.clientMessageId)
        if (here && (here.saved || here.state === 'sent')) {
          // Given up there, in an attempt whose answer did not come here. Or given up here, which did not get there.
          if (here.state === 'queued' && state === 'failed') {
            const held = { ...here, state, maybe: maybe || here.maybe }
            channels.set(channel, waiting.map((m) => (m === here ? held : m)))
            if (unwritten) unkept.push(held)
          } else if (here.state === 'failed' && (state === 'queued' || here.loose || unwritten) && !again.has(input.clientMessageId)) unkept.push(here)
          continue
        }
        // A run that ended does not tell how far its last attempt came.
        const unclear = maybe || state === 'queued'
        const place = state === 'failed' && after !== undefined ? { before: String(BigInt(after) + 1n) } : {}
        const message: Outgoing = {
          input, order, state, maybe: unclear, after, groupName, channelName, owner: whose, ...place,
          saved: true, since: Date.now(), waited: true
        }
        channels.set(
          channel,
          [...waiting.filter((m) => m.input.clientMessageId !== input.clientMessageId), message].sort((a, b) => a.order - b.order)
        )
        // The window that had it could not have that kept either.
        if (unwritten) unkept.push(message)
        back.add(channel)
      }
      store.setState({ channels, missing: without(channels.keys()) })
      for (const { input, maybe } of unkept)
        for (const [channel, all] of channels) if (all.some((m) => m.input === input)) giveUp(channel, input.clientMessageId, !!maybe)
      for (const channel of back) void run(channel)
    },
    /**
     * Whose Groups these are now (`identify`), or undefined while that is not known. Only that account's messages are
     * shown and sent, once its Groups are `listed`; those of any other wait, unseen, until it is back. What was written
     * while it was not known belongs to the account from before if that one is back, and to nobody otherwise: false when
     * such a message had to be let go of before it was confirmed. `''`: an older service, which tells none apart.
     */
    own(next: string | undefined): boolean {
      if (next === whose) return true
      held = true
      let kept = true
      const all = [
        ...aside,
        ...[...store.getState().channels].flatMap(([channel, messages]) =>
          messages.map((m) => ({ channel, message: m.state === 'queued' ? { ...m, waited: true } : m }))
        )
      ].flatMap((one) => {
        if (next === undefined || one.message.owner !== undefined) return [one]
        if (next === one.message.from || (next === '' && one.message.from === undefined)) return [{ ...one, message: { ...one.message, owner: next } }]
        kept &&= one.message.state === 'sent'
        return []
      })
      const theirs = ({ message }: (typeof all)[number]) => message.owner === next
      whose = next
      last = next ?? last
      aside = all.filter((one) => !theirs(one))
      const channels = byChannel(all.filter(theirs))
      store.setState({ channels })
      wake()
      for (const channel of channels.keys()) void run(channel)
      return kept
    },
    /** A message this window sent on a path of its own (an answer to a bot's question): no message here is taken for it. */
    delivered(channel: string, input: GroupSend, { messageId, sequence }: GroupReceipt) {
      const failed = (m: Outgoing) => m.state === 'failed' && !m.before
      store.setState({ written: note(messageId, input) })
      if (list(channel).some(failed)) put(channel, list(channel).map((m) => (failed(m) ? { ...m, before: sequence } : m)))
    },
    /** The person asked to try a failed message again: it goes to the end, as the newest message. */
    retry(channel: string, id: string) {
      const message = find(channel, id)
      if (message?.state !== 'failed') return
      const requeue = () => {
        const failed = find(channel, id)
        if (failed?.state !== 'failed') return
        put(channel, [
          ...list(channel).filter((m) => m !== failed),
          { ...failed, state: 'queued', order: Date.now(), since: Date.now(), before: undefined, waited: false, loose: undefined, tooManyFiles: undefined, tooManyMentions: undefined, behind: undefined, ...behind(channel) }
        ])
        void run(channel)
      }
      if (!message.saved || !port.mark) return requeue()
      if (again.has(id)) return
      again.add(id)
      // MMS sends no message that was given up before it knows.
      port
        .mark(id, 'queued', !!message.maybe)
        .then(requeue, (error) => {
          if ((error as { code?: string } | null)?.code === 'not_found') lost(channel, id)
          else port.unmarked?.('queued', error, id)
        })
        .finally(() => again.delete(id))
    },
    /**
     * Takes a message off the screen that is not on its way, and off this computer. It cannot take back one that arrived
     * after all. False when it could not be deleted here: it stays then, as it would be sent after a restart.
     */
    async remove(channel: string, id: string): Promise<boolean> {
      const removable = () => {
        const message = find(channel, id)
        return message?.state === 'failed' || (message?.state === 'queued' && store.getState().missing.has(channel)) ? message : undefined
      }
      const message = removable()
      if (!message) return true
      if (message.saved && port.remove) {
        try {
          await port.remove(id)
        } catch (error) {
          if ((error as { code?: string } | null)?.code !== 'not_found') return false
        }
        // It arrived meanwhile: that stays shown.
        if (find(channel, id)?.state === 'sent') return true
      }
      drop(channel, id)
      return true
    },
    /** The messages that may have arrived without an answer, for the Group's client to look for on a page it reads. */
    unsure: (channel: string) => list(channel).filter(isUnsure).map((m) => m.input.clientMessageId),
    /** The Group's client found these on a page the server gave it. Its word is final, as a receipt is. */
    arrived(channel: string, page: readonly Message[]) {
      for (const { clientMessageId, messageId, sequence, committed } of page) {
        const message = clientMessageId === undefined ? undefined : find(channel, clientMessageId)
        if (message && message.state !== 'sent') confirm(channel, message.input, { messageId, sequence, committed })
      }
    },
    /** The messages that can be one of `unsure`, as far as a window can tell. Which one is for the client to say. */
    doubtful<M extends Message>(channel: string, messages: readonly M[], myMemberId: string): M[] {
      const waiting = list(channel).filter(isUnsure)
      const { written } = store.getState()
      return messages.filter(
        (m) =>
          m.memberId === myMemberId &&
          !m.botId &&
          !written.has(m.messageId) &&
          waiting.some(({ after }) => after === undefined || BigInt(m.sequence) > BigInt(after))
      )
    },
    /** The channel was read up to `head`. */
    read(channel: string, head: string) {
      heads.set(channel, head)
    },
    /** The history on screen covers everything up to `head`: confirmed messages `of` it are the server's rows now. */
    settle(channel: string, head: string, of: (input: GroupSend) => boolean = () => true) {
      const messages = list(channel)
      const open = messages.filter((m) => m.state !== 'sent' || BigInt(m.sequence!) > BigInt(head) || !of(m.input))
      if (open.length !== messages.length) put(channel, open)
    },
    /** A Group, or a channel, refused this device: nothing goes there before it admits it again. */
    refuse(id: string) {
      refusing.add(id)
    },
    /** What waits there goes out at its next try. Waking it would also end the attempts of other Groups. */
    admit(id: string) {
      refusing.delete(id)
    },
    /** The live updates of a Group started, so its server is not too old: what waited for that goes out now, as any other message. */
    updated(groupId: string) {
      for (const [channel, messages] of store.getState().channels) {
        if (!messages.some((m) => m.behind && m.input.groupId === groupId)) continue
        put(channel, messages.map((m) => (m.behind ? { ...m, behind: undefined, since: Date.now() } : m)))
        pauses.get(channel)?.()
      }
    },
    /** The connection, the Group's client or the account changed: nothing more goes out before `listed`. */
    interrupt(nameless = false) {
      held = true
      // The account can have changed unnoticed: what was written while none was known goes out only when asked for again.
      if (nameless)
        for (const [channel, messages] of store.getState().channels)
          for (const { input, state, saved, maybe } of messages) {
            if (state !== 'queued' || saved) continue
            change(channel, input.clientMessageId, { state: 'failed' })
            port.failed(channel, !!maybe, input)
          }
      wake()
    },
    /**
     * The channels this member still has, from a complete list. From now on nothing goes out to any other that was known,
     * nor to one of `saving`, whose message is added later. What an interruption holds still waits for `listed`.
     */
    allow(now: ReadonlySet<string>, saving: Iterable<string> = []) {
      const known = [...allowed, ...store.getState().channels.keys(), ...saving]
      allowed = now
      store.setState({ missing: without(known) })
      for (const id of heads.keys()) if (!allowed.has(id)) heads.delete(id)
    },
    /** What an interruption held goes out, by the list last `allow`ed. */
    listed(now?: ReadonlySet<string>) {
      if (now) this.allow(now)
      if (!held) return
      held = false
      wake()
    },
    /** Whether leaving now loses a message on its way that is only in this window, or that one was given up. */
    sending: () => unsent(store.getState().channels) || unsent(byChannel(aside)),
    /** Ends this outbox and hands over what was not delivered. An attempt still running counts as unconfirmed. */
    park(): ParkedMessages {
      const left = byChannel(
        [...aside, ...[...store.getState().channels].flatMap(([channel, messages]) => messages.map((message) => ({ channel, message })))].filter(({ message }) => message.state !== 'sent')
      )
      stopped = true
      aside = []
      store.setState({ channels: new Map(), written: new Map() })
      wake()
      return left
    }
  }
}
/** The messages of this account whose channel is not listed: only their owner's list shows them (`UnsentGroupMessages`). */
export const unreachable = ({ channels, missing }: { channels: ParkedMessages; missing: ReadonlySet<string> }, owner: string | undefined) =>
  [...channels].flatMap(([channel, messages]) =>
    missing.has(channel) ? messages.filter((m) => m.state !== 'sent' && m.owner === owner).map((message) => ({ channel, message })) : []
  )
/** Written while no account was known, nor any before. */
export const nobodys = (m: Outgoing) => m.owner === undefined && m.from === undefined
const isUnsure = (m: Outgoing) => !!m.maybe && m.state !== 'sent'
/** Messages not delivered when their profile was left, by channel. In memory only. */
export type ParkedMessages = ReadonlyMap<string, readonly Outgoing[]>
export const unsent = (messages: ParkedMessages) => [...messages.values()].flat().some((m) => (m.state === 'queued' && !m.saved) || m.loose)
export type GroupOutbox = ReturnType<typeof createGroupOutbox>

export type TimelineRow<M extends Message = Message> = {
  /** The same before and after the server's copy replaces the one written here. */
  key: string
  message: M
  /** Set while the message is not confirmed. */
  outgoing?: Outgoing
  /** The files of a message written in this window, which it can show without reading them back. */
  files?: readonly GroupDraftFile[]
}

/** The channel's history with the messages written here in place. One is the server's copy only by the ID it was confirmed with. */
export function groupTimeline<M extends Message>(
  history: readonly M[],
  outgoing: readonly Outgoing[],
  written: ReadonlyMap<string, GroupSend>,
  myMemberId: string
): TimelineRow<M | Message>[] {
  const rows: TimelineRow<M | Message>[] = history.map((message) => {
    const mine = written.get(message.messageId)
    return { key: mine?.clientMessageId ?? message.messageId, message, files: mine?.files }
  })
  const shown = new Set(history.map((m) => m.messageId))
  const at = (sequence: string) => {
    const index = rows.findIndex((r) => r.message.sequence && BigInt(r.message.sequence) >= BigInt(sequence))
    return index < 0 ? rows.length : index
  }
  for (const m of outgoing) {
    const { clientMessageId: key, text, mentions, people, everyone, files, parentId, alsoInChannel, createdAt: created = m.since } = m.input
    const written = { memberId: myMemberId, text, mentions, people, everyone, created, ...(parentId ? { parentId } : {}), ...(alsoInChannel ? { alsoInChannel } : {}) }
    if (m.state === 'sent') {
      if (shown.has(m.messageId!)) continue
      const message = { ...written, messageId: m.messageId!, sequence: m.sequence! }
      rows.splice(at(m.sequence!), 0, { key, message, files })
      continue
    }
    const row = { key, message: { ...written, messageId: key, sequence: '' }, files, outgoing: m }
    if (m.before) rows.splice(at(m.before), 0, row)
    else rows.push(row)
  }
  return rows
}
