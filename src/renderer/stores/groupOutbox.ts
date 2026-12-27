import { createStore } from 'zustand/vanilla'
import type { GroupPage, GroupReceipt, GroupSend } from '../../shared/groups'

type Message = GroupPage['messages'][number]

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
  /** The server's own ID and sequence, once it confirmed the message. */
  messageId?: string
  sequence?: string
  /** A later message was delivered first, at this sequence: this one stays above it. */
  before?: string
}

/** Tried again quietly for this long before the message says it was not sent. */
export const GIVE_UP_MS = 30_000
const RETRY_MS = [1000, 2000, 4000, 8000]
const WRITTEN_LIMIT = 500
/** Failures that say nothing about the message itself. Anything else is a refusal, shown at once. */
const TRANSIENT = new Set<string | undefined>([
  undefined,
  'offline',
  'disconnected',
  'timeout',
  'busy',
  'rate_limited',
  'unavailable',
  'uncertain',
  'storage_unavailable',
  'pass_required',
  'pass_expired',
  'pass_invalid'
])
/** Refused before the message was handed on: it cannot have arrived. */
const NOT_TAKEN = new Set<string | undefined>(['busy', 'rate_limited'])

/**
 * Sends each channel's messages in order, one at a time, in the background. In memory only: nothing here is written
 * to disk, and it ends with the window or the profile. A message keeps its `clientMessageId` for every attempt, and
 * the Group's client answers a repeated one with the first receipt, so trying again never sends it twice.
 */
export function createGroupOutbox(
  port: {
    online(): boolean
    send(input: GroupSend): Promise<GroupReceipt>
    sent(channel: string): void
    denied(channel: string): void
    /** A message was given up. The channel may not be on screen. */
    failed(channel: string, maybe: boolean): void
  },
  /** What an earlier outbox of this profile still held (`park`). It waits for the Groups to be listed. */
  parked: ParkedMessages = new Map()
) {
  const store = createStore(() => ({
    channels: new Map<string, readonly Outgoing[]>(
      [...parked].map(([id, messages]) => [id, messages.map((m) => ({ ...m, waited: true }))])
    ),
    /** The messages this window sent, by the server's ID: their rows and mentions stay the same once read back. */
    written: new Map<string, GroupSend>()
  }))
  const running = new Set<string>()
  const heads = new Map<string, string>()
  /** Ends what each channel waits for now: an answer, or the pause before the next attempt. */
  const wakes = new Set<() => void>()
  // After an interruption nothing goes out until the Groups were listed again: access or the account may have changed.
  let held = parked.size > 0
  // Channels the last complete list left out. Their messages wait: a Group can be missing from one list and be back.
  let missing = new Set<string>()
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
  const change = (channel: string, id: string, next: Partial<Outgoing>) =>
    put(
      channel,
      list(channel).map((m) => (m.input.clientMessageId === id ? { ...m, ...next } : m))
    )
  const waitedAll = (channel: string) =>
    put(
      channel,
      list(channel).map((m) => (m.state === 'queued' && !m.waited ? { ...m, waited: true } : m))
    )
  function wake() {
    for (const end of [...wakes]) end()
  }
  function pause(ms: number) {
    return new Promise<void>((resolve) => {
      const end = () => {
        clearTimeout(timer)
        wakes.delete(end)
        resolve()
      }
      const timer = setTimeout(end, ms)
      wakes.add(end)
    })
  }
  /** One attempt. An interruption ends it as `offline`, without waiting for an answer that may never come. */
  function attempt(input: GroupSend) {
    return new Promise<GroupReceipt>((resolve, reject) => {
      const end = () => {
        wakes.delete(end)
        reject(Object.assign(new Error(), { code: 'offline' }))
      }
      wakes.add(end)
      port
        .send(input)
        .then(resolve, reject)
        .finally(() => wakes.delete(end))
    })
  }
  function confirm(channel: string, input: GroupSend, { messageId, sequence }: Pick<GroupReceipt, 'messageId' | 'sequence'>) {
    const written = note(messageId, input)
    let passed = false
    const messages = list(channel).map((m): Outgoing => {
      if (m.input.clientMessageId === input.clientMessageId) {
        passed = true
        return { ...m, state: 'sent', messageId, sequence, before: undefined }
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
        const { input, maybe } = message
        const id = input.clientMessageId
        let code: string | undefined = 'offline'
        const expired = () => Date.now() - message.since >= GIVE_UP_MS
        if (!held && !missing.has(channel) && !refusing.has(input.groupId) && !refusing.has(channel) && port.online() && !(message.waited && expired())) {
          change(channel, id, { maybe: true })
          const started = Date.now()
          try {
            const receipt = await attempt(input)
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
          } finally {
            // However it ended, no attempt takes this long: the computer slept meanwhile.
            if (Date.now() - started >= 2 * GIVE_UP_MS) waitedAll(channel)
          }
          // Found on a page meanwhile (`arrived`): it stays confirmed, however this attempt ended.
          if (find(channel, id)?.state !== 'queued') {
            tries = 0
            continue
          }
          if (NOT_TAKEN.has(code) || !TRANSIENT.has(code)) change(channel, id, { maybe })
        }
        if (!TRANSIENT.has(code) || expired()) {
          change(channel, id, { state: 'failed' })
          tries = 0
          port.failed(channel, !!find(channel, id)?.maybe)
          if (code === 'access_denied') port.denied(channel)
          continue
        }
        await pause(RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)]!)
        // Every message here waited, also one written meanwhile.
        waitedAll(channel)
      }
    } finally {
      running.delete(channel)
    }
  }
  // A message handed over keeps its time, also while the Groups are not listed yet.
  for (const channel of parked.keys()) void run(channel)
  return {
    store,
    /** Shows the message at once and sends it when its turn comes. */
    add(channel: string, input: GroupSend) {
      put(channel, [...list(channel), { input, state: 'queued', since: Date.now(), after: heads.get(channel) }])
      void run(channel)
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
      put(channel, [
        ...list(channel).filter((m) => m !== message),
        { ...message, state: 'queued', since: Date.now(), before: undefined, waited: false }
      ])
      void run(channel)
    },
    /** Takes a failed message off the screen. It cannot take back one that arrived after all. */
    remove(channel: string, id: string) {
      if (find(channel, id)?.state === 'failed')
        put(
          channel,
          list(channel).filter((m) => m.input.clientMessageId !== id)
        )
    },
    /** The messages that may have arrived without an answer, for the Group's client to look for on a page it reads. */
    unsure: (channel: string) => list(channel).filter(isUnsure).map((m) => m.input.clientMessageId),
    /** The Group's client found these on a page the server gave it. Its word is final, as a receipt is. */
    arrived(channel: string, page: readonly Message[]) {
      for (const { clientMessageId, messageId, sequence } of page) {
        const message = clientMessageId === undefined ? undefined : find(channel, clientMessageId)
        if (message && message.state !== 'sent') confirm(channel, message.input, { messageId, sequence })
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
    /** The history on screen covers everything up to `head`: confirmed messages in it are the server's rows now. */
    settle(channel: string, head: string) {
      const messages = list(channel)
      const open = messages.filter((m) => m.state !== 'sent' || BigInt(m.sequence!) > BigInt(head))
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
    /** The connection, the Group's client or the account changed: nothing more goes out before `listed`. */
    interrupt() {
      held = true
      wake()
    },
    /** The channels this member still has, from a complete list. Nothing goes out to any other. */
    listed(allowed: ReadonlySet<string>) {
      const { channels } = store.getState()
      missing = new Set([...channels.keys()].filter((id) => !allowed.has(id)))
      for (const id of heads.keys()) if (!allowed.has(id)) heads.delete(id)
      if (!held) return
      held = false
      wake()
    },
    /** Whether a message is still on its way: leaving now would lose it. */
    sending: () => unsent(store.getState().channels),
    /** Ends this outbox and hands over what was not delivered. An attempt still running counts as unconfirmed. */
    park(): ParkedMessages {
      const left = new Map(
        [...store.getState().channels]
          .map(([id, messages]): [string, readonly Outgoing[]] => [id, messages.filter((m) => m.state !== 'sent')])
          .filter(([, messages]) => messages.length)
      )
      stopped = true
      store.setState({ channels: new Map(), written: new Map() })
      wake()
      return left
    }
  }
}
const isUnsure = (m: Outgoing) => !!m.maybe && m.state !== 'sent'
/** Messages not delivered when their profile was left, by channel. In memory only. */
export type ParkedMessages = ReadonlyMap<string, readonly Outgoing[]>
export const unsent = (messages: ParkedMessages) => [...messages.values()].flat().some((m) => m.state === 'queued')
export type GroupOutbox = ReturnType<typeof createGroupOutbox>

export type TimelineRow<M extends Message = Message> = {
  /** The same before and after the server's copy replaces the one written here. */
  key: string
  message: M
  mentions?: readonly string[]
  /** Set while the message is not confirmed. */
  outgoing?: Outgoing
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
    return {
      key: mine?.clientMessageId ?? message.messageId,
      message,
      mentions: message.mentions ?? mine?.mentions
    }
  })
  const shown = new Set(history.map((m) => m.messageId))
  const at = (sequence: string) => {
    const index = rows.findIndex((r) => r.message.sequence && BigInt(r.message.sequence) >= BigInt(sequence))
    return index < 0 ? rows.length : index
  }
  for (const m of outgoing) {
    const { clientMessageId: key, text, mentions } = m.input
    if (m.state === 'sent') {
      if (shown.has(m.messageId!)) continue
      const message = { messageId: m.messageId!, sequence: m.sequence!, memberId: myMemberId, text }
      rows.splice(at(m.sequence!), 0, { key, message, mentions })
      continue
    }
    const row = { key, message: { messageId: key, sequence: '', memberId: myMemberId, text }, mentions, outgoing: m }
    if (m.before) rows.splice(at(m.before), 0, row)
    else rows.push(row)
  }
  return rows
}
