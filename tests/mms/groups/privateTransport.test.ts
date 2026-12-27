import { describe, expect, it } from 'vitest'
import { privateDrafts, validDraftInput } from '../../../src/mms/groups/private/drafts'
import type { PrivateDraftEdit } from '../../../src/shared/groupPrivateDrafts'

const id = (digit: string) => digit.repeat(32)
const channel = { groupId: id('1'), channelId: id('2') }
const draft = {
  locked: true as const,
  text: 'first',
  mentions: [],
  memberIds: [id('3')],
  botIds: [],
  audienceVersion: 4
}
const first: PrivateDraftEdit = { ...channel, opId: id('4'), replaces: null, draft }
const phone = { ...first, opId: id('5'), replaces: first.opId, draft: { ...draft, text: 'phone' } }
const desktop = {
  ...phone,
  opId: id('6'),
  draft: { ...draft, text: 'desktop', audienceVersion: 5 }
}
const discard = { ...phone, opId: id('7'), draft: null }

// Own stream: offline edits from the same parent, discard, retry after restart, gaps and reused IDs.
describe('locked drafts', () => {
  it('keeps both edits, their respective readers and their lock regardless of arrival order', () => {
    for (const edits of [
      [phone, desktop],
      [desktop, phone]
    ]) {
      const live = privateDrafts(channel, [first, ...edits, first], phone)
      expect(
        live.map(({ draft }) => [draft.text, draft.audienceVersion, draft.locked]).sort()
      ).toEqual([
        ['desktop', 5, true],
        ['phone', 4, true]
      ])
    }
  })

  it('a discard covers only what was seen, and replay cannot restore the old version', () => {
    for (const edits of [
      [phone, discard],
      [discard, phone]
    ]) {
      expect(privateDrafts(channel, [first, ...edits, first], discard)).toEqual([
        { id: phone.opId, draft: phone.draft }
      ])
    }
  })

  it.each([
    ['missing edit', [first]],
    ['conflicting retry', [first, phone, { ...phone, draft }]],
    ['wrong channel', [first, { ...phone, channelId: id('a') }]],
    ['missing parent', [phone]],
    ['unlocked', [first, phone, { ...desktop, draft: { ...draft, locked: false } }]]
  ] as const)('refuses a saved view with %s', (_, edits) => {
    expect(() => privateDrafts(channel, edits, phone)).toThrow('Could not verify')
  })

  it.each([
    { replaces: undefined },
    { replaces: first.opId },
    { draft: null },
    { draft: { ...draft, audienceVersion: Number.MAX_SAFE_INTEGER + 1 } },
    { draft: { ...draft, mentions: new Array(1) } },
    { draft: { ...draft, owner: 'another' } }
  ])('does not accept malformed edits %#', (change) => {
    expect(validDraftInput('groups.private.drafts.save', { ...first, ...change })).toBe(false)
  })
})
