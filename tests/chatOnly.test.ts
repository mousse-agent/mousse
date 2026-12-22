import { describe, expect, it } from 'vitest'
import { showChatOnly, withoutChatOnly } from '../src/shared/chatOnly'
import { markdownToSpeechText } from '../src/renderer/readAloud/speechText'
import { markdownToSearchBlocks } from '../src/renderer/chat/components/agent-elements/find/search-text'
import { turnAnswerText } from '../src/renderer/chat/components/agent-elements/utils/assistant-blocks'
import { awayLine } from '../src/renderer/components/bots/botChatShape'
import { replyOf } from '../src/renderer/pill/quickChatReply'
import { botNotificationBody } from '../src/shared/bots/personal/notification'
import { replyPreviewText } from '../src/shared/threadPreview'
import type { ChatMessage } from '../src/shared/types'

/**
 * `chat-only` blocks, the format shared with the phone app: text a voice reply shows and does not speak.
 *
 * Inputs: the label (any case, words after it, another label that starts with it), the fence (backticks or tildes, its
 * length, up to 3 spaces before it, a wrong or shorter closing line), what is inside (its own fence, closed or left
 * open), where the block is (first, last, no blank lines around it, twice), whether it was ever closed, line endings,
 * and how much of the reply has arrived.
 */
interface Row {
  name: string
  reply: string
  shown: string
  /** What voice mode says, as one line. */
  said: string
}

const CODE = '```sh\nsecret run\n```'
const ROWS: Row[] = [
  { name: 'a block after a sentence', reply: "It's in chat.\n\n```chat-only\n**Subject:** secret\n```\n\nAnything else?", shown: "It's in chat.\n\n**Subject:** secret\n\nAnything else?", said: "It's in chat. Anything else?" },
  { name: 'any letter case', reply: 'Hi.\n\n```Chat-ONLY\nsecret\n```', shown: 'Hi.\n\nsecret', said: 'Hi.' },
  { name: 'words after the label', reply: 'Hi.\n\n``` chat-only email\nsecret\n```', shown: 'Hi.\n\nsecret', said: 'Hi.' },
  { name: 'tildes, with backticks inside', reply: `Hi.\n\n~~~chat-only\n${CODE}\n~~~\n\nBye.`, shown: `Hi.\n\n${CODE}\n\nBye.`, said: 'Hi. Bye.' },
  { name: 'three spaces before the fence', reply: 'Hi.\n\n   ```chat-only\n   secret\n     more secret\n   ```\n\nBye.', shown: 'Hi.\n\nsecret\n  more secret\n\nBye.', said: 'Hi. Bye.' },
  { name: 'a longer outer fence with a code block inside', reply: `Hi.\n\n\`\`\`\`chat-only\nsecret\n\n${CODE}\n\nsecret end\n\`\`\`\`\n\nBye.`, shown: `Hi.\n\nsecret\n\n${CODE}\n\nsecret end\n\nBye.`, said: 'Hi. Bye.' },
  { name: 'a longer closing fence', reply: 'Hi.\n\n```chat-only\nsecret\n`````\n\nBye.', shown: 'Hi.\n\nsecret\n\nBye.', said: 'Hi. Bye.' },
  { name: 'a line of the other fence kind does not close it', reply: 'Hi.\n\n```chat-only\nsecret\n~~~\nsecret\n~~~\n```\n\nBye.', shown: 'Hi.\n\nsecret\n~~~\nsecret\n~~~\n\nBye.', said: 'Hi. Bye.' },
  { name: 'never closed: it runs to the end', reply: 'Hi.\n\n```chat-only\nsecret\n\nsecret end', shown: 'Hi.\n\nsecret\n\nsecret end', said: 'Hi.' },
  { name: 'a fence left open inside ends with the block', reply: 'Hi.\n\n````chat-only\n```sh\nsecret\n````\n\nBye.', shown: 'Hi.\n\n```sh\nsecret\n```\n\nBye.', said: 'Hi. Bye.' },
  { name: 'no blank lines around it', reply: 'Hi.\n```chat-only\nsecret\n```\nBye.', shown: 'Hi.\n\nsecret\n\nBye.', said: 'Hi. Bye.' },
  { name: 'two blocks', reply: 'One.\n\n```chat-only\nsecret\n```\n\nTwo.\n\n~~~chat-only\nsecret\n~~~', shown: 'One.\n\nsecret\n\nTwo.\n\nsecret', said: 'One. Two.' },
  { name: 'Windows line endings', reply: 'Hi.\r\n\r\n```chat-only\r\nsecret\r\n```\r\n\r\nBye.', shown: 'Hi.\r\n\r\nsecret\r\n\r\nBye.', said: 'Hi. Bye.' },
  { name: 'a reply that is only a block', reply: '```chat-only\nsecret\n```', shown: 'secret', said: '' },
  { name: 'an empty block', reply: 'Hi.\n\n```chat-only\n```\n\nBye.', shown: 'Hi.\n\n\nBye.', said: 'Hi. Bye.' }
]

/** Not a `chat-only` block: shown and spoken as before. */
const UNCHANGED: Array<[string, string]> = [
  ['another label that starts the same', 'Hi.\n\n```chat-only-notes\nsecret\n```'],
  ['an example of the format inside a longer code block', 'Hi.\n\n````md\n```chat-only\nsecret\n```\n````\n\nBye.'],
  ['the label in a sentence', 'Use `chat-only` for it, or ```chat-only``` inline.'],
  ['four spaces before it', 'Hi.\n\n    ```chat-only\n    secret\n    ```'],
  ['two backticks', 'Hi.\n\n``chat-only\nsecret\n``']
]

const said = (reply: string) => markdownToSpeechText(withoutChatOnly(reply)).replace(/\s+/g, ' ').trim()
const splits = (reply: string) => Array.from({ length: reply.length + 1 }, (_, at) => reply.slice(0, at))

describe('chat-only blocks', () => {
  it.each(ROWS)('$name: shown as its text, never said', ({ reply, shown, said: spoken }) => {
    expect(showChatOnly(reply)).toBe(shown)
    expect(said(reply)).toBe(spoken)
  })

  it.each(UNCHANGED)('%s: left as it is', (_name, reply) => {
    expect(showChatOnly(reply)).toBe(reply)
    expect(withoutChatOnly(`${reply}\n\nEnd.`)).toBe(`${reply}\n\nEnd.`)
  })

  it.each(ROWS)('$name: what voice mode takes only grows and never holds the text or its fence, wherever the reply is cut', ({ reply }) => {
    let before = ''
    for (const part of splits(reply)) {
      const now = withoutChatOnly(part)
      expect(now.startsWith(before), `after ${JSON.stringify(part)}`).toBe(true)
      expect(now, `after ${JSON.stringify(part)}`).not.toMatch(/secret|Subject|chat-only|[`~]/i)
      before = now
    }
  })

  it.each(ROWS)('$name: its label and its fence never show while the reply is written', ({ reply, shown }) => {
    const lines = shown.split(/\r?\n/)
    for (const part of splits(reply)) {
      // A line of fence characters that the finished text does not start a line with is the block's own.
      const fences = showChatOnly(part, { live: true }).split(/\r?\n/).filter((line) => /^ *[`~]/.test(line) && !lines.some((whole) => whole.startsWith(line)))
      expect(fences, `after ${JSON.stringify(part)}`).toEqual([])
    }
  })

  it('an ordinary code block still being written is not held back once its label differs', () => {
    expect(showChatOnly('Hi.\n\n```ts', { live: true })).toBe('Hi.\n\n```ts')
    expect(withoutChatOnly('Hi.\n\n```ts\nconst a')).toBe('Hi.\n\n```ts\nconst a')
  })

  it('reads in every line made from a reply as its text, without the fence', () => {
    const reply = "```chat-only\n**Subject:** Friday\n```\n\nIt's in chat."
    const content = 'Subject: Friday'
    const assistant = { id: 'a', role: 'assistant', content: reply } as ChatMessage
    const rows: Array<[string, string]> = [
      ['the thread and bot lists', replyPreviewText(reply)],
      ['a notification', botNotificationBody({ text: reply, author: 'bot', kind: 'text' } as Parameters<typeof botNotificationBody>[0]) ?? ''],
      ['the away view', awayLine({ text: reply })],
      ['the pill', replyOf([assistant], new Set())],
      ['Read aloud, quote and review of a turn', turnAnswerText([{ id: 'a', role: 'assistant', parts: [{ type: 'text', text: reply }] }] as Parameters<typeof turnAnswerText>[0])],
      ['find in chat', markdownToSearchBlocks(reply).join('\n')]
    ]
    for (const [where, line] of rows) {
      expect(line.replace(/\*\*/g, ''), where).toContain(content)
      expect(line, where).not.toMatch(/chat-only|```/)
    }
  })
})
