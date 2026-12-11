// @vitest-environment jsdom
/**
 * A reply's quote finds the message it quotes (quote-jump.ts, #2041): a quote carries only its words, so the message is
 * the nearest one before the quoting message whose words, as written or as shown, hold them. Once shown, the message
 * blinks and the words light up, and both go out on their own.
 */
import type { UIMessage } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findQuotedMessage, QUOTE_HIGHLIGHT_NAME, QUOTE_HIGHLIGHT_SOFT_NAME, QUOTE_SHOWN_CLASS, showQuoted } from '../src/renderer/chat/components/agent-elements/quote-jump'
import { SHOWN_MS } from '../src/renderer/components/bots/botMessageJump'
import { setAnimationSpeed } from '../src/renderer/lib/motion'
import { replyOpening } from '../src/renderer/lib/composerReply'

const user = (id: string, text: string): UIMessage => ({ id, role: 'user', parts: [{ type: 'text', text }] }) as UIMessage
const reply = (id: string, text: string): UIMessage => ({ id, role: 'assistant', parts: [{ type: 'text', text }] }) as UIMessage

const ANSWER = 'The deploy script reads the **wrong region**.\n\nChange it in `deploy.yml`:\n\n- set `region`\n- run it again'
const LONG = `${'Every step of the release, in order. '.repeat(12)}The end.`
const turns = [
  { key: 't0', userMsg: user('u0', 'Fix the staging deploy'), assistantMsgs: [reply('a0', ANSWER)] },
  // A reply that quoted words of a0: its own quote is not where those words come from.
  { key: 't1', userMsg: user('u1', '> reads the wrong region\n\nWhich one?'), assistantMsgs: [reply('a1', 'It reads us-east-1, the wrong region.')] },
  // A message steered into the reply is found as itself.
  { key: 't2', userMsg: user('u2', 'Write the release notes'), assistantMsgs: [reply('a2', LONG), user('s2', 'Use eu-west-1 instead'), reply('a2b', 'Done.')] },
  { key: 't3', userMsg: user('u3', '> placeholder\n\nThanks'), assistantMsgs: [] }
]

describe('the message a quote points to', () => {
  // Rows: [what, the quote, its message's id or the quoting message, the message found (null: none), whole, partial].
  const rows: Array<[string, { text: string; messageId?: string; before?: string }, string | null, boolean?, boolean?]> = [
    ['a reply to a whole answer quotes its opening as written, Markdown and all', { text: replyOpening(ANSWER), before: 'u3' }, 'a0', true],
    ['a reply to a long answer quotes its opening cut with …', { text: replyOpening(LONG), before: 'u3' }, 'a2', true],
    ['selected words quote the text as shown, without the Markdown', { text: 'the deploy script reads the wrong region', before: 'u1' }, 'a0', false],
    ['selected list lines', { text: 'set region\nrun it again', before: 'u3' }, 'a0', false],
    ['letter case and spacing do not matter', { text: 'READS  the\n wrong region', before: 'u1' }, 'a0', false],
    ['the nearest message before the quoting one holds them', { text: 'the wrong region', before: 'u3' }, 'a1', false],
    ['a message after the quoting one is not its source', { text: 'us-east-1', before: 'u1' }, null],
    ["a reply's own quote of the words is not their source", { text: 'reads the wrong region', before: 'u2' }, 'a0', false],
    ['a message steered into a reply', { text: 'eu-west-1 instead', before: 'u3' }, 's2', false],
    ['text selected across two messages: the one that ends with its first line', { text: 'Which one?\nIt reads us-east-1', before: 'u3' }, 'u1', true, true],
    ['words no message holds (the message was deleted)', { text: 'words nobody wrote', before: 'u3' }, null],
    ['a quoting message not among them (queued) looks from the end', { text: 'the wrong region', before: 'queued-1' }, 'a1', false],
    ['by id, a reply picked here', { text: replyOpening('It reads us-east-1, the wrong region.'), messageId: 'a1' }, 'a1', true],
    ['by id, a message no longer here', { text: 'Done.', messageId: 'gone' }, null]
  ]
  it.each(rows)('%s', (_what, quote, messageId, whole, partial = false) => {
    const found = findQuotedMessage(turns, quote)
    expect(found?.messageId ?? null).toBe(messageId)
    if (found) {
      expect(found.whole).toBe(whole)
      expect(found.partial).toBe(partial)
      expect(turns[found.turnIndex]!.key).toBe(turns.find((turn) => turn.userMsg.id === messageId || turn.assistantMsgs.some((message) => message.id === messageId))!.key)
    }
  })
})

describe('text selected across messages', () => {
  const QUOTE = { text: 'Start here\nActual source continuation', before: 'u3' }
  const source = { key: 't0', userMsg: user('u0', 'Where do I start?'), assistantMsgs: [reply('a0', 'Start here\n\nActual source continuation')] }
  // The same first line, going on with other words: not where the quote began.
  const nearMiss = { key: 't1', userMsg: user('u1', 'And then?'), assistantMsgs: [reply('a1', 'Start here\n\nUnrelated continuation')] }
  // Ends with the first line: the quote may have begun here and run on into the next message.
  const endsWithIt = { key: 't2', userMsg: user('u2', 'Anything else?'), assistantMsgs: [reply('a2', 'Read the notes first. Start here')] }
  const quoting = { key: 't3', userMsg: user('u3', '> Start here\n> Actual source continuation\n\nWhich one?'), assistantMsgs: [] }

  it('a message with the whole quote comes before nearer ones with only its first line', () => {
    expect(findQuotedMessage([source, nearMiss, endsWithIt, quoting], QUOTE)).toMatchObject({ messageId: 'a0', partial: false })
  })

  it('without one, the nearest message that ends with the first line, as partial (an earlier page may still hold the whole quote)', () => {
    expect(findQuotedMessage([nearMiss, endsWithIt, quoting], QUOTE)).toMatchObject({ messageId: 'a2', partial: true })
  })

  it('a message where the first line goes on differently is never taken: with only that, nothing is found', () => {
    expect(findQuotedMessage([nearMiss, quoting], QUOTE)).toBeNull()
  })
})

describe('a quoted message shown', () => {
  const highlights = new Map<string, { ranges: Range[] }>()

  beforeEach(() => {
    vi.useFakeTimers()
    highlights.clear()
    ;(globalThis as { CSS?: unknown }).CSS = { highlights }
    ;(globalThis as { Highlight?: unknown }).Highlight = class {
      ranges: Range[]
      constructor(...ranges: Range[]) {
        this.ranges = ranges
      }
    }
  })

  afterEach(() => {
    vi.useRealTimers()
    delete (globalThis as { CSS?: unknown }).CSS
    delete (globalThis as { Highlight?: unknown }).Highlight
    document.body.innerHTML = ''
  })

  function message(text: string): { element: HTMLElement; range: Range } {
    const element = document.createElement('p')
    element.textContent = text
    document.body.append(element)
    const range = document.createRange()
    range.selectNodeContents(element)
    return { element, range }
  }

  it('of selected words: only the words blink, twice, and go out; the message around them never lights', () => {
    const { element, range } = message('The deploy script reads the wrong region.')
    const shade = () => (highlights.has(QUOTE_HIGHLIGHT_NAME) ? 'lit' : highlights.has(QUOTE_HIGHLIGHT_SOFT_NAME) ? 'soft' : 'out')
    const seen: string[] = []
    showQuoted(element, [range])
    expect(highlights.get(QUOTE_HIGHLIGHT_NAME)?.ranges).toEqual([range])
    for (let at = 0; at <= SHOWN_MS; at += 50) {
      expect(element.classList.contains(QUOTE_SHOWN_CLASS)).toBe(false)
      if (seen.at(-1) !== shade()) seen.push(shade())
      vi.advanceTimersByTime(50)
    }
    expect(seen).toEqual(['lit', 'soft', 'lit', 'soft', 'out'])
  })

  it.each([
    ['lit', 100],
    ['between its blinks', 400],
  ])('of selected words: motion turned off while they are %s keeps their shade, still, until they go out', (_when, offAt) => {
    const { element, range } = message('The deploy script reads the wrong region.')
    const shade = () => (highlights.has(QUOTE_HIGHLIGHT_NAME) ? 'lit' : highlights.has(QUOTE_HIGHLIGHT_SOFT_NAME) ? 'soft' : 'out')
    showQuoted(element, [range])
    vi.advanceTimersByTime(offAt)
    setAnimationSpeed('off')
    try {
      const held = shade()
      expect(held).toBe(offAt < SHOWN_MS * 0.17 ? 'lit' : 'soft')
      for (let at = offAt; at < SHOWN_MS - 50; at += 50) {
        expect(shade()).toBe(held)
        vi.advanceTimersByTime(50)
      }
      vi.advanceTimersByTime(100)
      expect(shade()).toBe('out')
    } finally {
      setAnimationSpeed('normal')
    }
  })

  it('of a whole message (no words): the message blinks, then goes out on its own', () => {
    const { element } = message('The deploy script reads the wrong region.')
    showQuoted(element)
    expect(element.classList.contains(QUOTE_SHOWN_CLASS)).toBe(true)
    expect(highlights.size).toBe(0)

    vi.advanceTimersByTime(SHOWN_MS)
    expect(element.classList.contains(QUOTE_SHOWN_CLASS)).toBe(false)
  })

  it('showing another message puts out the one before, and its timer does not put out the new one', () => {
    const first = message('First')
    const second = message('Second')
    showQuoted(first.element, [first.range])
    vi.advanceTimersByTime(SHOWN_MS - 100)
    showQuoted(second.element)
    expect(first.element.classList.contains(QUOTE_SHOWN_CLASS)).toBe(false)
    expect(highlights.has(QUOTE_HIGHLIGHT_NAME)).toBe(false)

    vi.advanceTimersByTime(200)
    expect(second.element.classList.contains(QUOTE_SHOWN_CLASS)).toBe(true)
  })
})

describe("a prompt's words as its bubble draws them", () => {
  it('selected words of a prompt drawn as Markdown are found, each part around its quote read on its own', () => {
    const prompts = [
      { key: 'p0', userMsg: user('p0', '```text\nalpha\n\n> earlier\n\n**beta** and **gamma**'), assistantMsgs: [reply('pa0', 'Ok.')] },
      { key: 'p1', userMsg: user('p1', 'next'), assistantMsgs: [] }
    ]
    expect(findQuotedMessage(prompts, { text: 'beta and gamma', before: 'p1' })?.messageId).toBe('p0')
  })
})
