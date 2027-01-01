// @vitest-environment jsdom
/**
 * Naming people, bots and everyone in a Group's message. What goes wrong silently: somebody who thinks they told a person
 * or asked a bot and did not, the wrong one of two with one name, and a row of the list that moves under the hand.
 * Inputs: names picked, typed and pasted; in the channel, among replies and in an edit; people who can't read the channel;
 * names with more words, other letters and twice the same; messages that come meanwhile; my name and everyone in them.
 */
import { expect, it, vi } from 'vitest'
import { channelNames, draftNames, editDraft, wordsDraft } from '../../src/renderer/components/groups/groupMentions'
import type { GroupView } from '../../src/renderer/stores/groupsStore'
import type { SampleMessage } from '../fixtures/groups/chat'
import { box, channel, choose, click, control, editor, elsewhere, host, key, open, panel, row, sample, settle, there, type, until, words } from './groupWindow'
import { act } from './testAct'

const OWL = { botId: 'owl', name: 'Owl', ownerMemberId: 'jo' }
/** Jo is this person. Sam wrote before Lee, and the bot said nothing yet. */
const TALK: SampleMessage[] = [
  { messageId: 'first', memberId: 'sam', text: 'Who brings the keys?' },
  { messageId: 'mine', memberId: 'jo', text: 'Ask @Lee', people: ['lee'] },
  { messageId: 'last', memberId: 'lee', text: 'I do' }
]
const offered = () => [...document.querySelectorAll('[role="listbox"] [role="option"]')].map((option) => words(option.querySelector('.composer-suggestion-text')))
/** Types at the end of a box, one key after the other, as a person does. */
const write = async (field: HTMLTextAreaElement, letters: string) => {
  for (const data of letters)
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, field.value + data)
      field.setSelectionRange(field.value.length, field.value.length)
      field.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data, bubbles: true }))
    })
}
const named = (place: Element = channel()) => [...place.querySelectorAll('.composer-name')].map((name) => name.lastChild!.textContent)
/** What the last message sent here names. */
const sent = async (text: string) => {
  let last: ReturnType<typeof there> | undefined
  await until(() => {
    last = (sample.world.channel('atlas', 'design').messages as ReturnType<typeof there>[]).at(-1)
    expect(last).toMatchObject({ memberId: 'jo', text })
  })
  const { messageId, mentions, people, everyone } = last!
  return { messageId, mentions, people, everyone }
}

it('offers people and bots in one list, who wrote last first, and everyone at the end', async () => {
  await open({ bots: [OWL], messages: TALK })
  await write(box(), '@')
  expect(offered()).toEqual(['Lee', 'Sam', 'OwlYour bot', 'channelEveryone in #design, 3 people'])
  // The best match first, whoever wrote.
  await write(box(), 'O')
  expect(offered()).toEqual(['OwlYour bot'])
  await key(box(), 'Enter')
  await write(box(), 'and @s')
  await key(box(), 'Tab')
  await write(box(), 'and @ch')
  await key(box(), 'Tab')
  expect(named()).toEqual(['Owl', 'Sam', 'channel'])
  await write(box(), 'come')
  await key(box(), 'Enter')
  const { messageId, ...names } = await sent('@Owl and @Sam and @channel come')
  expect(names).toEqual({ mentions: ['owl'], people: ['sam'], everyone: 'channel' })
  await until(() => expect([...row(messageId).querySelectorAll('.bot-tag')].map((chip) => words(chip))).toEqual(['@Owl', 'S@Sam', '@channel']))
})

it('keeps the list as it is while a message comes', async () => {
  await open({ messages: TALK })
  await write(box(), '@')
  expect(offered().slice(0, 2)).toEqual(['Lee', 'Sam'])
  await act(async () => void sample.say('sam', 'Here they are'))
  await until(() => expect(words(channel())).toContain('Here they are'))
  expect(offered().slice(0, 2)).toEqual(['Lee', 'Sam'])
  await key(box(), 'Escape')
  await write(box(), ' @')
  expect(offered().slice(0, 2)).toEqual(['Sam', 'Lee'])
})

it('goes on through the words of a name', async () => {
  await open({ bots: [{ ...OWL, name: 'Night Owl' }, { ...OWL, botId: 'day', name: 'Night Day' }], messages: TALK })
  await write(box(), '@night ')
  expect(offered()).toEqual(['Night DayYour bot', 'Night OwlYour bot'])
  await write(box(), 'o')
  expect(offered()).toEqual(['Night OwlYour bot'])
  await key(box(), 'Enter')
  expect([box().value, named()]).toEqual(['@Night Owl ', ['Night Owl']])
  await write(box(), '@night is')
  expect(offered()).toEqual([])
})

it('leaves the caret to whoever types on right after a name, typed out or picked', async () => {
  await open({ bots: [OWL], messages: TALK })
  const typeAtCaret = (data: string) => act(async () => {
    const field = box(), at = field.selectionStart
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, field.value.slice(0, at) + data + field.value.slice(at))
    field.setSelectionRange(at + data.length, at + data.length)
    field.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data, bubbles: true }))
  })
  // The next key comes before the screen is drawn again, and the rest after.
  const frames: FrameRequestCallback[] = []
  const quickly = async ([first, ...rest]: string) => {
    await typeAtCaret(first!)
    await act(async () => frames.splice(0).forEach((draw) => draw(0)))
    for (const data of rest) await typeAtCaret(data)
  }
  vi.stubGlobal('requestAnimationFrame', (draw: FrameRequestCallback) => frames.push(draw))
  try {
    await write(box(), '@owl ')
    await quickly('thanks')
    await write(box(), ' @le')
    await act(async () => void box().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    await quickly('too')
    expect([box().value, named()]).toEqual(['@Owl thanks @Lee too', ['Owl', 'Lee']])
  } finally {
    vi.unstubAllGlobals()
  }
})

it('names a person or a bot whose whole name was typed', async () => {
  await open({ bots: [OWL], messages: TALK })
  await write(box(), '@sam, ask @owl or @le ')
  expect(box().value).toBe('@Sam, ask @Owl or @le ')
  expect(named()).toEqual(['Sam', 'Owl'])
  await write(box(), '@channel ')
  expect(named()).toEqual(['Sam', 'Owl', 'channel'])
  await key(box(), 'Enter')
  expect(await sent('@Sam, ask @Owl or @le @channel ')).toMatchObject({ mentions: ['owl'], people: ['sam'], everyone: 'channel' })
})

it('offers everyone only where all of the channel reads it: not among replies, and not in an edit', async () => {
  await open({ messages: TALK })
  await click(control('Reply', row('first')))
  await until(() => expect(panel()).not.toBeNull())
  await write(box(panel()), '@')
  expect(offered()).toEqual(['Sam', 'Lee'])
  await write(box(panel()), 'channel ')
  expect(named(panel()!)).toEqual([])
  await choose('mine', 'Edit')
  await write(editor()!, ' @')
  expect(offered()).toEqual(['Lee', 'Sam'])
})

it('keeps whom a message names when it is edited, and says that nobody is told of who is added', async () => {
  await open({ messages: TALK })
  await choose('mine', 'Edit')
  expect(named(row('mine'))).toEqual(['Lee'])
  await write(editor()!, ' or @')
  expect(words(row('mine'))).not.toContain('Nobody is told')
  await write(editor()!, 'sam')
  await key(editor()!, 'Enter')
  expect(words(row('mine'))).toContain('Nobody is told about an edit. To tell them, write a new message.')
  await key(editor()!, 'Enter')
  await until(() => expect(there('mine')).toMatchObject({ text: 'Ask @Lee or @Sam ', people: ['lee', 'sam'] }))
})

it('names the same people when a removed message is written again', async () => {
  await open({ messages: TALK })
  await choose('mine', 'Delete')
  await click(control('Write it again'))
  expect([box().value, named()]).toEqual(['Ask @Lee', ['Lee']])
})

it('makes a message that names me stand out, and shows me as You', async () => {
  await open({
    messages: [
      { messageId: 'me', memberId: 'sam', text: '@Jo are you there?', people: ['jo'] },
      { messageId: 'all', memberId: 'sam', text: '@channel lunch', everyone: 'channel' },
      { messageId: 'online', memberId: 'sam', text: '@here lunch', everyone: 'here' },
      { messageId: 'other', memberId: 'sam', text: '@Lee are you there?', people: ['lee'] },
      { messageId: 'mine', memberId: 'jo', text: '@channel see you', everyone: 'channel' },
      { messageId: 'words', memberId: 'sam', text: 'Hi @Jo and @channel' }
    ]
  })
  expect([...channel().querySelectorAll('[data-names-me]')].map((one) => (one as HTMLElement).dataset.messageId)).toEqual(['me', 'all', 'online'])
  expect(row('me').querySelector('.bot-tag.is-me > .bot-tag-you')!.textContent).toBe('@You')
  expect(row('words').querySelector('.bot-tag')).toBeNull()
  // An edit that takes me out takes the mark with it.
  await elsewhere('groups.messages.edit', 'me', { seen: '0', text: 'Is anybody there?', mentions: [] }, 'sam')
  await until(() => expect(row('me').dataset.namesMe).toBeUndefined())
  expect(row('me').querySelector('.bot-tag')).toBeNull()
})

it('names whom the chosen answer names there too', async () => {
  await open({ messages: [{ messageId: 'asked', memberId: 'jo', text: 'Who brings the keys?' }, { messageId: 'reply', memberId: 'sam', text: '@Lee has them', people: ['lee'], parentId: 'asked' }] })
  await elsewhere('groups.messages.answer', 'asked', { seen: '0', answer: { messageId: 'reply', version: '0' } })
  await until(() => expect(row('asked').querySelector('.group-answer .bot-tag-name')?.textContent).toBe('Lee'))
})

const view = {
  group: {
    myMemberId: 'jo',
    members: ['jo Jo', 'sam Sam', 'zoe Zoë Ann', 'ann Ann', 'out Olga', 'twin Sam'].map((one) => ({ memberId: one.split(' ')[0], name: one.slice(one.indexOf(' ') + 1), role: 'member' })),
    bots: [{ botId: 'sambot', name: 'Sam', ownerMemberId: 'jo' }]
  },
  channel: { channelId: 'c', name: 'c', memberIds: ['jo', 'sam', 'zoe', 'ann', 'twin'], botIds: ['sambot'] }
} as unknown as GroupView

it('names only who can read the channel, and each of those with one name by who they are', () => {
  const names = channelNames(view)
  expect([...names.keys()]).toEqual(['sambot', 'jo', 'sam', 'zoe', 'ann', 'twin', 'channel', 'here'])
  let draft = editDraft(view, '@S', '@Sam ', { start: 0, end: 2, memberId: 'twin' })
  draft = editDraft(view, draft, '@Sam @Sam ', { start: 5, end: 5, botId: 'sambot' })
  expect(draftNames(draft, names)).toEqual({ mentions: ['sambot'], people: ['twin'] })
  // One who left the channel since is only words.
  expect(draftNames(wordsDraft({ text: '@Olga and @Ann', people: ['out', 'ann'] }, names.values()), names)).toEqual({ mentions: [], people: ['ann'] })
})
