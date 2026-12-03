// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { splitSentQuotes } from '../src/renderer/lib/composerQuotes'
import {
  clearSentReply,
  composerReplyFor,
  REPLY_OPENING_CHARS,
  replyOpening,
  resetComposerRepliesForTest,
  restoreUnsentReply,
  sentMessageWords,
  setComposerReply,
  withReplyQuote
} from '../src/renderer/lib/composerReply'

beforeEach(() => {
  localStorage.clear()
  resetComposerRepliesForTest()
})

describe('the opening a reply quotes', () => {
  const words = (count: number) => Array.from({ length: count }, (_, index) => `word${index}`).join(' ')
  const rows: Array<{ name: string; text: string; check: (opening: string) => void }> = [
    { name: 'a short message, whole', text: 'Fix the staging deploy', check: (opening) => expect(opening).toBe('Fix the staging deploy') },
    {
      name: 'lines and runs of spaces, on one line',
      text: '## Summary\n\n- The deploy   reads\n- the wrong region\n',
      check: (opening) => expect(opening).toBe('## Summary - The deploy reads - the wrong region')
    },
    {
      name: 'a long message, cut at a word with an ellipsis',
      text: words(120),
      check: (opening) => {
        expect(opening.length).toBeLessThanOrEqual(REPLY_OPENING_CHARS + 1)
        expect(opening.endsWith('…')).toBe(true)
        expect(words(120).startsWith(opening.slice(0, -1))).toBe(true)
        expect(words(120)[opening.length - 1]).toBe(' ')
      }
    },
    {
      name: 'one long word, cut at the limit',
      text: 'x'.repeat(REPLY_OPENING_CHARS * 2),
      check: (opening) => expect(opening).toBe(`${'x'.repeat(REPLY_OPENING_CHARS - 1)}…`)
    }
  ]
  for (const row of rows) it(row.name, () => row.check(replyOpening(row.text)))

  it("quotes a sent message's own words, not the quote it replied with", () => {
    expect(sentMessageWords('> The deploy reads the wrong region\n\nWhich region should it read?')).toBe('Which region should it read?')
    expect(sentMessageWords('> Only a quote')).toBe('> Only a quote')
  })
})

describe('the message a reply sends', () => {
  const reply = { messageId: 'a-1', text: 'The deploy reads the wrong region.' }

  it('starts with the quote as a Markdown quote paragraph, which the sent bubble reads back as its quote pill', () => {
    const sent = withReplyQuote('Which region?', reply)
    expect(sent).toBe('> The deploy reads the wrong region.\n\nWhich region?')
    expect(splitSentQuotes(sent)).toEqual([
      { kind: 'quote', text: 'The deploy reads the wrong region.' },
      { kind: 'text', text: 'Which region?' }
    ])
  })

  it('goes as typed without a reply', () => {
    expect(withReplyQuote('Which region?', undefined)).toBe('Which region?')
  })
})

describe("a thread's reply", () => {
  const first = { messageId: 'a-1', text: 'The deploy reads the wrong region.' }
  const second = { messageId: 'u-1', text: 'Fix the staging deploy' }

  it('is kept per thread, and across a restart', () => {
    setComposerReply('thread-a', first)
    setComposerReply('thread-b', second)
    resetComposerRepliesForTest()
    expect(composerReplyFor('thread-a')).toEqual(first)
    expect(composerReplyFor('thread-b')).toEqual(second)
    expect(composerReplyFor('thread-c')).toBeUndefined()
  })

  it('is one at a time: replying to another message replaces it, and cancelling removes it for good', () => {
    setComposerReply('thread-a', first)
    setComposerReply('thread-a', second)
    expect(composerReplyFor('thread-a')).toEqual(second)
    setComposerReply('thread-a', null)
    resetComposerRepliesForTest()
    expect(composerReplyFor('thread-a')).toBeUndefined()
  })

  // A send takes the reply held when it began (`composerReplyFor`) and clears only that one once the message goes.
  it('goes once sent', () => {
    setComposerReply('thread-a', first)
    const sending = composerReplyFor('thread-a')!
    clearSentReply('thread-a', sending)
    expect(composerReplyFor('thread-a')).toBeUndefined()
  })

  const picksDuringSend: Array<{ name: string; picks: Array<typeof first>; after: typeof first }> = [
    { name: 'another message', picks: [second], after: second },
    { name: 'the same message again', picks: [first], after: first },
    { name: 'another message, then the sent one again', picks: [second, first], after: first }
  ]
  for (const row of picksDuringSend) {
    it(`stays when Reply picked ${row.name} while the message was on its way`, () => {
      setComposerReply('thread-a', first)
      const sending = composerReplyFor('thread-a')!
      for (const pick of row.picks) setComposerReply('thread-a', pick)
      clearSentReply('thread-a', sending)
      expect(composerReplyFor('thread-a')).toEqual(row.after)
    })
  }

  it('comes back when its message did not go, unless another reply was picked since', () => {
    restoreUnsentReply('thread-a', first)
    expect(composerReplyFor('thread-a')).toEqual(first)
    setComposerReply('thread-a', second)
    restoreUnsentReply('thread-a', first)
    expect(composerReplyFor('thread-a')).toEqual(second)
  })

  it('starts empty from a broken saved list', () => {
    localStorage.setItem('mousse.composerReplies', '{not json')
    expect(composerReplyFor('thread-a')).toBeUndefined()
  })
})
