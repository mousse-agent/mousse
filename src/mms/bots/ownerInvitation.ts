import { ENDED_ACTIVATION_STATUSES } from '../../shared/bots/personal/definition'
import type { OwnerAddress, OwnerInvitationLedger } from '../settings/OwnerAddress'
import { ownerInvitationTurn } from './activation/turnKinds'
import type { BotStore } from './store/BotStore'

/**
 * Whether a chat turn that holds the one ask for what to call the owner (docs/plans/what-bots-call-you.md) can still
 * post its name question: its activation runs or waits, or it ended and its reply waits for its final words
 * (`replyPending`, at most a few seconds). An activation that is gone (its bot removed) can't.
 */
export function botInvitationLedger(store: Pick<BotStore, 'activation'>, replyPending: (activationId: string) => boolean): OwnerInvitationLedger {
  return {
    live: (deliveryId) => {
      const row = store.activation(deliveryId)
      return Boolean(row && (!ENDED_ACTIVATION_STATUSES.has(row.status) || replyPending(deliveryId)))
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
