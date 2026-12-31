// @vitest-environment jsdom
/**
 * Changing and removing a message of a Group channel. What goes wrong silently: words that are lost, or that replace
 * others nobody saw; a message that looks gone and is not; a button for what the Group would refuse; an edit of the
 * wrong message.
 * Inputs: my message, somebody else's, my bot's; as a member and as the owner; with and without replies, in the channel
 * and among replies; saved, waiting, refused; changed or removed elsewhere before, while and after the box is open.
 */
import { expect, it } from 'vitest'
import { wordsDraft } from '../../src/renderer/components/groups/groupMentions'
import { useGroupsStore } from '../../src/renderer/stores/groupsStore'
import type { SampleMessage } from '../fixtures/groups/chat'
import { box, channel, choose, click, close, control, editElsewhere, editor, elsewhere, host, key, offers, open, panel, row, sample, save, says, settle, start, there, type, until, words } from './groupWindow'
import { act } from './testAct'

/** Jo wrote `mine`, and `asked`, which Lee replied to. */
const TALK: SampleMessage[] = [
  { messageId: 'mine', memberId: 'jo', text: 'Meet at noon' },
  { messageId: 'theirs', memberId: 'sam', text: 'Fine by me' },
  { messageId: 'asked', memberId: 'jo', text: 'Who brings the keys?' },
  { messageId: 'reply', memberId: 'lee', text: 'I do', parentId: 'asked' },
  { messageId: 'last', memberId: 'lee', text: 'See you' }
]

it('changes my message where it stands, at once and by the keyboard', async () => {
  await open({ messages: TALK })
  sample.changing = 'waits'
  row('mine').focus()
  await key(row('mine'), 'e')
  expect(editor()!.value).toBe('Meet at noon')
  expect(document.activeElement).toBe(editor())
  await type(editor(), 'Meet at one')
  await key(editor()!, 'Enter')
  // Before the server has it, with the clock of what is on its way.
  expect(says()[0]).toBe('Meet at one(edited)')
  expect(row('mine').querySelector('.bot-bubble-sending')).not.toBeNull()
  expect(document.activeElement).toBe(row('mine'))
  expect(there('mine').text).toBe('Meet at noon')
  await until(() => expect(sample.release()).toBeUndefined())
  await until(() => expect(row('mine').querySelector('.bot-bubble-sending')).toBeNull())
  expect(there('mine').text).toBe('Meet at one')
  expect(says()).toEqual(['Meet at one(edited)', 'Fine by me', 'Who brings the keys?', 'See you'])
})

it('leaves a message as it was on Escape, and sends nothing when nothing was changed', async () => {
  await open({ messages: TALK })
  await choose('mine', 'Edit')
  await type(editor(), 'Meet at one')
  await key(editor()!, 'Escape')
  expect(editor()).toBeNull()
  await choose('mine', 'Edit')
  expect(editor()!.value).toBe('Meet at noon')
  await key(editor()!, 'Enter')
  await settle()
  expect(says()[0]).toBe('Meet at noon')
  expect(there('mine').version).toBe('0')
})

const OWL = { botId: 'owl', name: 'Owl', ownerMemberId: 'jo' }
it.each<[string, string, 'member' | undefined, string[]]>([
  ['my own message', 'mine', 'member', ['EditE', 'Delete for everyone']],
  ['what my bot said', 'bot', 'member', ['Delete for everyone']],
  ['what somebody else wrote', 'theirs', 'member', []],
  ['what somebody else wrote, as an admin', 'theirs', undefined, ['Delete for everyone']]
])('offers for %s only what the Group would do', async (_what, id, role, expected) => {
  await open({ role, bots: [OWL], messages: [...TALK, { messageId: 'bot', memberId: 'jo', botId: 'owl', text: 'Done' }] })
  expect(await offers(id)).toEqual(expected)
})

it('shows what another device wrote while the box is open, and puts nothing over it before I saw it', async () => {
  await open({ messages: TALK })
  await choose('mine', 'Edit')
  await type(editor(), 'Meet at one')
  await editElsewhere('mine', 'Meet at two')
  await until(() => expect(says()[0]).toBe('Meet at two(edited)'))
  expect(editor()!.value).toBe('Meet at one')
  expect(words(row('mine'))).toContain('The message was changed meanwhile.')
  // This press was on its way when those words came.
  await key(editor()!, 'Enter')
  expect(editor()).not.toBeNull()
  await settle(750)
  await key(editor()!, 'Enter')
  await until(() => expect(there('mine').text).toBe('Meet at one'))
  expect(editor()).toBeNull()
})

it('gives my words back when another device was faster, and leaves the keyboard where it is', async () => {
  await open({ messages: TALK })
  sample.changing = 'waits'
  await save('Meet at one')
  await editElsewhere('mine', 'Meet at two')
  box().focus()
  await act(async () => sample.release())
  await until(() => expect(editor()?.value).toBe('Meet at one'))
  expect(says()[0]).toBe('Meet at two(edited)')
  expect(there('mine').text).toBe('Meet at two')
  expect(document.activeElement).toBe(box())
  // Let go of, nothing of it is kept.
  await key(editor()!, 'Escape')
  await settle()
  expect(sample.changes.list('jo').filter((one) => one.state === 'refused')).toEqual([])
})

it('says at a message that a change was not saved, with my words, and saves it when asked again', async () => {
  await open({ messages: TALK })
  sample.changing = 'invalid_request'
  await save('Meet at one')
  await until(() => expect(words(row('mine'))).toContain('This change was not saved.'))
  expect(editor()!.value).toBe('Meet at one')
  sample.changing = 'ok'
  await key(editor()!, 'Enter')
  await until(() => expect(there('mine').text).toBe('Meet at one'))
})

it('keeps what I was writing when the message goes meanwhile, and puts it into the box', async () => {
  await open({ messages: TALK })
  await choose('mine', 'Edit')
  await type(editor(), 'Meet at one')
  await elsewhere('groups.messages.remove', 'mine')
  await until(() => expect(row('mine')).toBeNull())
  expect(words(channel())).toContain('The message you were changing was removed.')
  await click(control('Write it again'))
  expect(box().value).toBe('Meet at one')
  expect(words(channel())).not.toContain('The message you were changing')
})

it('removes my message for everyone at once, and gives me its words back', async () => {
  await open({ bots: [OWL], messages: [{ messageId: 'mine', memberId: 'jo', text: 'Ask @Owl at noon', mentions: ['owl'] }, ...TALK.slice(1)] })
  sample.changing = 'waits'
  await choose('mine', 'Delete')
  expect(says()[0]).toBe('You removed a messageWrite it again')
  await settle()
  await act(async () => sample.release())
  await until(() => expect(there('mine')).toMatchObject({ text: '', removed: { by: 'jo' } }))
  await click(control('Write it again'))
  expect(box().value).toBe('Ask @Owl at noon')
  // The bot is asked again, not only named.
  expect(words(channel().querySelector('.group-composer-notices'))).toContain('Mentioning @Owl')
  expect(says()[0]).toBe('Fine by me')
})

it('shows nothing of a removed message but its place, where others replied', async () => {
  await open({ messages: TALK })
  await elsewhere('groups.messages.remove', 'theirs', {}, 'sam')
  await elsewhere('groups.messages.remove', 'asked')
  await until(() => expect(says()).toEqual(['Meet at noon', 'You removed a message', 'See you']))
  await click(row('asked').querySelector('.group-replies-line'))
  await until(() => expect(says(panel())).toEqual(['You removed a message', 'I do']))
})

it('goes on showing a message as removed after a restart, while the server still has it', async () => {
  await open({ messages: TALK })
  sample.changing = 'waits'
  await choose('mine', 'Delete')
  await settle()
  await close()
  await start()
  // Its words are not kept anywhere, so there is nothing to write again.
  await until(() => expect(says()[0]).toBe('You removed a message'))
  expect(row('mine').querySelector('[aria-label="Others can still see it"]')).not.toBeNull()
  await act(async () => sample.release())
  await until(() => expect(says()[0]).toBe('Fine by me'))
})

it('says that a bot named in a change is not asked', async () => {
  await open({ bots: [OWL], messages: [{ messageId: 'mine', memberId: 'jo', text: 'At noon @Owl', mentions: ['owl'] }, { messageId: 'plain', memberId: 'jo', text: 'At noon @Owl' }] })
  await choose('mine', 'Edit')
  expect(words(row('mine'))).not.toContain('A bot')
  await key(editor()!, 'Escape')
  await choose('plain', 'Edit')
  await type(editor('plain'), 'At one @ow')
  await key(editor('plain')!, 'Enter')
  expect(editor('plain')!.value).toBe('At one @Owl ')
  expect(words(row('plain'))).toContain('A bot does not answer an edited message.')
})

it('says once that a bot answered before its question was edited, whichever bot and in however many messages', async () => {
  const says = (id: string) => row(id).querySelector('.group-row-note')?.textContent
  const by = (messageId: string, botId: string, to: string) => ({ messageId, memberId: 'sam', botId, text: messageId, question: { messageId: to, version: '0' } }) as SampleMessage
  await open({
    bots: [{ botId: 'owl', name: 'Owl', ownerMemberId: 'sam' }, { botId: 'fox', name: 'Fox', ownerMemberId: 'sam' }],
    messages: [
      { messageId: 'other', memberId: 'jo', text: '@Owl and when?', mentions: ['owl'] },
      { messageId: 'mine', memberId: 'jo', text: '@Owl @Fox how many?', mentions: ['owl', 'fox'] },
      by('fox-1', 'fox', 'mine'), by('owl-0', 'owl', 'other'), by('owl-1', 'owl', 'mine'), by('owl-2', 'owl', 'mine')
    ]
  })
  expect(document.querySelector('.group-row-note')).toBeNull()
  await editElsewhere('mine', '@Owl @Fox how many sheets?')
  const note = 'Answered before the question was edited'
  expect(['fox-1', 'owl-0', 'owl-1', 'owl-2'].map(says)).toEqual([note, undefined, note, undefined])
  expect(row('owl-2').getAttribute('aria-label')).toContain('answered before the question was edited')
})

it('brings a message back that could not be removed, and says so', async () => {
  await open({ messages: TALK })
  sample.changing = 'access_denied'
  await choose('mine', 'Delete')
  await until(() => expect(says()[0]).toBe('Meet at noon'))
  expect(words(document.body)).toContain('The message could not be deleted. It is still there for everyone.')
  expect(sample.changes.list('jo')).toEqual([])
})

it('puts a reply that was removed back into the box of its replies', async () => {
  await open({ messages: [...TALK, { messageId: 'my-reply', memberId: 'jo', text: 'So do I', parentId: 'asked' }] })
  await click(row('asked').querySelector('.group-replies-line'))
  await until(() => expect(says(panel())).toContain('So do I'))
  await choose('my-reply', 'Delete', panel())
  await click(control('Write it again', panel()))
  expect(box(panel()).value).toBe('So do I')
  expect(box().value).toBe('')
})

it('opens my last message with Up in an empty box, and never the one before one on its way', async () => {
  await open({ messages: TALK })
  box().focus()
  await key(box(), 'ArrowUp')
  await until(() => expect(document.activeElement).toBe(editor('asked')))
  await key(editor('asked')!, 'Escape')
  expect(document.activeElement).toBe(box())
  sample.sending = 'waits'
  await type(box(), 'And the lamp?')
  await key(box(), 'Enter')
  await until(() => expect(says().at(-1)).toBe('And the lamp?'))
  await key(box(), 'ArrowUp')
  await settle()
  expect(host.querySelector('.group-row-editor')).toBeNull()
})

it('shows a message that was changed twelve times once, and counts it once', async () => {
  await open({ messages: TALK.slice(0, 2) })
  await act(() => useGroupsStore.getState().open('atlas', 'general'))
  await settle()
  await act(async () => void sample.say('sam', 'Version 0'))
  for (let n = 1; n <= 12; n++) await editElsewhere('said-1', 'Version ' + n)
  await until(() => expect(words(host.querySelector('.bot-row-unread'))).toBe('1'))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  await until(() => expect(says().filter((one) => one!.startsWith('Version'))).toEqual(['Version 12(edited)']))
})

it('picks the bots a message names where their names stand', () => {
  const bots = [{ botId: 'ann', name: 'Ann' }, { botId: 'lee', name: 'Ann Lee' }, { botId: 'bo', name: 'Bo' }]
  expect(wordsDraft({ text: '@Ann Lee and @Ann, not @Bob', mentions: ['ann', 'lee', 'bo'] }, bots)).toEqual({
    text: '@Ann Lee and @Ann, not @Bob',
    mentions: [{ start: 0, end: 8, botId: 'lee' }, { start: 13, end: 17, botId: 'ann' }]
  })
})
