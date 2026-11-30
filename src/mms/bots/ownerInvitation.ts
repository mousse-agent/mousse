import { ENDED_ACTIVATION_STATUSES } from '../../shared/bots/personal/definition'
import type { OwnerAddress, OwnerInvitationLedger } from '../settings/OwnerAddress'
import { ownerInvitationTurn } from './activation/turnKinds'
import type { BotStore } from './store/BotStore'

/**
 * Where the one chat ask for what to call the owner stands, read from `bots.db` (docs/plans/what-bots-call-you.md): its
 * delivery id is the chat activation that holds it, and it is spent once a reply of that activation is in the chat (a
 * `text` row the bot wrote: an error or a notice is no reply). The reply's id is the dispatch's, so posting it again
 * after a restart writes nothing new.
 */
export function botInvitationLedger(store: Pick<BotStore, 'get' | 'activation'>): OwnerInvitationLedger {
  return {
    posted: (deliveryId) => Boolean(store.get("SELECT 1 FROM bot_messages WHERE activation_id = ? AND author = 'bot' AND kind = 'text' LIMIT 1", deliveryId)),
    open: (deliveryId) => {
      const row = store.activation(deliveryId)
      return Boolean(row && !ENDED_ACTIVATION_STATUSES.has(row.status))
    }
  }
}

/**
 * Whether a chat turn's pack holds the ask (`BotContextPackOptions.ownerInvitation`): only a greeting or a reply to the
 * owner (`ownerInvitationTurn`) may, and the profile's `OwnerAddress` gives it to one turn of all its bots.
 */
export function botInvitationClaim(store: Pick<BotStore, 'activation'>, owner: Pick<OwnerAddress, 'claimInvitation'>): (botId: string, activationId: string) => boolean {
  return (botId, activationId) => {
    const row = store.activation(activationId)
    return Boolean(row && row.botId === botId && ownerInvitationTurn(row.lane, row.provenance)) && owner.claimInvitation(botId, activationId)
  }
}
