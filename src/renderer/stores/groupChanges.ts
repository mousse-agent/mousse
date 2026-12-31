import { createStore } from 'zustand/vanilla'
import type { GroupCopy } from '../../shared/groupCopy'
import type { GroupChange, GroupChangeCalls, GroupChangeRequest } from '../../shared/groupChanges'
import type { GroupMessageFile } from '../../shared/groupFiles'
import type { GroupAnswer, GroupAnswerInput, GroupMessage, GroupMessageCalls } from '../../shared/groupMessages'
import {
  canSendText, channelBots, joinDrafts, selectedIds, sentText, draftText, wordsDraft, type GroupDraft
} from '../components/groups/groupMentions'
import { showToast } from '../components/ui/Toast'
import type { GroupFiles } from './groupFiles'
import type { GroupHistory } from './groupHistory'
import { repliesBox } from './groupReplies'
import type { GroupView } from './groupsStore'

const EDIT = 'edit:'
/** The place of the box a message is changed in, which has a draft of its own (`ProfileChat.privateKey`). */
const editBox = (messageId: string) => EDIT + messageId
export const isEditBox = (place: string | undefined) => !!place?.startsWith(EDIT)

/** A message as this person sees it. `waits`: what they did with it, or the answer they chose, is not at the server yet. */
export type SeenMessage = GroupMessage & { waits?: true; answer?: SeenAnswer }
export type SeenAnswer = GroupAnswer & { waits?: true }
type Words = Pick<GroupMessage, 'text' | 'mentions' | 'parentId'>
/** A message whose words are being changed. */
export type Editing = {
  groupId: string
  channelId: string
  /** Which words of it the person has in front of them, and since when another device's are among them. */
  seen: string
  newer?: number
  /** What the box begins with, until it has a draft. */
  words: Words
  drafted?: true
  /** Why the change was not taken, and the kept one that says so. */
  why?: string
  refused?: string
  /** How often the person asked for the box: it gets the keyboard each time, and never by itself. */
  asked: number
}
/** What a message removed here said. Nobody else has it any more. */
type Removed = { words: Words; files: Promise<File[]>; named: number }
/** Why a reply this person chose is not the answer: it was edited first, or they chose another one on another device. */
export type Missed = { questionId: string; why: 'edited' | 'other' }
type State = {
  /** What this person did and the server does not have yet, by channel (`placeOf`) and in its order. */
  waiting: ReadonlyMap<string, readonly GroupChange[]>
  editing: ReadonlyMap<string, Editing>
  removed: ReadonlyMap<string, Removed>
  /** By the reply. */
  missed: ReadonlyMap<string, Missed>
}

const placeOf = ({ groupId, channelId }: { groupId: string; channelId: string }) => groupId + '/' + channelId
export const changesOf = ({ waiting }: State, view: GroupView) => waiting.get(placeOf({ groupId: view.group.groupId, channelId: view.channel.channelId }))
/** A press this soon after other words came was not meant for them. */
const TOO_SOON_MS = 700
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code ?? 'unavailable'

/** What a message answers: the one it replies to, or for a bot's among the channel's messages the one it was asked with. */
export const questionOf = ({ parentId, question }: Pick<GroupMessage, 'parentId' | 'question'>) => parentId ?? question?.messageId

/** The messages of a channel with what this person did to them, which stands there before the server has it. */
export function withChanges(copy: GroupCopy, changes: readonly GroupChange[] | undefined, me: string): GroupCopy {
  if (!changes?.length) return copy
  const messages = new Map<string, SeenMessage>(copy.messages)
  /** Where this message is the answer, that says so too. */
  const answers = (reply: GroupMessage, state: 'changed' | 'removed') => {
    const question = messages.get(questionOf(reply) ?? '')
    if (question?.answer?.message?.messageId !== reply.messageId) return
    const { message: _, ...answer } = question.answer
    messages.set(question.messageId, { ...question, answer: { ...answer, state, ...(state === 'changed' ? { message: reply } : {}) } })
  }
  for (const { kind, input } of changes) {
    const message = messages.get(input.messageId)
    if (!message || message.removed) continue
    if (kind === 'edit') {
      const { fallback: _, ...rest } = message
      const now = { ...rest, text: input.text, mentions: input.mentions, people: input.people, everyone: input.everyone, edited: input.createdAt, waits: true } as const
      messages.set(input.messageId, now)
      answers(now, 'changed')
    } else if (kind === 'answer') {
      const version = message.answer?.version ?? '0'
      const answer = input.answer ? { version, state: 'chosen', by: me, at: input.createdAt, message: messages.get(input.answer.messageId) } as const : { version, state: 'none' } as const
      messages.set(input.messageId, { ...message, answer: { ...answer, waits: true } })
    } else {
      const { edited: _edited, mentions: _mentions, people: _people, everyone: _everyone, files: _files, fallback: _fallback, reactions: _reactions, answer: _answer, ...rest } = message
      messages.set(input.messageId, { ...rest, text: '', removed: { by: me, at: input.createdAt }, waits: true })
      answers(message, 'removed')
    }
  }
  return { ...copy, messages }
}

type Calls = GroupChangeCalls & Pick<GroupMessageCalls, 'groups.messages.get'>

/**
 * Edits and removals of messages that stand in a channel, and the answers this person chooses: at once on screen, then
 * with MMS, which keeps and delivers them (`MessageChanges`). What the server does not take comes back to the person.
 */
export function createGroupChanges(port: {
  call<M extends keyof Calls>(method: M, input: Calls[M][0]): Promise<Calls[M][1]>
  /** Whose Groups these are, while that is known. */
  owner(): string | undefined
  history(): Pick<GroupHistory, 'put' | 'store' | 'take'>
  files: Pick<GroupFiles, 'keep' | 'add'>
  key(view: GroupView, place?: string): string
  draft(id: string): GroupDraft | undefined
  setDraft(id: string, draft: GroupDraft): void
  /** Whether the channel is on screen, where a message says itself what became of its change. */
  onScreen(at: { groupId: string; channelId: string }): boolean
}) {
  const store = createStore<State>(() => ({ waiting: new Map(), editing: new Map(), removed: new Map(), missed: new Map() }))
  /** Handed over from here and not in MMS's list yet. `made`: it has it. */
  const making = new Map<string, { change: GroupChange; made?: true }>()
  let listed: readonly GroupChange[] = []
  /** The settled ones whose word was taken already. MMS repeats them for a moment. */
  const taken = new Set<string>()

  function publish() {
    const waiting = new Map<string, GroupChange[]>()
    for (const change of [...listed, ...[...making.values()].map((one) => one.change)]) {
      if (change.state !== 'waiting') continue
      const at = placeOf(change.input)
      waiting.set(at, [...(waiting.get(at) ?? []), change])
    }
    store.setState({ waiting })
  }
  function setEditing(messageId: string, next: Editing | undefined) {
    const editing = new Map(store.getState().editing)
    if (next) editing.set(messageId, next)
    else editing.delete(messageId)
    store.setState({ editing })
  }
  function setRemoved(messageId: string, next: Removed | undefined) {
    const removed = new Map(store.getState().removed)
    if (next) removed.set(messageId, next)
    else removed.delete(messageId)
    store.setState({ removed })
  }
  const shownOf = (view: GroupView, messageId: string) => port.history().store.getState().channels.get(port.key(view))?.copy.messages.get(messageId)

  /** The reply says why it is not the answer, where it can. Nothing of the person's is lost with a choice. */
  function notChosen(input: GroupAnswerInput, message: GroupMessage | undefined, why: string) {
    const { groupId, channelId, answer, seen } = input
    const other = why === 'changed' && (message?.answer?.version ?? '0') !== seen
    if (answer && why === 'changed' && port.onScreen(input)) {
      store.setState(({ missed }) => ({ missed: new Map(missed).set(answer.messageId, { questionId: input.messageId, why: other ? 'other' : 'edited' }) }))
      // Its new words can still be on their way here.
      if (!other) void port.history().take(groupId, channelId, () => port.call('groups.messages.get', { groupId, channelId, messageIds: [answer.messageId] }).then(({ messages }) => messages)).catch(() => undefined)
      return
    }
    showToast({
      key: 'groups.answer',
      tone: 'attention',
      message: other ? 'You chose another answer on another device meanwhile.'
        : why === 'changed' ? 'A reply you chose in a Group was edited first, so it is not the answer yet.'
        : why === 'removed' || why === 'expired' ? 'That message is gone, so there is no answer to choose.'
        : why === 'update_required' ? 'Update Mousse to choose answers in this Group.'
        : answer ? 'The answer was not chosen. Try again in a moment.'
        : 'The answer was not taken back. Try again in a moment.'
    })
  }

  /** The server did not take it. */
  function refused({ kind, input, message }: GroupChange, why: string, kept?: string) {
    if (kind === 'answer') {
      if (kept) void drop(kept)
      return notChosen(input, message, why)
    }
    if (kind === 'remove') {
      setRemoved(input.messageId, undefined)
      if (kept) void drop(kept)
      showToast({ key: 'groups.remove', tone: 'attention', message: why === 'update_required' ? 'Update Mousse to delete messages in this Group.' : 'The message could not be deleted. It is still there for everyone.' })
      return
    }
    const { groupId, channelId, messageId, text, mentions, seen } = input
    const open = store.getState().editing.get(messageId)
    if (open?.refused && open.refused !== kept) void drop(open.refused)
    setEditing(messageId, {
      // Words written in that box since began with these.
      ...(open ?? { groupId, channelId, words: { text, mentions, parentId: message?.parentId }, asked: 0 }),
      seen: message?.version ?? seen,
      ...(message ? { newer: Date.now() } : {}),
      why,
      refused: kept
    })
    if (!port.onScreen(input)) showToast({ key: 'groups.edit', tone: 'attention', message: 'A change to a Group message was not saved. Open its channel to see it.' })
  }
  async function drop(opId: string) {
    const owner = port.owner()
    if (owner !== undefined) await port.call('groups.changes.drop', { owner, opId }).catch(() => undefined)
  }

  let reading = false
  let again = false
  /** Reads what MMS keeps of this account: what waits, and what became of the rest. */
  async function read() {
    if (reading) return void (again = true)
    reading = true
    try {
      do {
        again = false
        const owner = port.owner()
        if (owner === undefined) return
        const there = [...making].filter(([, one]) => one.made).map(([opId]) => opId)
        const { changes } = await port.call('groups.changes.list', { owner })
        if (port.owner() !== owner) return
        for (const opId of [...there, ...changes.map((one) => one.input.opId)]) making.delete(opId)
        listed = changes
        const news = changes.filter((one) => one.state !== 'waiting' && !taken.has(one.input.opId))
        // The message comes in its place first, so what stood over it goes without a trace.
        for (const { kind, input, message } of news) {
          taken.add(input.opId)
          if (!message) continue
          const open = store.getState().editing.get(input.messageId)
          // A box opened since began with these very words.
          if (open && kind === 'edit' && message.text === input.text) setEditing(input.messageId, { ...open, seen: message.version })
          port.history().put(input.groupId, input.channelId, [message])
        }
        publish()
        for (const one of news) if (one.state === 'refused') refused(one, one.why ?? 'unavailable', one.input.opId)
      } while (again)
    } catch {
      // The next word of MMS asks for them again.
    } finally {
      reading = false
    }
  }

  /** Shows the change and hands it to MMS. Whether that has it now. */
  async function make(request: GroupChangeRequest, hold: boolean): Promise<boolean> {
    const { opId } = request.input
    const change: GroupChange = { ...request, order: Date.now(), state: 'waiting' }
    making.set(opId, { change })
    publish()
    try {
      const owner = port.owner()
      if (owner === undefined) throw Object.assign(new Error(), { code: 'unavailable' })
      await port.call('groups.changes.make', { ...request, owner, ...(hold ? { hold } : {}) })
      if (making.has(opId)) making.set(opId, { change, made: true })
      void read()
      return true
    } catch (error) {
      making.delete(opId)
      publish()
      refused(change, codeOf(error))
      return false
    }
  }

  function close(view: GroupView, messageId: string) {
    setEditing(messageId, undefined)
    port.setDraft(port.key(view, editBox(messageId)), '')
  }

  return {
    store,
    read,
    /** The box of this message, for its words. */
    boxOf: (view: GroupView, messageId: string) => port.key(view, editBox(messageId)),
    editBox,
    /** Opens the box with the words of a message, or gives it the keyboard when it is open. */
    edit(view: GroupView, { messageId, version, text, fallback, mentions, parentId }: GroupMessage) {
      const open = store.getState().editing.get(messageId)
      setEditing(messageId, open ? { ...open, asked: open.asked + 1 } : {
        groupId: view.group.groupId, channelId: view.channel.channelId, seen: version, words: { text: fallback ? '' : text, mentions, parentId }, asked: 1
      })
      this.fill(view)
    },
    /** Gives every open box of this channel the words it begins with. */
    fill(view: GroupView) {
      for (const [messageId, one] of store.getState().editing) {
        if (one.drafted || one.groupId !== view.group.groupId || one.channelId !== view.channel.channelId) continue
        port.setDraft(port.key(view, editBox(messageId)), wordsDraft(one.words, view.group.bots))
        setEditing(messageId, { ...one, drafted: true })
      }
    },
    /** Other words came while the box was open: the person has them in front of them now. */
    saw(messageId: string, version: string) {
      const one = store.getState().editing.get(messageId)
      if (one && one.seen !== version) setEditing(messageId, { ...one, seen: version, why: 'changed', newer: Date.now() })
    },
    /** Escape, or nothing was changed. */
    cancel(view: GroupView, messageId: string) {
      const kept = store.getState().editing.get(messageId)?.refused
      close(view, messageId)
      if (kept) void drop(kept)
    },
    /** Whether the box closed. */
    save(view: GroupView, messageId: string): boolean {
      const one = store.getState().editing.get(messageId)
      const message = shownOf(view, messageId)
      if (!one || !message || (one.newer !== undefined && Date.now() - one.newer < TOO_SOON_MS)) return false
      const draft = port.draft(port.key(view, editBox(messageId))) ?? ''
      const text = sentText(draftText(draft))
      if (!canSendText(text, undefined, message.files)) return false
      const mentions = [...selectedIds(draft, channelBots(view))].sort()
      const before = changesOf(store.getState(), view)?.filter((change) => change.kind === 'edit' && change.input.messageId === messageId).at(-1)
      const now = before?.kind === 'edit' ? before.input : message
      if (text === now.text && mentions.join() === [...(now.mentions ?? [])].sort().join()) return this.cancel(view, messageId), true
      close(view, messageId)
      const people = message.people?.filter((id) => text.includes('@' + view.group.members.find((m) => m.memberId === id)?.name))
      void make({
        kind: 'edit',
        input: {
          groupId: one.groupId, channelId: one.channelId, messageId, opId: newId(), createdAt: Date.now(), seen: one.seen, text, mentions,
          ...(people?.length ? { people } : {}),
          ...(message.everyone && text.includes('@' + message.everyone) ? { everyone: message.everyone } : {})
        }
      }, false)
      return true
    },
    /** Removes a message for everyone, now. `mine`: its writer can write it again. */
    async remove(view: GroupView, messageId: string, mine: boolean) {
      const { groupId } = view.group
      const { channelId } = view.channel
      const copy = port.history().store.getState().channels.get(port.key(view))?.copy
      const message = copy && withChanges(copy, changesOf(store.getState(), view), view.group.myMemberId).messages.get(messageId)
      if (!message || message.removed) return
      if (store.getState().editing.has(messageId)) this.cancel(view, messageId)
      const { text, fallback, mentions, parentId } = message
      const files: readonly GroupMessageFile[] = (mine && message.files) || []
      const kept = files.length ? port.files.keep({ groupId, channelId, messageId }, files) : Promise.resolve([])
      if (mine) setRemoved(messageId, { words: { text: fallback ? '' : text, mentions, parentId }, files: kept, named: files.length })
      const request: GroupChangeRequest = { kind: 'remove', input: { groupId, channelId, messageId, opId: newId(), createdAt: Date.now() } }
      // Once it is gone nobody can read its files any more.
      if (!(await make(request, files.length > 0)) || !files.length) return
      await kept
      const owner = port.owner()
      if (owner !== undefined) await port.call('groups.changes.make', { ...request, owner }).catch(() => undefined)
    },
    /** The person who asked chooses the answer, or takes it back (`null`). */
    choose(view: GroupView, questionId: string, reply: Pick<GroupMessage, 'messageId' | 'version'> | null) {
      const question = shownOf(view, questionId)
      if (!question) return
      store.setState(({ missed }) => ({ missed: new Map([...missed].filter(([, one]) => one.questionId !== questionId)) }))
      void make({
        kind: 'answer',
        input: {
          groupId: view.group.groupId, channelId: view.channel.channelId, messageId: questionId, opId: newId(), createdAt: Date.now(),
          seen: question.answer?.version ?? '0', answer: reply && { messageId: reply.messageId, version: reply.version }
        }
      }, false)
    },
    /** The person left the channel, whose replies said why they are not the answer. */
    left() {
      if (store.getState().missed.size) store.setState({ missed: new Map() })
    },
    /** Puts what a removed message said back into its box: of the channel, or of the replies it was among. */
    writeAgain(view: GroupView, messageId: string) {
      const one = store.getState().removed.get(messageId)
      if (!one) return
      setRemoved(messageId, undefined)
      const box = toBox(view, one.words.parentId, wordsDraft(one.words, view.group.bots))
      void one.files.then((files) => {
        if (files.length) port.files.add(box, { groupId: view.group.groupId, channelId: view.channel.channelId }, port.owner(), files)
        if (files.length < one.named) showToast({ key: 'groups.remove', tone: 'attention', message: 'Not all files of the message could be brought back.' })
      })
    },
    /** Puts the words of a box whose message is gone into the box of its list. */
    moveOn(view: GroupView, messageId: string) {
      const one = store.getState().editing.get(messageId)
      if (!one) return
      toBox(view, one.words.parentId, port.draft(port.key(view, editBox(messageId))) ?? '')
      this.cancel(view, messageId)
    },
    /** Access to all Groups, to one or to a channel was lost, or another account is here. */
    forget(groupId?: string, channelId?: string) {
      const gone = (at: { groupId: string; channelId: string }) => (groupId ?? at.groupId) === at.groupId && (channelId ?? at.channelId) === at.channelId
      if (groupId === undefined) {
        listed = []
        making.clear()
        taken.clear()
        publish()
      }
      store.setState((s) => ({ editing: new Map([...s.editing].filter(([, one]) => !gone(one))), ...(groupId === undefined ? { removed: new Map(), missed: new Map() } : {}) }))
    },
    /** Whether closing the window or Mousse now loses a change. */
    losing: () => [...making.values()].some((one) => !one.made) || listed.some((one) => one.state === 'waiting' && one.unkept)
  }

  function toBox(view: GroupView, parentId: string | undefined, draft: GroupDraft): string {
    const id = port.key(view, parentId && repliesBox(parentId))
    if (draftText(draft)) port.setDraft(id, joinDrafts(port.draft(id), draft))
    return id
  }
}
export type GroupChanges = ReturnType<typeof createGroupChanges>
