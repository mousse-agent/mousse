/**
 * The names of people on a Group setup card, as a bot wrote them: the owner reads each one, so none may hide a mark.
 * Inputs: names with a direction override, an invisible joiner, a line or paragraph separator, and an emoji of joined
 * characters. Everything is made up and nothing is asked of a Group.
 */
import { describe, expect, it } from 'vitest'
import { createChannelAccessSection } from '../../../src/mms/groups/access/accessSection'
import type { GroupSetupPlan } from '../../../src/shared/groupSetup'

const id = (c: string) => c.repeat(32)
const [GROUP, ANN] = ['a', '2'].map(id) as [string, string]
const never = () => { throw new Error('reading a plan asks nobody') }
const section = createChannelAccessSection({
  groups: { call: never } as never,
  reads: { approve: never, carriedOut: never } as never,
  creators: { made: never, giveReads: never, carriedOut: never } as never
})
const plan: Pick<GroupSetupPlan, 'group' | 'channels' | 'bots'> = {
  group: { groupId: GROUP },
  channels: [{ key: 'hq', name: 'hq' }, { key: 'design', name: 'design' }],
  bots: [{ key: 'lead', mousseBotId: 'local', channel: 'hq', about: 'Leads', askedBy: 'owner' }]
}
const people = (name: string) => ({ people: [{ channel: 'design', memberId: ANN, name }] })
const also = (name: string) => ({ reads: [{ bot: 'lead', channels: ['design'], also: [{ memberId: ANN, name }] }] })

describe('a name on the card', () => {
  it.each([
    ['a right-to-left override', 'Ann\u202Eyrros'],
    ['an invisible joiner', 'An\u2060n'],
    ['a soft hyphen', 'An\u00ADn'],
    ['a line separator', 'Ann\u2028Admin'],
    ['a paragraph separator', 'Ann\u2029Admin']
  ])('is refused with %s, in access.people and in also', (_, name) => {
    expect(() => section.read(people(name), plan)).toThrow(/needs a name, exactly as the Group shows it/)
    expect(() => section.read(also(name), plan)).toThrow(/needs a name, exactly as the Group shows it/)
  })

  it('keeps an emoji made of joined characters', () => {
    const name = 'Ann \u{1F469}\u200D\u{1F4BB}'
    expect(section.read(people(name), plan).people).toEqual([{ channel: 'design', memberId: ANN, name }])
  })
})
