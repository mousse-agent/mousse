import { CANT_CHECK } from './readerWords'
import type { GroupPermissionEvent, RequestNotice } from '../../../shared/groupPermissions'
import { permissionsChanged } from '../../stores/groupPermissions'

/**
 * The service drops what ran out, and tells nobody that it did. What is on screen with an end is read once more, a
 * moment after it. The service still says what it is then. For an effect: returns what undoes it.
 */
export function readAtEnd(groupId: string, what: GroupPermissionEvent['what'], end: number | undefined) {
  if (end === undefined) return undefined
  const timer = setTimeout(() => permissionsChanged({ groupId, what }), Math.min(Math.max(end - Date.now(), 0) + 1000, 2 ** 31 - 1))
  return () => clearTimeout(timer)
}

/**
 * What Mousse says of a request. The words are fixed (docs/plans/groups-permissions-architecture.md, section 9): a bot
 * can neither write nor change them, and the service gives only the case and the names.
 */
export function noticeWords(notice: RequestNotice, { bot, owner, toBot }: { bot: string; owner?: string; toBot?: string }): string {
  switch (notice) {
    case 'refused':
      return `${bot} can’t help with that here.`
    case 'other_reader_not_allowed':
      return `${bot} can’t answer that with everyone in this conversation.`
    case 'answered_privately':
      return `${bot} answered privately.`
    case 'confirm_passing_on':
      return `${bot} wants to ask ${toBot ?? 'another bot'} this.`
    case 'confirm_action':
      return `${bot} wants to do this.`
    case 'waiting_for_owner':
      return `Waiting for ${owner ?? 'its owner'}.`
    case 'no_answer':
      return `${bot} has no answer to share.`
    case 'cannot_check':
      return 'Can’t check who may read this right now. Your question is saved.'
    case 'bot_away':
      return `${bot} is away. Your question will wait.`
    case 'too_many':
      return `${bot} can’t take more questions from you today.`
    case 'steered_without_right':
      return 'This work can’t do that any more.'
    case 'may_have_run':
      return 'This may have gone through. Check before trying again.'
  }
}

/** The service names an ability by its ID. These are the words of the catalogue (section 6). */
const ABILITIES = new Map([
  ['answer', 'Answer questions'],
  ['free_busy', 'See when I’m free'],
  ['calendar_details', 'See calendar details'],
  ['create_event', 'Create an event'],
  ['files', 'Read chosen files'],
  ['project_status', 'See project status'],
  ['deploy', 'Deploy'],
  ['private_answers', 'Answer from private notes']
])
export const abilityWords = (ability: string) => ABILITIES.get(ability) ?? ability

export const NOT_AVAILABLE = 'This message isn’t available.'
export const CHANGED_AT_ONCE = 'Someone else changed this. Nothing was saved.'
/** Something else in the Group did, and what is being changed is as it was. */
export const GROUP_CHANGED = 'The Group just changed. Nothing was saved yet. Save again.'
export const CANT_CONFIRM = 'Can’t confirm yet. Try again to finish.'

/** Why a change to a role, a right or a card was not made. */
export function refusedWords(code: string): string {
  if (code === 'not_confirmed') return 'This was not confirmed, so it was not sent.'
  if (code === 'stale_revision' || code === 'revision_conflict') return CHANGED_AT_ONCE
  if (code === 'cannot_check') return CANT_CHECK
  if (code === 'readers_not_ready') return 'Somebody you chose hasn’t opened this Group on a device yet, so they couldn’t read this. Nothing was sent.'
  if (code === 'name_unavailable') return 'Choose another name.'
  if (code === 'access_denied' || code === 'forbidden') return 'You can’t change this any more.'
  // The service also says it of an answer that is too large to show, after the change went through.
  if (code === 'limit') return 'This is too large to finish here. Check what was saved before you try again.'
  if (code === 'update_required') return 'This Group’s server needs an update before it can do this.'
  return 'This could not be done. Nothing was changed.'
}
