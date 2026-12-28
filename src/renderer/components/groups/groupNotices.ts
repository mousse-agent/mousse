import { CANT_CHECK } from './readerWords'
import type { RequestNotice } from '../../../shared/groupPermissions'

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
  if (code === 'name_unavailable') return 'Choose another name.'
  if (code === 'access_denied' || code === 'forbidden') return 'You can’t change this any more.'
  if (code === 'update_required') return 'This Group’s server needs an update before it can do this.'
  return 'This could not be done. Nothing was changed.'
}
