import type { PhoneBotReview } from '../../../src/shared/groupPermissions'
import type { permissions } from './permissions'

/** Sam chose on the phone: everyone may ask the travel planner, and Design may see when Sam is free. */
export const phoneBotReview = (service: ReturnType<typeof permissions>, expires: number): PhoneBotReview => ({
  groupId: 'atlas', reviewId: 'f'.repeat(32), phone: 'Sam’s phone', botName: 'Travel planner', expires, digest: 'd'.repeat(64),
  now: { state: 'confirm_on_computer' },
  skills: [{ id: 'plan', name: 'Plan a meeting', version: '3', text: 'Offer two times.\nNever promise a time before the owner said yes.' }],
  input: {
    groupId: 'atlas', channelId: 'design', mousseBotId: 'own',
    snapshotId: service.roles.version.toString(16).padStart(64, '0'),
    about: 'Finding trips and times that suit me.', skills: ['plan'], privateAnswers: [],
    abilities: [
      { abilityId: 'answer', version: 1, to: [{ kind: 'everyone' }] },
      { abilityId: 'free_busy', version: 1, to: [{ kind: 'role', roleId: 'design' }], scope: ['cal-work'], tools: [{ id: 'cal-work', digest: 'work-1' }] },
      { abilityId: 'create_event', version: 2, to: [], alone: false }
    ]
  }
})
