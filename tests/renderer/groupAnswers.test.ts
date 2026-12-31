// @vitest-environment jsdom
/**
 * The answer to a question in a Group channel. What goes wrong silently: words under a question that nobody chose, or that
 * their writer changed or removed; a choice that looks made and is not; a button for what the Group would refuse.
 * Inputs: my question and somebody else's; a reply, a bot's answer among the channel's messages; chosen, taken back,
 * replaced; the reply edited or removed before, while and after that; chosen on another device; refused; not loaded.
 */
import { expect, it } from 'vitest'
import type { SampleMessage } from '../fixtures/groups/chat'
import { channel, choose, click, control, editElsewhere, elsewhere, offers, open, panel, row, sample, save, settle, there, until, words } from './groupWindow'
import { act } from './testAct'

const OWL = { botId: 'owl', name: 'Owl', ownerMemberId: 'sam' }
/** Jo asked `asked` and the bot `sheets`, and Sam asked `theirs`. */
const TALK: SampleMessage[] = [
  { messageId: 'asked', memberId: 'jo', text: 'Which poster?' },
  { messageId: 'title', memberId: 'sam', text: 'The one with the title', parentId: 'asked' },
  { messageId: 'crane', memberId: 'lee', text: 'The **crane**', parentId: 'asked' },
  { messageId: 'theirs', memberId: 'sam', text: 'Which room?' },
  { messageId: 'room', memberId: 'jo', text: 'Room 214', parentId: 'theirs' },
  { messageId: 'sheets', memberId: 'jo', text: '@Owl how many sheets?', mentions: ['owl'] },
  { messageId: 'forty', memberId: 'sam', botId: 'owl', text: 'Forty', question: { messageId: 'sheets', version: '0' } } as SampleMessage
]
const start = () => open({ messages: TALK, bots: [OWL] })
/** What stands under a question, and what a reply says of itself. */
const answer = (id: string, place: Element | null = channel()) => words(row(id, place)?.querySelector('.group-answer'))
const mark = (id: string, place: Element | null = panel()) => words(row(id, place)?.querySelector('.group-is-answer'))
const use = (id: string, place: Element | null = panel()) => control('Use this answer', row(id, place))
const openReplies = async (id: string) => {
  await click(row(id).querySelector('.group-replies-line'))
  await until(() => expect(panel()?.querySelectorAll('.group-row').length).toBeGreaterThan(1))
  await settle()
}
const chooseElsewhere = (question: string, reply: string | null, who = 'jo') =>
  elsewhere('groups.messages.answer', question, { seen: there(question).answer?.version ?? '0', answer: reply && { messageId: reply, version: there(reply).version } }, who)

it('puts the reply I choose under my question at once, and takes it away again', async () => {
  await start()
  await openReplies('asked')
  sample.changing = 'waits'
  await click(use('crane'))
  for (const place of [channel(), panel()]) expect(answer('asked', place)).toBe('The craneLee, chosen by you')
  expect([mark('crane'), use('crane')]).toEqual(['Chosen by you', undefined])
  expect(document.activeElement).toBe(row('crane', panel()))
  expect(there('asked').answer).toBeUndefined()
  await act(async () => sample.release())
  sample.changing = 'ok'
  await until(() => expect(there('asked').answer).toMatchObject({ state: 'chosen', by: 'jo', message: { messageId: 'crane' } }))
  // Another one takes its place, and lets go from the reply or from the question.
  await click(use('title'))
  await until(() => expect(there('asked').answer?.message?.messageId).toBe('title'))
  expect([answer('asked'), mark('crane')]).toEqual(['The one with the titleSam, chosen by you', undefined])
  await choose('title', 'Take the answer back', panel())
  expect([answer('asked'), mark('title')]).toEqual([undefined, undefined])
  await until(() => expect(there('asked').answer?.state).toBe('none'))
  await chooseElsewhere('asked', 'crane')
  await choose('asked', 'Take the answer back')
  await until(() => expect(there('asked').answer?.state).toBe('none'))
})

it('lets only the one who asked choose, and shows everyone who did', async () => {
  await start()
  await openReplies('theirs')
  expect([use('room'), use('theirs', channel()), use('asked', channel())]).toEqual([undefined, undefined, undefined])
  await chooseElsewhere('theirs', 'room', 'sam')
  expect([answer('theirs'), mark('room')]).toEqual(['Room 214You, chosen by Sam', 'Chosen by Sam'])
  expect(await offers('theirs')).toEqual(['Delete for everyone'])
})

it('says that the answer changed until I choose again, and shows none of its old words', async () => {
  await start()
  await openReplies('asked')
  await chooseElsewhere('asked', 'crane')
  await editElsewhere('crane', 'The other crane')
  expect(answer('asked')).toBe('Answer changedYou chose Lee’s earlier version')
  expect(mark('crane')).toBe('Changed since you chose itUse this answer')
  await click(use('crane'))
  expect([answer('asked'), mark('crane')]).toEqual(['The other craneLee, chosen by you', 'Chosen by you'])
  // My own answer to somebody else, before the server has my change.
  await openReplies('theirs')
  await chooseElsewhere('theirs', 'room', 'sam')
  sample.changing = 'waits'
  await save('Room 215', 'room', panel())
  expect([answer('theirs'), mark('room')]).toEqual(['Answer changedSam chose your earlier version', 'Changed since Sam chose it'])
})

it('keeps nothing of an answer that was removed', async () => {
  await start()
  await chooseElsewhere('asked', 'crane')
  await elsewhere('groups.messages.remove', 'crane', {}, 'lee')
  expect(answer('asked')).toBe('The answer was removed')
  await openReplies('theirs')
  await chooseElsewhere('theirs', 'room', 'sam')
  sample.changing = 'waits'
  await choose('room', 'Delete for everyone', panel())
  expect(answer('theirs')).toBe('The answer was removed')
  // It can still be let go of.
  sample.changing = 'ok'
  await choose('asked', 'Take the answer back')
  expect(answer('asked')).toBeUndefined()
})

it('refuses a reply that is edited while I choose it, and shows its new words', async () => {
  await start()
  await openReplies('asked')
  sample.changing = 'waits'
  await click(use('crane'))
  await editElsewhere('crane', 'Neither of them')
  await act(async () => sample.release())
  await until(() => expect(mark('crane')).toBe('Changed before you chose itUse this answer'))
  expect([answer('asked'), words(row('crane', panel()).querySelector('.group-message-text'))]).toEqual([undefined, 'Neither of them(edited)'])
  sample.changing = 'ok'
  await click(use('crane'))
  await until(() => expect(there('asked').answer?.message?.text).toBe('Neither of them'))
  expect(mark('crane')).toBe('Chosen by you')
})

it('keeps what I chose on another device meanwhile, and says so', async () => {
  await start()
  await openReplies('asked')
  sample.changing = 'waits'
  await click(use('crane'))
  await chooseElsewhere('asked', 'title')
  await act(async () => sample.release())
  await until(() => expect(mark('crane')).toBe('You chose another answer on another deviceUse this answer'))
  expect([answer('asked'), mark('title')]).toEqual(['The one with the titleSam, chosen by you', 'Chosen by you'])
})

it('takes a choice back that the Group refused, and says that it was not made', async () => {
  await start()
  await openReplies('asked')
  sample.changing = 'access_denied'
  await click(use('crane'))
  await until(() => expect(document.body.textContent).toContain('The answer was not chosen. Try again in a moment.'))
  expect([answer('asked'), mark('crane')]).toEqual([undefined, undefined])
  expect(use('crane')).toBeDefined()
})

it('takes a bot’s answer among the channel’s messages, and leads to it', async () => {
  await start()
  await click(use('forty', channel()))
  await until(() => expect(there('sheets').answer?.message?.messageId).toBe('forty'))
  expect([answer('sheets'), mark('forty', channel())]).toEqual(['FortyOwl, chosen by you', 'Chosen by you'])
  await click(row('sheets').querySelector('.group-answer-by'))
  await until(() => expect(row('forty').classList.contains('is-shown')).toBe(true))
  expect(panel()).toBeNull()
})

it('leads to an answer that is older than the replies it reads first', async () => {
  const many = Array.from({ length: 12 }, (_, i): SampleMessage => ({ messageId: `idea-${i}`, memberId: 'lee', text: `Idea ${i}`, parentId: 'asked' }))
  await open({ messages: [TALK[0]!, ...many], page: 5 })
  await chooseElsewhere('asked', 'idea-1')
  await click(row('asked').querySelector('.group-answer-by'))
  await until(() => expect(row('idea-1', panel())?.classList.contains('is-shown')).toBe(true))
  expect(mark('idea-1')).toBe('Chosen by you')
})
