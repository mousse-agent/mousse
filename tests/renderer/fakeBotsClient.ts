/**
 * A fake of the Bot UI's daemon methods (`bots.personal.v2`) for renderer tests: bots, chats and
 * details held in memory, every call recorded, and the three bot events pushed by hand.
 */
import { vi } from 'vitest'
import { waitsOnOwner, type BotChatMessage, type BotChatQuestion, type BotChip, type BotDetail, type BotSummary } from '../../src/shared/bots/personal/chat'
import type { BotMemoryEntry } from '../../src/shared/bots/personal/memory'
import type { BotChatGrantView } from '../../src/shared/bots/personal/offers'
import type { BotComputerChoice, BotElsewhereComputer, BotReplyEvent } from '../../src/shared/bots/personal/methods'
import type { BotTransferResult } from '../../src/shared/bots/personal/transfer'
import type { BotTalkUsageEvent } from '../../src/shared/bots/personal/talkUsage'
import type { BotSandboxView } from '../../src/shared/bots/personal/sandbox'
import type { BotFileAccessView } from '../../src/shared/bots/personal/fileAccess'
import { noMarks, withMark, type BotMarksByRef } from '../../src/shared/bots/personal/marks'
import type { PersonalBotsClient, PersonalBotsEvents } from '../../src/renderer/services/personalBotsClient'
import type { SecretShareView } from '../../src/shared/secform'
import type { BotFolderListing } from '../../src/shared/bots/personal/remoteFiles'

const SONNET = { instanceId: 'claude', model: 'sonnet' }
const MODEL_CHOICES = {
  providers: [{ id: 'claude', instanceId: 'claude', label: 'Claude', models: [{ id: 'sonnet', label: 'Sonnet' }] }],
  computer: 'this_computer',
  computers: [{ id: 'this_computer', name: 'Desk' }]
}

export const readyBotModelChoices = {
  ...MODEL_CHOICES,
  last: { talk: SONNET, work: SONNET }
}

export const AT = '2026-11-07T09:00:00.000Z'

export function summary(id: string, over: Partial<BotSummary> = {}): BotSummary {
  return {
    id, name: `Bot ${id}`, description: `What ${id} does.`, look: { colour: 'teal', accessory: 'cap' },
    state: 'idle', stateText: '', unread: 0, createdAt: AT, ...over
  }
}

export function message(seq: number, over: Partial<BotChatMessage> = {}): BotChatMessage {
  return { seq, id: `m${seq}`, at: AT, author: 'bot', kind: 'text', text: `Message ${seq}`, chips: [], ...over }
}

export interface FakeBots {
  client: PersonalBotsClient
  events: PersonalBotsEvents
  bots: BotSummary[]
  chats: Record<string, BotChatMessage[]>
  details: Record<string, BotDetail>
  live: Record<string, { activationId: string; chip?: BotChip; status?: string }>
  /** Each bot's memory entries, as `bots.memory.list` returns them. */
  memory: Record<string, BotMemoryEntry[]>
  /** The bots here that take no offered messages. */
  offersClosed: Set<string>
  /** The marks this computer keeps on bots (`bots.marks.list`), by bot ref. */
  marks: BotMarksByRef
  /** The other computers where this one has Full bot access (`bots.remote.list`'s `computers`): New bot's Lives on. */
  remoteComputers: BotElsewhereComputer[]
  /**
   * The folders of another computer's bots, as that computer lists them (`bots.remote.files`), by `<botId>\n<path>`; an
   * Error is that computer's refusal. A folder not here is empty.
   */
  remoteFolders: Record<string, BotFolderListing | (Error & { code?: string })>
  /** Every paired other computer with online and Full-bot-access state (`bots.remote.list`'s `allComputers`). */
  allComputers?: BotComputerChoice[]
  /** Each bot's edit of Mousse's text (About → System instructions); absent: Mousse's text, `FAKE_MOUSSE_TEXT`. */
  systemText: Record<string, string>
  /** How many times each bot's system instructions were saved: its revision is `rev-<n>`. */
  systemRevision: Record<string, number>
  /** Each bot's command sandbox (`bots.sandbox.get`); absent: the service has no sandbox switch (an older one). */
  sandboxes: Record<string, BotSandboxView>
  /** Each bot's file access on its computer (`bots.fileAccess.get`); absent: the service has none (an older one). */
  fileAccess: Record<string, BotFileAccessView>
  /** What Install what's missing answers (`bots.sandbox.install`). */
  installCommand?: string
  /** Each bot of another computer's chat grant ("Allow for this chat") as this window sees it; absent: none, never one. */
  grants: Record<string, BotChatGrantView>
  calls: Array<[string, ...unknown[]]>
  emit: {
    changed(botId: string): void
    /** The marks changed (`bots:changed` with `marks`), from another window of this computer. */
    marks(): void
    /** The window's service connection was opened again (`bots:changed` with `reread`); with a bot, its chat stream did. */
    reread(botId?: string): void
    /** The other computers' bots changed (`bots:changed` with `remote`). */
    remote(): void
    /** A chat's grant opened or ended (`bots:changed` with `remote` and `grant`, the bot's qualified id). */
    grant(botId: string): void
    /** A bot of another computer writing its reply (`bots:reply`). */
    reply(event: BotReplyEvent): void
    /** What a bot of another computer's computer told of the provider it talks on (`bots:usage`). */
    usage(event: BotTalkUsageEvent): void
    message(botId: string, message: BotChatMessage): void
    /** `status`: what the activation said it is doing now; absent clears it. */
    activity(botId: string, chip: BotChip | null, activationId?: string, status?: string, answers?: string): void
  }
}

export function fakeBots(initial: { bots?: BotSummary[]; chats?: Record<string, BotChatMessage[]>; details?: Record<string, BotDetail>; memory?: Record<string, BotMemoryEntry[]>; marks?: BotMarksByRef } = {}): FakeBots {
  const listeners = { changed: new Set<(e: { botId?: string; reread?: boolean; remote?: boolean; marks?: boolean; grant?: string }) => void>(), message: new Set<(e: { botId: string; message: BotChatMessage }) => void>(), activity: new Set<(e: { botId: string; activationId: string; chip: BotChip | null; status?: string; answers?: string }) => void>(), reply: new Set<(e: BotReplyEvent) => void>(), usage: new Set<(e: BotTalkUsageEvent) => void>() }
  const fake: FakeBots = {
    bots: [...(initial.bots ?? [])],
    chats: { ...(initial.chats ?? {}) },
    details: { ...(initial.details ?? {}) },
    live: {},
    memory: { ...(initial.memory ?? {}) },
    offersClosed: new Set(),
    marks: { ...(initial.marks ?? {}) },
    remoteComputers: [],
    remoteFolders: {},
    systemText: {},
    systemRevision: {},
    sandboxes: {},
    fileAccess: {},
    grants: {},
    calls: [],
    client: undefined as unknown as PersonalBotsClient,
    events: {
      onChanged: (cb) => { listeners.changed.add(cb); return () => listeners.changed.delete(cb) },
      onMessage: (cb) => { listeners.message.add(cb); return () => listeners.message.delete(cb) },
      onActivity: (cb) => { listeners.activity.add(cb); return () => listeners.activity.delete(cb) },
      onReply: (cb) => { listeners.reply.add(cb); return () => listeners.reply.delete(cb) },
      onUsage: (cb) => { listeners.usage.add(cb); return () => listeners.usage.delete(cb) },
      // The preload's path for a composer file: a picked or dropped file's own, a temporary copy of a pasted one.
      attachmentPath: vi.fn(async (file: File) => (file.name.startsWith('image-') ? `/tmp/mousse-bot-attachments/1/${file.name}` : `/home/me/Desktop/${file.name}`))
    },
    emit: {
      changed: (botId) => { for (const cb of listeners.changed) cb({ botId }) },
      marks: () => { for (const cb of listeners.changed) cb({ marks: true }) },
      reread: (botId) => { for (const cb of listeners.changed) cb({ reread: true, ...(botId ? { botId } : {}) }) },
      remote: () => { for (const cb of listeners.changed) cb({ remote: true }) },
      grant: (botId) => { for (const cb of listeners.changed) cb({ remote: true, grant: botId }) },
      reply: (event) => { for (const cb of listeners.reply) cb(event) },
      usage: (event) => { for (const cb of listeners.usage) cb(event) },
      message: (botId, row) => { for (const cb of listeners.message) cb({ botId, message: row }) },
      activity: (botId, chip, activationId = 'act1', status, answers) => { for (const cb of listeners.activity) cb({ botId, activationId, chip, ...(status ? { status } : {}), ...(answers ? { answers } : {}) }) }
    }
  }
  const find = (botId: string) => {
    const bot = fake.bots.find((entry) => entry.id === botId)
    if (!bot) throw Object.assign(new Error('No such bot'), { code: 'bot_not_found' })
    return bot
  }
  const put = (bot: BotSummary) => { fake.bots = fake.bots.map((entry) => (entry.id === bot.id ? bot : entry)); return bot }
  const detail = (botId: string): BotDetail => fake.details[botId] ?? { summary: find(botId), permissions: [], runs: [] }
  /** Reminders cancelled here, which Undo (`restoreReminder`) brings back. */
  const cancelledReminders = new Map<string, NonNullable<BotDetail['reminders']>[number]>()
  const record = <T>(name: string, args: unknown[], result: () => T) => { fake.calls.push([name, ...args]); return Promise.resolve().then(result) }
  let seq = 1000
  /** One open question settled: the message that asked it as it is now, its other questions as they were. */
  const settle = (botId: string, questionId: string, change: Partial<BotChatQuestion>) => {
    const asked = (row: BotChatMessage) => row.questions ?? (row.question ? [row.question] : [])
    const bubble = (fake.chats[botId] ?? []).find((row) => asked(row).some((entry) => entry.questionId === questionId))
    const before = bubble && asked(bubble).find((entry) => entry.questionId === questionId)
    if (!bubble || !before) throw Object.assign(new Error('This bot has no such question.'), { code: 'question_not_found' })
    if (before.status === 'answered') throw Object.assign(new Error('This was already answered.'), { code: 'question_answered' })
    const question: BotChatQuestion = { ...before, ...change }
    const { waiting: _waiting, ...rest } = bubble
    const next = { ...rest, ...(bubble.question?.questionId === questionId ? { question } : {}), ...(bubble.questions ? { questions: bubble.questions.map((entry) => (entry.questionId === questionId ? question : entry)) } : {}) }
    fake.chats[botId] = fake.chats[botId]!.map((row) => (row.id === bubble.id ? next : row))
    return next
  }
  const shared: SecretShareView[] = []
  fake.client = {
    // A bot with `lives` is one of another computer's: listed by `bots.remote.list`, never by this computer's own list.
    list: vi.fn(() => record('list', [], () => fake.bots.filter((bot) => !bot.lives).map((bot) => ({ ...bot })))),
    remoteList: vi.fn(() => record('remoteList', [], () => ({
      bots: fake.bots.filter((bot) => bot.lives).map((bot) => ({ ...bot })),
      computers: fake.remoteComputers.map((computer) => ({ ...computer })),
      ...(fake.allComputers ? { allComputers: fake.allComputers.map((computer) => ({ ...computer })) } : {})
    }))),
    transfer: vi.fn((botId: string, targetNode: string) => record('transfer', [botId, targetNode], (): BotTransferResult => {
      const existing = find(botId)
      const rawId = botId.includes(':') ? botId.slice(botId.indexOf(':') + 1) : botId
      const targetChoice = (fake.allComputers ?? []).find((c) => c.id === targetNode)
        ?? fake.remoteComputers.find((c) => c.node === targetNode)
      const moved: BotSummary = targetNode === 'this_computer'
        ? { ...existing, id: rawId, lives: undefined }
        : { ...existing, id: `${targetNode}:${rawId}`, lives: { node: targetNode, name: targetChoice?.name ?? targetNode } }
      // A private bot is listed on its own computer alone.
      fake.bots = [...fake.bots.filter((entry) => entry.id !== botId && entry.id !== moved.id), ...(moved.private && moved.lives ? [] : [moved])]
      if (fake.chats[botId]) { fake.chats[moved.id] = fake.chats[botId]!; delete fake.chats[botId] }
      if (fake.details[botId]) { fake.details[moved.id] = { ...fake.details[botId]!, summary: moved }; delete fake.details[botId] }
      return { bot: moved, previousBotId: botId, targetNode }
    })),
    focus: vi.fn((botId, focused) => record('focus', [botId, focused], () => undefined)),
    create: vi.fn((input) => record('create', [input], () => {
      const bot = summary(`new${fake.bots.length + 1}`, { name: input.name ?? 'Inbox helper', description: input.description, look: input.look, state: 'working', stateText: 'Working…' })
      fake.bots.push(bot)
      return bot
    })),
    get: vi.fn((botId) => record('get', [botId], () => detail(botId))),
    update: vi.fn((botId, change) => record('update', [botId, change], () => put({ ...find(botId), ...change }))),
    pause: vi.fn((botId) => record('pause', [botId], () => put({ ...find(botId), state: 'paused', stateText: 'Paused' }))),
    resume: vi.fn((botId) => record('resume', [botId], () => put({ ...find(botId), state: 'idle', stateText: '' }))),
    remove: vi.fn((botId) => record('remove', [botId], () => { fake.bots = fake.bots.filter((bot) => bot.id !== botId); return { purgeAt: '2026-12-07T09:00:00.000Z' } })),
    messages: vi.fn((botId, page = {}) => record('messages', [botId, page], () => {
      const all = fake.chats[botId] ?? []
      const before = page.beforeSeq === undefined ? all : all.filter((row) => row.seq < page.beforeSeq!)
      // As the service: the newest page also brings every message that waits on the owner, however old.
      return { messages: before.filter((row) => !row.waiting).slice(-(page.limit ?? 100)), ...(fake.live[botId] ? { live: fake.live[botId] } : {}), ...(page.beforeSeq === undefined ? { open: all.filter(waitsOnOwner) } : {}) }
    })),
    send: vi.fn((botId, text, clientRequestId, attachments, replyTo) => record('send', [botId, text, clientRequestId, attachments, ...(replyTo ? [replyTo] : [])], () => {
      // The service saves the files in the bot's files folder; the row names the copies: by full path on this
      // computer, by their place in the bot's files folder (`bots.chat.file`) for another computer's bot.
      const remote = fake.bots.some((bot) => bot.id === botId && bot.lives)
      const saved = attachments?.map((file) => ({ name: file.name, path: `${remote ? '' : `/home/me/.mousse/bots/files/${botId}/`}attachments/2026-11-08/${file.name}` }))
      const quoted = replyTo ? (fake.chats[botId] ?? []).find((entry) => entry.id === replyTo) : undefined
      const row = message(++seq, { id: `sent:${clientRequestId}`, author: 'owner', text, clientRequestId, ...(saved?.length ? { attachments: saved } : {}), ...(quoted ? { replyTo: { id: quoted.id, author: quoted.author, text: quoted.text } } : {}) })
      fake.chats[botId] = [...(fake.chats[botId] ?? []), row]
      return row
    })),
    // A file of another computer's bot, copied to this computer (`bots.remote.file`).
    remoteFile: vi.fn((botId, path, hash, width) => record('remoteFile', width ? [botId, path, hash, width] : hash ? [botId, path, hash] : [botId, path], () => {
      const name = path.split('/').pop() ?? path
      return { path: `/home/me/.mousse/bots/remote-files/${name}`, name, size: 1 }
    })),
    // How large such a file is and how it starts, without copying it (`bots.remote.fileInfo`).
    remoteFileInfo: vi.fn((botId, path) => record('remoteFileInfo', [botId, path], () => ({ size: 1 }))),
    // A folder of another computer's bot's files folder, as that computer lists it (`bots.remote.files`).
    remoteFolder: vi.fn((botId, path) => record('remoteFolder', [botId, path], () => {
      const listed = fake.remoteFolders[`${botId}\n${path}`] ?? { entries: [] }
      if (listed instanceof Error) throw listed
      return structuredClone(listed)
    })),
    // A picture from the web another computer's bot's message shows, kept here by its hash (`bots.remote.webPicture`).
    remoteWebPicture: vi.fn((botId, messageId, src, hash, width) => record('remoteWebPicture', [botId, messageId, src, hash, width], () => ({ path: `/home/me/.mousse/bots/remote-files/web-${(hash ?? 'f'.repeat(16)).slice(0, 16)}.png`, name: `web-${(hash ?? 'f'.repeat(16)).slice(0, 16)}.png`, size: 3 }))),
    // A picture from the web a bot's message shows, as the bot's computer hands it over (`bots.chat.webPicture`): three bytes.
    webPicture: vi.fn((botId, messageId, src, offset) => record('webPicture', [botId, messageId, src, offset], () => ({ mime: 'image/png', size: 3, offset, dataB64: 'AQID' }))),
    retry: vi.fn((botId) => record('retry', [botId], () => undefined)),
    stop: vi.fn((botId, activationId?: string) => record('stop', activationId ? [botId, activationId] : [botId], () => undefined)),
    stopWork: vi.fn((botId, workId) => record('stopWork', [botId, workId], () => undefined)),
    markRead: vi.fn((botId, at) => record('markRead', [botId, at], () => undefined)),
    typing: vi.fn((botId) => record('typing', [botId], () => undefined)),
    bringUp: vi.fn((botId, messageId) => record('bringUp', [botId, ...(messageId ? [messageId] : [])], () => {
      // As the service, for an owner who just came: the picked one, else the newest, moves to the chat's end.
      const row = (fake.chats[botId] ?? []).filter((entry) => entry.waiting && (messageId === undefined || entry.id === messageId)).at(-1)
      if (!row) return undefined
      const { waiting: _waiting, ...rest } = row
      const up = { ...rest, seq: ++seq }
      fake.chats[botId] = [...fake.chats[botId]!.filter((entry) => entry.id !== row.id), up]
      return up
    })),
    react: vi.fn((botId, messageId, emoji) => record('react', [botId, messageId, emoji], () => {
      const rows = fake.chats[botId] ?? []
      const at = rows.findIndex((entry) => entry.id === messageId)
      if (at < 0) throw new Error('No such message')
      const { reaction: _old, ...rest } = rows[at]!
      rows[at] = emoji === null ? rest : { ...rest, reaction: emoji }
      return rows[at]!
    })),
    undoSettings: vi.fn((botId, messageId) => record('undoSettings', [botId, messageId], () => {
      const rows = fake.chats[botId] ?? []
      const at = rows.findIndex((entry) => entry.id === messageId)
      rows[at] = { ...rows[at]!, cards: rows[at]!.cards!.map((card) => {
        if (card.type !== 'settings') return card
        const { undo: _undo, ...rest } = card
        return { ...rest, undone: true as const }
      }) }
      return rows[at]!
    })),
    answer: vi.fn((botId, askId, answer) => record('answer', [botId, askId, answer], () => {
      const rows = fake.chats[botId] ?? []
      const row = rows.find((entry) => entry.ask?.askId === askId)
      if (!row?.ask) throw new Error('No such ask')
      const next = { ...row, ask: { ...row.ask, status: answer === 'allow' ? 'allowed' as const : 'not_now' as const } }
      fake.chats[botId] = rows.map((entry) => (entry.id === row.id ? next : entry))
      return next
    })),
    answerAction: vi.fn(async () => ({ status: 'done' })),
    // A tap or the owner's words on one question: their reply to its bubble, and that question answered. An answer to a
    // question work asked belongs to that work (its activation), as the service records it.
    answerQuestion: vi.fn((botId, questionId, answer, clientRequestId) => record('answerQuestion', [botId, questionId, answer], () => {
      // A card's answers sent together are the owner's message listing them, not a tap.
      const card = Array.isArray(answer) ? answer : undefined
      const text = card ? card.map((entry, index) => `${index + 1}. ${'choice' in entry ? entry.choice : entry.text.trim()}`).join('\n') : 'choice' in answer ? answer.choice : answer.text
      const tapped = !card && 'choice' in answer
      const bubble = settle(botId, questionId, { status: 'answered', ...(card ? {} : { answer: text, answeredWith: tapped ? 'choice' : 'text' }) })
      const reply = message(++seq, { id: `sent:${clientRequestId}`, author: 'owner', text, clientRequestId, replyTo: { id: bubble.id, author: 'bot', text: bubble.text.slice(0, bubble.plainFrom).trim() }, answers: { questionId, tapped }, ...(bubble.activationId ? { activationId: bubble.activationId } : {}) })
      fake.chats[botId] = [...fake.chats[botId]!, reply]
      return { message: reply, question: bubble }
    })),
    // Skip writes no message: the question's bubble says it was skipped.
    skipQuestion: vi.fn((botId, questionId) => record('skipQuestion', [botId, questionId], () => ({ question: settle(botId, questionId, { status: 'answered', skipped: true }) }))),
    setPermission: vi.fn((botId, permissionId, enabled) => record('setPermission', [botId, permissionId, enabled], () => {
      const next = permissionId === 'full_trust' ? { ...detail(botId), fullTrust: enabled } : { ...detail(botId), permissions: detail(botId).permissions.map((item) => item.id === permissionId ? { ...item, enabled } : item) }
      fake.details[botId] = next
      return next
    })),
    revokePermission: vi.fn((botId, permissionId) => record('revokePermission', [botId, permissionId], () => {
      const next = { ...detail(botId), permissions: detail(botId).permissions.filter((item) => item.id !== permissionId) }
      fake.details[botId] = next
      return next
    })),
    addSchedule: vi.fn((botId, when, prompt, model) => record('addSchedule', [botId, when, prompt, model], () => detail(botId))),
    model: vi.fn((botId) => record('model', [botId], () => ({ ...MODEL_CHOICES, slots: { talk: null, work: null } }))),
    setSlots: vi.fn((botId, change) => record('setSlots', [botId, change], () => detail(botId).summary)),
    setCustomSlot: vi.fn((botId, name, pick, description) => record('setCustomSlot', [botId, name, pick, description], () => detail(botId).summary)),
    clearChat: vi.fn((botId) => record('clearChat', [botId], () => { fake.chats[botId] = [] })),
    wipeMemory: vi.fn((botId, keep) => record('wipeMemory', [botId, keep], () => {
      // History only: the chat goes and the listed entries (the owner's and the bot's notes) stay.
      const before = fake.memory[botId] ?? []
      if (keep) fake.chats[botId] = []
      else fake.memory[botId] = []
      return { forgotten: keep ? 0 : before.length }
    })),
    reset: vi.fn((botId) => record('reset', [botId], () => {
      fake.chats[botId] = []
      fake.memory[botId] = []
      return detail(botId).summary
    })),
    modelChoices: vi.fn((node?: string) => record('modelChoices', node ? [node] : [], () => readyBotModelChoices)),
    removeSchedule: vi.fn((botId, scheduleId) => record('removeSchedule', [botId, scheduleId], () => {
      const next = { ...detail(botId), runs: detail(botId).runs.filter((item) => item.id !== scheduleId) }
      fake.details[botId] = next
      return next
    })),
    // A paused schedule has no next run; one resumed runs again in an hour.
    setSchedulePaused: vi.fn((botId, scheduleId, paused) => record('setSchedulePaused', [botId, scheduleId, paused], () => {
      const next = { ...detail(botId), runs: detail(botId).runs.map(({ paused: _was, nextAt, ...item }) => item.id !== scheduleId ? { ...item, ...(_was ? { paused: _was } : {}), ...(nextAt ? { nextAt } : {}) } : { ...item, ...(paused ? { paused: true as const } : { nextAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }) }) }
      fake.details[botId] = next
      return next
    })),
    cancelReminder: vi.fn((botId, reminderId) => record('cancelReminder', [botId, reminderId], () => {
      const gone = (detail(botId).reminders ?? []).find((item) => item.id === reminderId)
      if (gone) cancelledReminders.set(`${botId}\n${reminderId}`, gone)
      const next = { ...detail(botId), reminders: (detail(botId).reminders ?? []).filter((item) => item.id !== reminderId) }
      fake.details[botId] = next
      return next
    })),
    // Undo on a reminder's row: the one cancelled here waits again.
    restoreReminder: vi.fn((botId, reminderId) => record('restoreReminder', [botId, reminderId], () => {
      const back = cancelledReminders.get(`${botId}\n${reminderId}`)
      if (!back) throw Object.assign(new Error('This reminder can no longer be brought back.'), { code: 'reminder_not_restored' })
      cancelledReminders.delete(`${botId}\n${reminderId}`)
      const next = { ...detail(botId), reminders: [...(detail(botId).reminders ?? []), back] }
      fake.details[botId] = next
      return next
    })),
    exportMemory: vi.fn((botId, dir) => record('exportMemory', [botId, dir], () => ({ files: [`${dir}/memory.md`] }))),
    memory: vi.fn((botId) => record('memory', [botId], () => ({ entries: (fake.memory[botId] ?? []).map((entry) => ({ ...entry })), gauge: 'core 0/2,000' }))),
    forgetMemory: vi.fn((botId, id) => record('forgetMemory', [botId, id], () => { fake.memory[botId] = (fake.memory[botId] ?? []).filter((entry) => entry.id !== id) })),
    editMemory: vi.fn((botId, ref, text) => record('editMemory', [botId, ref, text], () => {
      const at = (fake.memory[botId] ?? []).findIndex((entry) => entry.ref === ref)
      if (at < 0) throw Object.assign(new Error('This memory changed since you opened it.'), { code: 'invalid_params' })
      const old = fake.memory[botId]![at]!
      const entry = { ...old, version: old.version + 1, ref: `${old.id}v${old.version + 1}`, text, by: 'you said' as const }
      fake.memory[botId]![at] = entry
      return { ...entry }
    })),
    marks: vi.fn(() => record('marks', [], () => structuredClone(fake.marks))),
    setMark: vi.fn((botId, mark, on) => record('setMark', [botId, mark, on], () => {
      const next = withMark(fake.marks[botId] ?? {}, mark, on, AT)
      if (noMarks(next)) delete fake.marks[botId]
      else fake.marks[botId] = next
      return structuredClone(fake.marks)
    })),
    setPrivate: vi.fn((botId, on) => record('setPrivate', [botId, on], () => {
      if (on) fake.offersClosed.add(botId)
      fake.bots = fake.bots.map((bot) => {
        if (bot.id !== botId) return bot
        const { private: _was, ...rest } = bot
        return on ? { ...rest, private: true as const } : rest
      })
      return fake.bots.find((bot) => bot.id === botId)!
    })),
    setOffers: vi.fn((botId, open) => record('setOffers', [botId, open], () => {
      if (open) fake.offersClosed.delete(botId)
      else fake.offersClosed.add(botId)
      return (fake.details[botId] = { ...detail(botId), offers: open })
    })),
    // An offered message's Send and state, as this computer's daemon answers them; a test replaces them to script one.
    offerSend: vi.fn((input) => record('offerSend', [input], () => ({ state: 'delivered' as const, delivered: { to: { botId: input.to, name: fake.bots.find((bot) => bot.id === input.to)?.name ?? input.to }, at: '2026-12-01T10:00:00.000Z' } }))),
    offerState: vi.fn((botId, offerIds) => record('offerState', [botId, offerIds], () => ({
      recipients: fake.bots.filter((bot) => !bot.lives && !fake.offersClosed.has(bot.id)).map((bot) => ({ botId: bot.id, name: bot.name })),
      delivered: {}
    }))),
    // A chat's grant, as this computer's daemon keeps it for this window: open for this window, ended by it, or read.
    grantState: vi.fn((botId) => record('grantState', [botId], () => fake.grants[botId] ?? { active: false, recipients: [] })),
    grantOpen: vi.fn((botId, recipients) => record('grantOpen', [botId, recipients], () => {
      const at = Date.parse('2026-12-01T10:00:00.000Z')
      const grant = {
        active: true,
        mine: true as const,
        recipients: recipients.map((id) => ({ botId: id, name: fake.bots.find((bot) => bot.id === id)?.name ?? id })),
        openedAt: new Date(at).toISOString(),
        endsAt: new Date(at + 10 * 60_000).toISOString()
      }
      fake.grants[botId] = grant
      return grant
    })),
    grantEnd: vi.fn((botId) => record('grantEnd', [botId], () => {
      const grant = { active: false, recipients: [], ended: 'ended' as const }
      fake.grants[botId] = grant
      return grant
    })),
    systemInstructions: vi.fn((botId) => record('systemInstructions', [botId], () => systemOf(botId))),
    sandbox: vi.fn((botId, recheck) => record('sandbox', [botId, ...(recheck ? [recheck] : [])], () => structuredClone(sandboxOf(botId)))),
    // A change as the bot's computer keeps it: the revision goes up; turned off, commands run on the owner's path.
    setSandbox: vi.fn((botId, change) => record('setSandbox', [botId, change], () => {
      const before = sandboxOf(botId)
      if (change.expectedRevision !== undefined && change.expectedRevision !== before.setting.revision)
        throw Object.assign(new Error('This setting changed. Showing it as it is now.'), { code: 'stale' })
      const allowances = change.removeAllowance ? (before.setting.allowances ?? []).filter((allowance) => allowance.id !== change.removeAllowance) : before.setting.allowances
      const { allowances: _was, ...kept } = before.setting
      const setting = { ...kept, ...(change.sandbox ? { sandbox: change.sandbox } : {}), ...(change.network ? { network: change.network } : {}), ...(change.servers ? { servers: change.servers } : {}), ...(allowances?.length ? { allowances } : {}), revision: before.setting.revision + 1 }
      const policy: BotSandboxView['policy'] = setting.sandbox === 'off' ? { kind: 'open', revision: setting.revision }
        : before.policy.kind === 'unavailable' ? { ...before.policy, revision: setting.revision }
          : { kind: 'held', revision: setting.revision, network: setting.network }
      fake.sandboxes[botId] = { ...before, setting, policy }
      return structuredClone(fake.sandboxes[botId]!)
    })),
    // A server opened or closed as the bot's computer keeps it (Local servers): the revision stays; with an ask's id, that
    // ask's card is answered and its message published again, as the service does.
    // `/secform` as the bot's computer keeps it: the chip's view comes back (names only), and its chat gets the chip's line.
    shareSecrets: vi.fn((botId, input) => record('shareSecrets', [botId, input], () => {
      const share: SecretShareView = { shareId: `share-${shared.length + 1}`, threadId: `home-${botId}`, names: input.fields.map((field) => field.name), createdAt: AT, expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(), botId, state: 'saved' }
      shared.push(share)
      const line = message(++seq, { id: `bm_secform_${share.shareId}`, kind: 'notice', text: `Shared ${share.names.join(', ')}`, systemLine: true, secretShare: { shareId: share.shareId } })
      fake.chats[botId] = [...(fake.chats[botId] ?? []), line]
      fake.emit.message(botId, line)
      return { ...share }
    })),
    secretShares: vi.fn((botId) => record('secretShares', [botId], () => shared.filter((share) => share.botId === botId).map((share) => ({ ...share })))),
    revokeSecretShare: vi.fn((botId, shareId) => record('revokeSecretShare', [botId, shareId], () => {
      const share = shared.find((entry) => entry.shareId === shareId && entry.botId === botId)
      if (!share) throw Object.assign(new Error('These secrets are no longer listed.'), { code: 'share_gone' })
      share.state = 'revoked'
      return { ...share }
    })),
    sandboxForward: vi.fn((botId, change, expectedRevision, askId?: string) => record('sandboxForward', askId !== undefined ? [botId, change, expectedRevision, askId] : [botId, change, expectedRevision], () => {
      const before = sandboxOf(botId)
      if (expectedRevision !== before.setting.revision) throw Object.assign(new Error('This setting changed on another device. Look again, then change it.'), { code: 'stale' })
      const servers = before.servers ?? { hold: 'inside' as const, forwards: [] }
      const opened = 'open' in change
        ? { id: `fw${servers.forwards.length + 1}`, port: change.open.port, hostPort: change.open.to === 'browser' ? 51234 : change.open.to, browser: change.open.to === 'browser', revision: expectedRevision }
        : undefined
      const forwards = 'close' in change ? servers.forwards.filter((forward) => forward.id !== change.close) : [...servers.forwards, opened!]
      fake.sandboxes[botId] = { ...before, servers: { ...servers, forwards } }
      if (askId !== undefined) {
        const row = (fake.chats[botId] ?? []).find((entry) => entry.ask?.askId === askId)
        if (row?.ask) {
          const next = { ...row, ask: { ...row.ask, status: 'allowed' as const } }
          fake.chats[botId] = fake.chats[botId]!.map((entry) => (entry.id === row.id ? next : entry))
          fake.emit.message(botId, next)
        }
      }
      return { ...structuredClone(fake.sandboxes[botId]!), ...(opened ? { opened } : {}) }
    })),
    sandboxInstall: vi.fn((botId, entry?: string) => record('sandboxInstall', entry !== undefined ? [botId, entry] : [botId], () => (fake.installCommand ? { command: fake.installCommand } : {}))),
    fileAccess: vi.fn((botId) => record('fileAccess', [botId], () => structuredClone(fileAccessOf(botId)))),
    // A change as the bot's computer keeps it (only its revision: a test sets the rows it wants next). With an ask's id,
    // that ask's card is answered and its message published again, as the service does.
    setFileAccess: vi.fn((botId, change, expectedRevision, askId?: string) => record('setFileAccess', askId !== undefined ? [botId, change, expectedRevision, askId] : [botId, change, expectedRevision], () => {
      const before = fileAccessOf(botId)
      if (expectedRevision !== before.setting.revision) throw Object.assign(new Error('File access changed on another device. Look again, then choose.'), { code: 'stale' })
      fake.fileAccess[botId] = { ...before, setting: { ...before.setting, revision: before.setting.revision + 1 } }
      if (askId !== undefined) {
        const row = (fake.chats[botId] ?? []).find((entry) => entry.ask?.askId === askId)
        if (row?.ask) {
          const next = { ...row, ask: { ...row.ask, status: 'allowed' as const } }
          fake.chats[botId] = fake.chats[botId]!.map((entry) => (entry.id === row.id ? next : entry))
          fake.emit.message(botId, next)
        }
      }
      return structuredClone(fake.fileAccess[botId]!)
    })),
    // A kept background command let through: no longer kept; Keep allowing saves what the card stated first.
    sandboxLaunch: vi.fn((botId, launchId, answer, expectedRevision) => record('sandboxLaunch', [botId, launchId, answer, expectedRevision], () => {
      const before = sandboxOf(botId)
      if (!before.launches?.includes(launchId)) throw Object.assign(new Error('This command is no longer waiting.'), { code: 'launch_gone' })
      const { launches: _kept, ...rest } = before
      const allowance = { id: `sa-${launchId}`, access: 'outside' as const, reason: 'unsupported_os' as const, at: '2026-12-01T00:00:00.000Z' }
      const after: BotSandboxView = answer === 'keep_allowing' ? { ...rest, setting: { ...rest.setting, allowances: [...rest.setting.allowances ?? [], allowance], revision: rest.setting.revision + 1 } } : rest
      fake.sandboxes[botId] = after
      return structuredClone(after)
    })),
    setSystemInstructions: vi.fn((botId, text, expectedRevision) => record('setSystemInstructions', [botId, text, expectedRevision], () => {
      if (expectedRevision !== undefined && expectedRevision !== systemOf(botId).revision)
        throw Object.assign(new Error('These instructions changed on another device. Look again, then save.'), { code: 'stale' })
      fake.systemRevision[botId] = (fake.systemRevision[botId] ?? 0) + 1
      if (text === null || text === FAKE_MOUSSE_TEXT) delete fake.systemText[botId]
      else fake.systemText[botId] = text
      const { systemEdited: _edited, ...rest } = find(botId)
      const next = put(botId in fake.systemText ? { ...rest, systemEdited: true } : rest)
      if (fake.details[botId]) fake.details[botId] = { ...fake.details[botId]!, summary: next }
      return systemOf(botId)
    }))
  }
  // A bot without one answers as a service from before the sandbox switch.
  const sandboxOf = (botId: string): BotSandboxView => {
    const view = fake.sandboxes[botId]
    if (!view) throw Object.assign(new Error('Unknown method'), { code: 'method_not_found' })
    return view
  }
  const fileAccessOf = (botId: string): BotFileAccessView => {
    const view = fake.fileAccess[botId]
    if (!view) throw Object.assign(new Error('Unknown method'), { code: 'method_not_found' })
    return view
  }
  const systemOf = (botId: string) => ({ text: fake.systemText[botId] ?? FAKE_MOUSSE_TEXT, edited: botId in fake.systemText, behind: false, maxBytes: 40_000, revision: `rev-${fake.systemRevision[botId] ?? 0}` })
  return fake
}

/** Mousse's text of a bot's chat turns in the fake service. */
export const FAKE_MOUSSE_TEXT = 'You are a personal bot in Mousse.\n\nHow you talk\n- Answer first.'

/**
 * A preload stand-in: the bot events come from `fake`, `overrides` replace whole groups or single
 * functions (`{ dialog: { pickFolder } }`), every other `on…` returns an unsubscribe and every
 * other call fails as if the service were offline.
 */
export function installPreload(fake: FakeBots, overrides: Record<string, Record<string, unknown>> = {}): void {
  const call = (name: string) => (name.startsWith('on') ? () => () => {} : async () => { throw new Error('offline') })
  const group = (known: Record<string, unknown> = {}) => new Proxy(known, { get: (target, key: string) => target[key] ?? call(key) })
  const groups: Record<string, unknown> = {
    personalBots: fake.events,
    app: group({ setViewedBot: vi.fn(async () => undefined), ...overrides.app }),
    dialog: group({ pickFolder: vi.fn(async () => null), ...overrides.dialog })
  }
  for (const [name, value] of Object.entries(overrides)) if (!(name in groups)) groups[name] = group(value)
  // The chat's composer sizes its box with a ResizeObserver, which jsdom does not have.
  ;(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  Element.prototype.scrollIntoView ??= () => {}
  ;(window as unknown as { mousse: unknown }).mousse = new Proxy(groups, { get: (target, key: string) => target[key] ?? group() })
}
