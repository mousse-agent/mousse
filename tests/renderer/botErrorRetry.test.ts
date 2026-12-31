// @vitest-environment jsdom
/**
 * A bot's failed chat turn shows its reason on the failed message with Retry there and the app's Report button: Retry
 * sends the owner's words of that turn again, and only while nothing the owner wrote came after it.
 */
import { describe, expect, it, vi } from 'vitest'
import { botRetryOf } from '../../src/renderer/components/bots/botRetry'
import type { BotChatMessage, BotError } from '../../src/shared/bots/personal/chat'
import { MAX_BOT_CHAT_TEXT } from '../../src/shared/bots/personal/methods'
import { failureText } from '../../src/mms/bots/activation/BotEngine'
import { VERIFICATION_REQUIRED_CODE } from '../../src/shared/harness/verification'
import { VERIFICATION_MESSAGE } from '../fixtures/agyVerification'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const row = (seq: number, author: 'owner' | 'bot', extra: Partial<BotChatMessage> = {}): BotChatMessage =>
  ({ seq, id: `m${seq}`, at: '2026-11-19T10:00:00.000Z', author, kind: 'text', text: '', chips: [], ...extra }) as BotChatMessage
const failed = (seq: number, activationId: string, error: BotError = { text: 'I hit an error, so I stopped: Codex exited.' }) =>
  row(seq, 'bot', { kind: 'error', text: error.text, error, activationId })

describe('Retry on a failed bot turn', () => {
  it("sends the turn's own words and files again, joined in order, with the first one's reply", () => {
    const messages = [
      row(1, 'owner', { text: 'before', activationId: 'a0' }),
      row(2, 'owner', { text: 'fix the build', activationId: 'a1', replyTo: { id: 'm0' } as never, attachments: [{ name: 'log.txt', path: 'C:/log.txt' }] }),
      row(3, 'owner', { text: 'and the tests', activationId: 'a1' }),
      failed(4, 'a1')
    ]
    expect(botRetryOf(messages, messages[3]!)).toEqual({ text: 'fix the build\n\nand the tests', attachments: [{ name: 'log.txt', path: 'C:/log.txt' }], replyTo: 'm0' })
  })

  it('sends the places of its quotes again, counted over the joined messages, but none of a quote the length limit cut', () => {
    const place = { messageId: 'm7', part: 0, start: 4, end: 19 }
    const first = row(1, 'owner', { text: '> retry the build\n\nthis?', activationId: 'a1', quotes: [{ quote: 0, ...place }] })
    const second = (words: string) => row(2, 'owner', { text: `${words}> retry the build`, activationId: 'a1', quotes: [{ quote: 0, ...place, messageId: 'm9' }] })
    const quotesOf = (words: string) => botRetryOf([first, second(words), failed(3, 'a1')], failed(3, 'a1'))?.quotes
    expect(quotesOf('or this?\n\n')).toEqual([{ quote: 0, ...place }, { quote: 1, ...place, messageId: 'm9' }])
    // The limit falls inside the second quote's words.
    const room = MAX_BOT_CHAT_TEXT - `${first.text}\n\n`.length
    expect(quotesOf(`${'x'.repeat(room - 2 - '> retry'.length)}\n\n`)).toEqual([{ quote: 0, ...place }])
    // Another computer sent the message without its end, where its quote was.
    const cut = row(2, 'owner', { text: 'or this?\n\n… (the rest is on the computer)', activationId: 'a1', quotes: [{ quote: 0, ...place }] })
    expect(botRetryOf([cut, failed(3, 'a1')], failed(3, 'a1'))).not.toHaveProperty('quotes')
  })

  it('offers none once the owner wrote after it, for a line with its own way out, or for work with no message of the owner', () => {
    const asked = row(1, 'owner', { text: 'hi', activationId: 'a1' })
    expect(botRetryOf([asked, failed(2, 'a1'), row(3, 'owner', { text: 'never mind' })], failed(2, 'a1'))).toBeNull()
    const signIn = failed(2, 'a1', { text: 'Sign in again.', action: { kind: 'sign_in', label: 'Sign in' } })
    expect(botRetryOf([asked, signIn], signIn)).toBeNull()
    expect(botRetryOf([asked, failed(2, 'work')], failed(2, 'work'))).toBeNull()
  })

  it('offers Retry on a turn Google refused until the account is verified: the owner verifies, then sends the same words again', () => {
    const asked = row(1, 'owner', { text: 'What came in today?', activationId: 'a1' })
    const verify = failed(2, 'a1', { text: failureText(`[${VERIFICATION_REQUIRED_CODE}] ${VERIFICATION_MESSAGE}`) })
    expect(verify.error!.text).toBe(VERIFICATION_MESSAGE)
    expect(botRetryOf([asked, verify], verify)).toEqual({ text: 'What came in today?', attachments: [] })
  })
})
