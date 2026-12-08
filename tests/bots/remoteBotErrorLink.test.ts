import { describe, expect, it } from 'vitest'
import { remoteBotError, remoteBotMessage } from '../../src/mms/bridge/remote/RemoteBots'
import type { BotChatMessage, BotError } from '../../src/shared/bots/personal/chat'
import { VERIFY_URL } from '../fixtures/agyVerification'

/** What another device (a paired window, a phone) gets of a bot's error line: its link opens there as it does here. */
describe("a bot error's link on another device", () => {
  const text = 'Google asks you to verify the Google account Antigravity uses. Verify it, then retry.'

  it("carries Google's verify page, in the line and in its chat message", () => {
    const error: BotError = { text, link: { label: 'Verify account', url: VERIFY_URL } }
    expect(remoteBotError(error)).toEqual({ text, link: { label: 'Verify account', url: VERIFY_URL } })
    const message = { seq: 2, id: 'b2', at: '2026-12-08T20:02:59.000Z', author: 'bot', kind: 'error', text: '', chips: [], error } as BotChatMessage
    expect(remoteBotMessage(message, 'bot-1').error).toEqual({ text, link: { label: 'Verify account', url: VERIFY_URL } })
  })

  it.each([
    ['a page off Google account pages', 'https://evil.example/verify'],
    ['a blob address with Google’s origin', 'blob:https://accounts.google.com/0f1e2d3c'],
    ['a script', 'javascript:alert(1)']
  ])('drops %s, keeping the words', (_, url) => {
    expect(remoteBotError({ text, link: { label: 'Verify account', url } })).toEqual({ text })
  })

  it("still drops an action's instance id", () => {
    expect(remoteBotError({ text: 'Sign in again.', action: { kind: 'sign_in', label: 'Sign in', instanceId: 'antigravity' } })).toEqual({ text: 'Sign in again.', action: { kind: 'sign_in', label: 'Sign in' } })
  })
})
