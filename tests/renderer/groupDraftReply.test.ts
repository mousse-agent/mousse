// @vitest-environment jsdom
/**
 * What leaves a Group's box for its readers, and what of it touches the disk. Wrong, either is silent: a pill sent as
 * its stand-in reads as nonsense to everyone else, and a quoted Group message in local storage is kept unencrypted.
 */
import { beforeEach, expect, it } from 'vitest'
import { afterSave, canSendText, draftReply, draftText, joinDrafts, replyDraft, sentText, type GroupReply } from '../../src/renderer/components/groups/groupMentions'
import { registerQuote } from '../../src/renderer/lib/composerQuotes'
import { registerThreadChip } from '../../src/renderer/lib/composerThreadChips'

const sam: GroupReply = { messageId: 'm1', sender: 'Sam', text: 'Which crane?' }
const jo: GroupReply = { messageId: 'm2', sender: 'Jo', text: 'When?' }
beforeEach(() => localStorage.clear())

it('writes every pill out, and leaves other text exactly as typed', () => {
  const quote = registerQuote('the tall one', true)
  const link = 'mousse://thread/0b5a8f0e-9d2c-4d0c-8a37-1f2e3d4c5b6a'
  const thread = registerThreadChip(link, { title: 'Crane' })
  expect(sentText(`${quote} this ${thread}`, sam)).toBe(`> Sam: Which crane?\n\n> the tall one\n\nthis ${link}`)
  expect(sentText(' @Notes  hi\n')).toBe(' @Notes  hi\n')
})

it('counts the words written out against the limit, and needs some besides the reply', () => {
  const room = 16 * 1024 - new TextEncoder().encode('> Sam: Which crane?\n\n').length
  expect(canSendText('a'.repeat(room), sam)).toBe(true)
  expect(canSendText('a'.repeat(room + 1), sam)).toBe(false)
  expect(canSendText(' ', sam)).toBe(false)
  expect(canSendText(registerQuote('only a quote', true))).toBe(true)
})

it('keeps a quoted Group message out of local storage, also when another quote is saved after it', () => {
  registerQuote('said in a Group', true)
  registerQuote('said in a thread')
  const saved = JSON.stringify({ ...localStorage })
  expect(saved).toContain('said in a thread')
  expect(saved).not.toContain('said in a Group')
})

it('never puts an older reply over a newer one when words are given back', () => {
  const sent = replyDraft('First', sam)
  expect(draftReply(joinDrafts(sent, 'more'))).toEqual(sam)
  expect(draftReply(joinDrafts(sent, replyDraft('more', jo)))).toEqual(jo)
  expect(afterSave(sent, sent)).toBe('')
  const next = afterSave(replyDraft('First and more', jo), sent)
  expect([draftText(next), draftReply(next)]).toEqual([' and more', jo])
})
