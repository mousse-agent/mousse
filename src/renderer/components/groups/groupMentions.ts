import type { GroupEveryone, GroupMessage } from '../../../shared/groupMessages'
import type { PrivateWith } from '../../../shared/groupPermissions'
import { expandComposerAttachmentChips } from '../../lib/composerAttachmentChips'
import { expandComposerQuotes } from '../../lib/composerQuotes'
import { withReplyQuote } from '../../lib/composerReply'
import { expandComposerThreadChips } from '../../lib/composerThreadChips'
import { isGroupMessageBody } from '../../../shared/groups'
import type { GroupView } from '../../stores/groupsStore'

export const MAX_MENTIONS = 32

/** Somebody a message can name: a bot is asked, a person or everyone is told. */
export type GroupNamed = { botId: string } | { memberId: string } | { everyone: GroupEveryone }
export const namedId = (one: GroupNamed): string => ('botId' in one ? one.botId : 'memberId' in one ? one.memberId : one.everyone)
const only = (one: GroupNamed): GroupNamed => ('botId' in one ? { botId: one.botId } : 'memberId' in one ? { memberId: one.memberId } : { everyone: one.everyone })
export type GroupName = GroupNamed & { name: string }

/** Offsets in the draft's plain text. Only a pick creates one, never a name or a pasted link. */
export type GroupMention = { start: number; end: number } & GroupNamed
/** The message a draft replies to: who wrote it and its opening (`replyOpening`). */
export type GroupReply = { messageId: string; sender: string; text: string }
/**
 * `to`: written with the lock closed, for these people and bots. It is part of the draft, so the words never lose it.
 * `reply` is part of it for the same reason: it is held, given back and forgotten with the words.
 */
export type GroupDraft = string | { text: string; mentions: GroupMention[]; to?: PrivateWith; reply?: GroupReply }
/** What an edit replaces, and whom it picks in that place. */
export type GroupEdit = { start: number; end: number } | GroupMention
const isPick = (edit: GroupEdit | undefined): edit is GroupMention => !!edit && ('botId' in edit || 'memberId' in edit || 'everyone' in edit)

export function channelBots({ group, channel }: GroupView) {
  const ids = new Set(channel.botIds)
  return new Map(group.bots.filter((bot) => !bot.inactive && ids.has(bot.botId)).map((bot) => [bot.botId, bot]))
}

/** Whom a message in this channel can name, by ID: its bots, the people who read it, and all of them at once. */
export function channelNames(view: GroupView): Map<string, GroupName> {
  const readers = new Set(view.channel.memberIds)
  const names: GroupName[] = [
    ...[...channelBots(view).values()].map(({ botId, name }) => ({ botId, name })),
    ...view.group.members.filter((m) => readers.has(m.memberId)).map(({ memberId, name }) => ({ memberId, name })),
    { everyone: 'channel', name: 'channel' },
    { everyone: 'here', name: 'here' }
  ]
  return new Map(names.map((one) => [namedId(one), one]))
}

/** Whom a message names, by kind, as it is sent. */
export type MessageNames = Pick<GroupMessage, 'mentions' | 'people' | 'everyone'>
export const namesIn = ({ mentions = [], people = [], everyone }: MessageNames): string[] => [...mentions, ...people, ...(everyone ? [everyone] : [])]
export const sameNamesIn = (a: MessageNames, b: MessageNames) => namesIn(a).sort().join() === namesIn(b).sort().join()

export const draftText = (draft: GroupDraft) => typeof draft === 'string' ? draft : draft.text
export const draftMentions = (draft: GroupDraft) => typeof draft === 'string' ? [] : draft.mentions
/** Whom it is for, when it is private. */
export const draftTo = (draft: GroupDraft | undefined) => (draft === undefined || typeof draft === 'string' ? undefined : draft.to)
export const draftReply = (draft: GroupDraft | undefined) => (draft === undefined || typeof draft === 'string' ? undefined : draft.reply)
const withMentions = (text: string, mentions: GroupMention[], to?: PrivateWith, reply?: GroupReply): GroupDraft =>
  mentions.length || to || reply ? { text, mentions, ...(to ? { to } : {}), ...(reply ? { reply } : {}) } : text
/** Closes the lock on a draft, or opens it. */
export const lockDraft = (draft: GroupDraft, to: PrivateWith | undefined): GroupDraft => withMentions(draftText(draft), draftMentions(draft), to, draftReply(draft))
/** Makes the draft a reply to a message, in place of any other, or no reply. */
export const replyDraft = (draft: GroupDraft, reply: GroupReply | undefined): GroupDraft => withMentions(draftText(draft), draftMentions(draft), draftTo(draft), reply)

/** `text`, typed in the box of a draft that replies to `reply`, as its readers get it: the reply and each pill written out. */
export const sentText = (text: string, reply?: GroupReply) =>
  withReplyQuote(expandComposerAttachmentChips(expandComposerThreadChips(expandComposerQuotes(text)), (file) => file.name), reply && { messageId: reply.messageId, text: `${reply.sender}: ${reply.text}` })
/** Whether it can be sent: a reply needs words or files of its own, and the limit counts what is written out. */
export const canSendText = (text: string, reply?: GroupReply, files?: readonly unknown[]) =>
  isGroupMessageBody(text, files) && isGroupMessageBody(sentText(text, reply), files)

/** Private if either was: joining never opens the lock. For two, only those who were to read both. */
const bothFor = (a: PrivateWith | undefined, b: PrivateWith | undefined): PrivateWith | undefined =>
  a && b ? { memberIds: a.memberIds.filter((id) => b.memberIds.includes(id)), botIds: a.botIds.filter((id) => b.botIds.includes(id)) } : (a ?? b)

export function joinDrafts(first: GroupDraft | undefined, then: GroupDraft): GroupDraft {
  if (!first) return then
  const prefix = draftText(first) + '\n'
  return withMentions(prefix + draftText(then), [
    ...draftMentions(first),
    ...draftMentions(then).map((m) => shiftMention(m, prefix.length))
  ], bothFor(draftTo(first), draftTo(then)), draftReply(then) ?? draftReply(first))
}

/** The words of a message as a draft again: each bot and person it names is picked where that name stands. */
export function wordsDraft(message: MessageNames & { text: string }, names: Iterable<GroupName>): GroupDraft {
  const { text } = message
  const ids = new Set(namesIn(message))
  const picked: GroupMention[] = []
  // The longest first: "@Ann" begins "@Ann Lee" too.
  for (const one of [...names].filter((name) => ids.has(namedId(name))).sort((a, b) => b.name.length - a.name.length)) {
    const words = '@' + one.name
    let start = text.indexOf(words)
    while (start >= 0 && !standsAlone(text, start, start + words.length, picked)) start = text.indexOf(words, start + 1)
    if (start >= 0) picked.push({ start, end: start + words.length, ...only(one) })
  }
  return withMentions(text, picked.sort((a, b) => a.start - b.start))
}
const standsAlone = (text: string, start: number, end: number, taken: readonly GroupMention[] = []) =>
  (!start || /[\s([{"']/u.test(text[start - 1]!)) && !/^[\p{L}\p{N}\p{M}_-]/u.test(text.slice(end)) && !taken.some((one) => one.start < end && one.end > start)

function shiftMention(mention: GroupMention, by: number): GroupMention {
  return { ...mention, start: mention.start + by, end: mention.end + by }
}

/**
 * Keep only untouched spans either side of the edit. Bound the common prefix and suffix by the selection being
 * replaced: two identical names can be of different bots or people, and even an identical paste is just text.
 */
export function editDraft(view: GroupView, draft: GroupDraft, text: string, edit?: GroupEdit): GroupDraft {
  if (typeof draft === 'string' && !isPick(edit)) return text
  const to = draftTo(draft)
  const before = draftText(draft)
  let start = 0
  const limit = Math.min(edit?.start ?? before.length, before.length, text.length)
  while (start < limit && before[start] === text[start]) start++
  const by = text.length - before.length
  let end = before.length
  while (end > (edit?.end ?? start) && end + by > start && before[end - 1] === text[end + by - 1]) end--

  const kept: GroupMention[] = []
  for (const mention of draftMentions(draft)) {
    const next = mention.end <= start ? mention : mention.start >= end ? shiftMention(mention, by) : null
    if (next && standsAlone(text, next.start, next.end)) kept.push(next)
  }
  if (isPick(edit)) {
    const name = channelNames(view).get(namedId(edit))?.name
    if (name !== undefined && text.startsWith('@' + name, edit.start)) kept.push({ ...only(edit), start: edit.start, end: edit.start + name.length + 1 })
  }
  return withMentions(text, kept.sort((a, b) => a.start - b.start), to, draftReply(draft))
}

/** The picks of a draft that still stand for one of `names`. */
export const standingPicks = (draft: GroupDraft, names: ReadonlyMap<string, { name: string }>): GroupMention[] =>
  draftMentions(draft).filter((m) => draftText(draft).slice(m.start, m.end) === '@' + names.get(namedId(m))?.name)

/** Whom a message from this draft names. */
export function draftNames(draft: GroupDraft, names: ReadonlyMap<string, { name: string }>): MessageNames & { mentions: string[] } {
  const picks = standingPicks(draft, names)
  const mentions = new Set(picks.flatMap((m) => ('botId' in m ? m.botId : [])))
  const people = new Set(picks.flatMap((m) => ('memberId' in m ? m.memberId : [])))
  const everyone = picks.flatMap((m) => ('everyone' in m ? m.everyone : []))
  return {
    mentions: [...mentions].sort(),
    ...(people.size ? { people: [...people].sort() } : {}),
    ...(everyone.length ? { everyone: everyone.includes('channel') ? 'channel' : 'here' } : {})
  }
}

/** A delayed save must leave a new choice intact, even if the two have the same name. */
export function afterSave(now: GroupDraft, sent: GroupDraft): GroupDraft {
  const text = draftText(now)
  const prefix = draftText(sent)
  if (!text.startsWith(prefix) || !!draftTo(now) !== !!draftTo(sent)) return now
  const mentions = draftMentions(now)
  const before = mentions.filter((m) => m.start < prefix.length)
  const original = draftMentions(sent)
  if (before.length !== original.length || before.some((m, i) => namedId(m) !== namedId(original[i]!) || m.start !== original[i]!.start)) return now
  // A reply picked since, even to the same message, is for what is written next.
  const reply = draftReply(now) === draftReply(sent) ? undefined : draftReply(now)
  return withMentions(text.slice(prefix.length), mentions.filter((m) => m.start >= prefix.length).map((m) => shiftMention(m, -prefix.length)), undefined, reply)
}
