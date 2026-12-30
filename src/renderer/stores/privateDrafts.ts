import { create } from 'zustand'
import type { PrivateDraft, PrivateDraftBody, PrivateDraftEdit } from '../../shared/groupPrivateDrafts'
import { groupMessageTooLong } from '../../shared/groups'
import { pastedSecretShape } from '../../shared/secretShapes'
import { channelBots, draftMentions, draftReply, draftText, draftTo, sentText, type GroupDraft, type GroupMention } from '../components/groups/groupMentions'
import { isRefusal, onPermissionsForgotten, permissionCall, permissionsChanged, showPermission } from './groupPermissions'
import type { GroupView } from './groupsStore'
import type { ProfileChat } from './profileGroups'

/**
 * Locked drafts follow a person to their other devices. Only those: what is written in the open stays in this window.
 *
 * Each device names the version it changed. A draft changed on two devices is kept twice, and never joined: the two may
 * be for different people. A box takes over what another device wrote only when nothing here would be lost by it.
 */

type Kept = { id: string; same: string }
type Step = {
  /** The version this box shows, as it was last saved or taken over. */
  kept?: Kept
  /** Sent, and never answered: it is finished exactly as it was sent before anything else is. */
  op?: PrivateDraftEdit
  /** What the box holds now and nobody was told yet. */
  latest?: GroupDraft
}
const steps = new Map<string, Step>()
const timers = new Map<string, ReturnType<typeof setTimeout>>()
const running = new Set<string>()
/** The Groups whose service keeps drafts. */
const keeping = new Set<string>()
/** Changes with the account and the connection: an answer from before says nothing now. */
let era = 0

/** By box: what this person wrote there on another device, and is not in the box. */
export const useOtherDrafts = create<{ others: ReadonlyMap<string, PrivateDraft[]> }>(() => ({ others: new Map() }))

const SAVE_AFTER_MS = 700
const RETRY_MS = [1000, 4000, 15000]
const opId = () => crypto.randomUUID().replaceAll('-', '')
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const UNDER = 'under:'
type Where = { groupId: string; channelId: string; place?: string }
const whereOf = (key: string): Where => {
  const [groupId, channelId, , place] = JSON.parse(key) as string[]
  return { groupId, channelId, place }
}

onPermissionsForgotten(({ groupId, account }) => {
  if (groupId === undefined) era++
  if (!account) return
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
  steps.clear()
  keeping.clear()
  useOtherDrafts.setState({ others: new Map() })
})

/** What is kept of a box: nothing while it is empty or open. An open draft is never sent anywhere. */
function bodyOf(key: string, draft: GroupDraft | undefined): PrivateDraftBody | null {
  const { place } = whereOf(key)
  if (draft === undefined) return null
  const to = draftTo(draft)
  // Another device knows no pill of this one: it gets the words they stand for.
  const text = draftText(draft).trim() ? sentText(draftText(draft), draftReply(draft)) : ''
  if ((place === undefined && !to) || !text.trim() || groupMessageTooLong(text)) return null
  return {
    locked: true,
    text,
    mentions: [...new Set(draftMentions(draft).map((m) => m.botId))].sort(),
    memberIds: [...(to?.memberIds ?? [])].sort(),
    botIds: [...(to?.botIds ?? [])].sort(),
    // The readers are asked for again wherever it is opened.
    audienceVersion: 0,
    ...(place === undefined ? {} : place.startsWith(UNDER) ? { under: place.slice(UNDER.length) } : { conversationId: place })
  }
}
const sameOf = (body: PrivateDraftBody | null) => JSON.stringify(body)

/** The person changed a box, or sent what was in it. */
export function privateDraftChanged(key: string, draft: GroupDraft) {
  const step = steps.get(key)
  const { groupId, place } = whereOf(key)
  if (!keeping.has(groupId)) return
  // A box that is open, and was not locked before, is nobody's business.
  if (place === undefined && !draftTo(draft) && !step) return
  steps.set(key, { ...step, latest: draft })
  clearTimeout(timers.get(key))
  timers.set(key, setTimeout(() => void save(key), SAVE_AFTER_MS))
}

async function save(key: string): Promise<void> {
  clearTimeout(timers.get(key))
  timers.delete(key)
  if (running.has(key)) return
  running.add(key)
  const since = era
  const { groupId, channelId } = whereOf(key)
  try {
    for (let attempt = 0; ; ) {
      const step = steps.get(key)
      if (!step) return
      let { op } = step
      if (!op) {
        if (step.latest === undefined) return
        const body = bodyOf(key, step.latest)
        // A key leaves this window only when the person sends it. It stays unsaved here, so nothing else takes its box.
        if (body && pastedSecretShape(body.text)) return
        if (body ? sameOf(body) === step.kept?.same : !step.kept) {
          steps.set(key, { kept: step.kept })
          return
        }
        op = { groupId, channelId, opId: opId(), replaces: step.kept?.id ?? null, draft: body }
        steps.set(key, { kept: step.kept, op })
      }
      try {
        const answer = await permissionCall('groups.private.drafts.save', op)
        if (since !== era) return
        const now = steps.get(key)
        steps.set(key, { ...(op.draft ? { kept: { id: op.opId, same: sameOf(op.draft) } } : {}), ...(now?.latest === undefined ? {} : { latest: now.latest }) })
        showPermission('groups.private.drafts.list', { groupId, channelId }, answer)
        attempt = 0
      } catch (error) {
        if (since !== era) return
        if (isRefusal((error as { code?: string } | null)?.code)) {
          // It was not taken. The words stay in the box, and what is kept is read again.
          const now = steps.get(key)
          steps.set(key, { kept: now?.kept, latest: now?.latest })
          return permissionsChanged({ groupId, what: 'private' })
        }
        if (attempt >= RETRY_MS.length) return
        await wait(RETRY_MS[attempt++]!)
        if (since !== era) return
      }
    }
  } finally {
    running.delete(key)
  }
}

/** Where a bot was mentioned: the service keeps whom, not where. One whose name is not in the words is not mentioned. */
function mentionsIn(view: GroupView, { text, mentions }: PrivateDraftBody): GroupMention[] {
  const bots = channelBots(view)
  const found: GroupMention[] = []
  for (const botId of mentions) {
    const name = bots.get(botId)?.name
    if (name === undefined) continue
    for (let start = text.indexOf('@' + name); start >= 0; start = text.indexOf('@' + name, start + 1)) {
      const end = start + name.length + 1
      if (found.some((m) => start < m.end && end > m.start) || (start && !/[\s([{"']/u.test(text[start - 1]!)) || /^[\p{L}\p{N}\p{M}_-]/u.test(text.slice(end))) continue
      found.push({ botId, start, end })
      break
    }
  }
  return found.sort((a, b) => a.start - b.start)
}
function draftOf(view: GroupView, body: PrivateDraftBody): GroupDraft {
  const mentions = mentionsIn(view, body)
  if (body.conversationId !== undefined) return mentions.length ? { text: body.text, mentions } : body.text
  const bots = channelBots(view)
  // Somebody who left is not asked any more. Who then reads it is said above the box before it can be sent.
  const to = {
    memberIds: body.memberIds.filter((id) => view.group.members.some((m) => m.memberId === id)),
    botIds: body.botIds.filter((id) => bots.has(id))
  }
  return { text: body.text, mentions, to }
}

/** The boxes of the channel shown, brought in step with what is kept. `kept`: a whole and current answer. */
export function takeOverDrafts(chat: ProfileChat, view: GroupView, kept: readonly PrivateDraft[]) {
  // Whose boxes these are is not known now, or what was in them is not back yet: an empty one means nothing.
  const { owner, holding } = chat.store.getState()
  if (owner === undefined || holding) return
  const { groupId, myMemberId } = view.group
  const { channelId } = view.channel
  const keyOf = ({ conversationId, under }: PrivateDraftBody) =>
    conversationId !== undefined ? chat.privateKey(view, conversationId) : under !== undefined ? chat.privateKey(view, UNDER + under) : chat.key(view)
  const byBox = new Map<string, PrivateDraft[]>()
  for (const one of kept) byBox.set(keyOf(one.draft), [...(byBox.get(keyOf(one.draft)) ?? []), one])
  const own = (key: string) => {
    const parts = JSON.parse(key) as string[]
    return parts[0] === groupId && parts[1] === channelId && parts[2] === myMemberId
  }
  const others = new Map([...useOtherDrafts.getState().others].filter(([key]) => !own(key)))
  for (const key of new Set([...byBox.keys(), ...[...steps.keys()].filter(own)])) {
    let there = byBox.get(key) ?? []
    const step = steps.get(key)
    if (step?.op || step?.latest !== undefined) {
      // Something here is not saved yet: it is, and then all of this is looked at again.
      if (!running.has(key) && !timers.has(key)) void save(key)
    } else {
      const box = chat.store.getState().drafts.get(key)
      const here = bodyOf(key, box)
      const gone = !!step?.kept && !there.some((d) => d.id === step.kept!.id)
      const unchanged = !here || sameOf(here) === step?.kept?.same
      const free = whereOf(key).place !== undefined || !box || !!draftTo(box) || !draftText(box).trim()
      // Changed, sent or thrown away on another device. Or never here, and there is room for it.
      if (free && unchanged && (gone || (!here && !step?.kept))) {
        const [next] = there
        const draft = next && draftOf(view, next.draft)
        steps.set(key, next ? { kept: { id: next.id, same: sameOf(bodyOf(key, draft)) } } : {})
        if (draft || here) chat.setDraft(key, draft ?? '', true)
      }
    }
    there = there.filter((d) => d.id !== steps.get(key)?.kept?.id && d.id !== steps.get(key)?.op?.opId)
    if (there.length) others.set(key, there)
  }
  useOtherDrafts.setState({ others })
}

/** Shows the draft from another device in the box. What was in the box is kept in its place, so both stay. */
export async function swapDraft(chat: ProfileChat, view: GroupView, key: string, other: PrivateDraft): Promise<void> {
  await save(key)
  const step = steps.get(key)
  if (step?.op || step?.latest !== undefined) return
  const box = chat.store.getState().drafts.get(key)
  if (box !== undefined && draftText(box).trim() && !step?.kept) return
  const draft = draftOf(view, other.draft)
  steps.set(key, { kept: { id: other.id, same: sameOf(bodyOf(key, draft)) } })
  chat.setDraft(key, draft, true)
  permissionsChanged({ groupId: view.group.groupId, what: 'private' })
}

/** This Group's service keeps drafts, or does not. */
export function keepDrafts(chat: ProfileChat, groupId: string, on: boolean) {
  if (!on) return void keeping.delete(groupId)
  if (keeping.has(groupId)) return
  keeping.add(groupId)
  // Written before that was known.
  for (const [key, draft] of chat.store.getState().drafts) if (whereOf(key).groupId === groupId) privateDraftChanged(key, draft)
}
